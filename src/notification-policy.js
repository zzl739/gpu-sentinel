const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const CHANNELS = ['bark', 'serverChan', 'webhook'];
const scopes = ['instances', 'market'];
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

export function validatePolicy(value) {
  const { intervalMinutes, mode, quiet, channels } = value ?? {};
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
    throw invalid('提醒间隔须为 1 至 1440 的整数分钟');
  }
  if (!['repeat', 'once'].includes(mode)) throw invalid('请选择提醒模式');
  const validTime = time => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  if (typeof quiet?.enabled !== 'boolean' || !validTime(quiet.start) || !validTime(quiet.end) ||
      (quiet.enabled && quiet.start === quiet.end)) throw invalid('请设置不同的免打扰开始和结束时间');
  const selected = {};
  for (const scope of scopes) {
    const list = channels?.[scope];
    if (list !== null && (!Array.isArray(list) || list.some(name => !CHANNELS.includes(name)))) {
      throw invalid('请选择有效的通知渠道');
    }
    // null follows the server configuration; [] explicitly silences this source.
    selected[scope] = list === null ? null : [...new Set(list)];
  }
  return { intervalMinutes, mode, quiet: { enabled: quiet.enabled, start: quiet.start, end: quiet.end }, channels: selected };
}

function minutes(time) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

// Use the same China Standard Time on local Windows and UTC Docker hosts.
function afterQuiet(time, quiet) {
  if (!quiet.enabled) return time;
  const start = minutes(quiet.start), end = minutes(quiet.end);
  const now = Math.floor((time + 8 * 3600_000) % DAY / MINUTE);
  const within = start < end ? now >= start && now < end : now >= start || now < end;
  return within ? time - time % MINUTE + (end - now + 1440) % 1440 * MINUTE : time;
}

const iso = time => Number.isFinite(time) ? new Date(time).toISOString() : null;
const isMarket = key => key.startsWith('["market",');

export class NotificationPolicy {
  constructor(store, defaultMs) {
    this.store = store;
    const settings = store?.settings?.();
    this.settings = settings ? validatePolicy(settings) : {
      intervalMinutes: Math.ceil(defaultMs / MINUTE), mode: 'repeat',
      quiet: { enabled: false, start: '01:00', end: '08:00' },
      channels: { instances: null, market: null }
    };
    this.intervalMs = settings ? this.settings.intervalMinutes * MINUTE : defaultMs;
    this.records = new Map();
    for (const entry of store?.read() ?? []) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
      // Both the original [key, attempt] and later six-field records lack a source.
      const [key, attempt, sent, notified, mute, failed, source] = entry;
      this.records.set(key, { attempt, sent, notified, mute, failed, source });
    }
  }

  configure(value) {
    const settings = validatePolicy(value);
    this.store?.saveSettings?.(settings);
    this.settings = settings;
    this.intervalMs = settings.intervalMinutes * MINUTE;
  }

  channels(scope, enabled) {
    const selection = this.settings.channels[scope];
    return CHANNELS.filter(name => enabled[name] && (!selection || selection.includes(name)));
  }

  quiet(now) {
    return afterQuiet(now, this.settings.quiet) > now;
  }

  save(records = this.records) {
    if (!this.store) return;
    this.store.write([...records].map(([key, record]) =>
      [key, record.attempt, record.sent, record.notified, record.mute, record.failed, record.source]));
  }

  mute(key, duration, now) {
    if (![0, 30, 60, 180].includes(duration)) throw invalid('请选择静音 30 分钟、1 小时、3 小时或取消静音');
    const previous = this.records.get(key);
    this.records.set(key, { ...previous, mute: duration ? now + duration * MINUTE : null });
    try { this.save(); }
    catch (error) {
      if (previous) this.records.set(key, previous);
      else this.records.delete(key);
      throw error;
    }
  }

  next(key, now) {
    const record = this.records.get(key);
    if (record?.notified && this.settings.mode === 'once') return null;
    const limited = Number.isFinite(record?.attempt) ? record.attempt + this.intervalMs : 0;
    return afterQuiet(Math.max(now, limited, record?.mute || 0), this.settings.quiet);
  }

  status(key, now, enabled) {
    const row = this.records.get(key);
    const next = this.next(key, now);
    return {
      lastSentAt: iso(row?.sent), lastAttemptAt: iso(row?.attempt), lastFailed: row?.failed === true,
      mutedUntil: row?.mute > now ? iso(row.mute) : null,
      nextAt: enabled ? iso(next) : null, waitingForChange: next === null, enabled
    };
  }

  // Only a successful inventory snapshot ends a continuous availability period.
  // Pauses, network errors and account switches do not synthesize a loss of stock.
  reserve(scope, items, keyOf, now, enabled, source) {
    const available = new Set(items.map(keyOf));
    // Stage updates, including rearming and pruning. A failed write must not
    // consume a cooldown for a notification that was never attempted.
    let staged;
    const changes = () => staged ??= new Map(this.records);
    for (const [key, record] of this.records) {
      if (isMarket(key) !== (scope === 'market')) continue;
      if (available.has(key)) {
        // The same host stays in one cooldown and mute window across accounts.
        // Only a snapshot of the last scope that saw it can establish a loss.
        if (record.notified && record.source !== source) changes().set(key, { ...record, source });
        continue;
      }
      const otherSource = record.source != null && record.source !== source;
      if (record.notified && otherSource && this.settings.mode === 'once') continue;
      if (!(record.mute > now) && now - (record.attempt ?? 0) > Math.max(7 * DAY, this.intervalMs)) {
        changes().delete(key);
      } else if (record.notified && !otherSource) {
        changes().set(key, { ...record, notified: false, source: null });
      }
    }
    const due = enabled ? items.filter(item => this.next(keyOf(item), now) === now) : [];
    // Reserve the whole batch before IO so two instances of one host stay together.
    for (const item of due) {
      const key = keyOf(item);
      changes().set(key, { ...this.records.get(key), attempt: now, failed: false, source });
    }
    if (staged) {
      this.save(staged);
      this.records = staged;
    }
    return due;
  }

  finish(items, keyOf, now, succeeded) {
    for (const item of items) {
      const record = this.records.get(keyOf(item));
      if (!record) continue;
      record.failed = !succeeded;
      if (succeeded) Object.assign(record, { sent: now, notified: true });
    }
    this.save();
  }
}
