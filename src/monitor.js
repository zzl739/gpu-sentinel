import crypto from 'node:crypto';

const APPROVAL_TTL_MS = 10 * 60 * 1000;

function notificationKey(target, providerType) {
  const namespace = target.provider || providerType;
  const machineId = String(target.machineId ?? '').trim();
  return JSON.stringify(machineId ? [namespace, 'machine', machineId] : [namespace, 'target', target.id]);
}

export class Monitor {
  constructor({ provider, notifier, publicBaseUrl, pollIntervalMs, minNotificationIntervalMs = 300_000, notificationThrottle, clock = () => new Date() }) {
    this.provider = provider;
    this.notifier = notifier;
    this.publicBaseUrl = publicBaseUrl;
    this.pollIntervalMs = pollIntervalMs;
    this.minNotificationIntervalMs = minNotificationIntervalMs;
    this.notificationThrottle = notificationThrottle;
    this.machineNotificationAttempts = new Map();
    this.clock = clock;
    this.providerType = provider.kind || 'unknown';
    this.accountSession = null;
    this.targets = [];
    this.unmonitoredInstances = [];
    this.events = [];
    this.approvals = new Map();
    this.actionCooldowns = new Map();
    this.paused = false;
    this.lastCheckedAt = null;
    this.timer = null;
    this.inFlight = null;
    this.resetMarket();
  }

  event(type, message, details = {}) {
    this.events.unshift({ id: crypto.randomUUID(), type, message, at: this.clock().toISOString(), ...details });
    this.events = this.events.slice(0, 50);
  }

  createApproval(target) {
    const existing = [...this.approvals.values()].find((item) => item.targetId === target.id && item.status === 'pending' && item.expiresAt > this.clock().toISOString());
    if (existing) return existing;
    const approval = {
      token: crypto.randomBytes(24).toString('base64url'),
      targetId: target.id,
      target: { ...target },
      status: 'pending',
      createdAt: this.clock().toISOString(),
      expiresAt: new Date(this.clock().getTime() + APPROVAL_TTL_MS).toISOString()
    };
    this.approvals.set(approval.token, approval);
    return approval;
  }

  async check({ notify = true } = {}) {
    if (this.paused) return this.snapshot();
    if (this.inFlight?.provider === this.provider) {
      this.inFlight.notify ||= notify;
      return this.inFlight.promise;
    }
    const run = { provider: this.provider, notify, controller: new AbortController() };
    run.promise = this.runCheck(run).catch(error => {
      if (run.controller.signal.aborted) return this.snapshot();
      throw error;
    }).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run.promise;
  }

  cancelInstances() {
    this.inFlight?.controller.abort();
    this.inFlight = null;
  }

  pollInstances() {
    if (this.paused || this.inFlight) return;
    this.check().catch(error => this.event('error', `实例检测失败：${error.message}`));
  }

  async runCheck(run) {
    const { provider } = run;
    const { signal } = run.controller;
    let targets, unmonitoredInstances = [];
    if (provider.listDashboard) {
      ({ targets, unmonitoredInstances } = await provider.listDashboard(signal));
    } else {
      targets = await provider.listAvailability(signal);
    }
    // A fast resume can clear paused before a cancelled provider request settles.
    if (signal.aborted) return this.snapshot();
    this.unmonitoredInstances = unmonitoredInstances;
    this.targets = targets.map((target) => {
      const cooldownUntil = this.actionCooldowns.get(target.id) || 0;
      if (cooldownUntil > this.clock().getTime()) return { ...target, available: false, availabilityLabel: '开机中', checkedAt: this.clock().toISOString() };
      this.actionCooldowns.delete(target.id);
      return { ...target, checkedAt: this.clock().toISOString() };
    });
    this.lastCheckedAt = this.clock().toISOString();
    this.event('check', `检测完成，发现 ${this.targets.filter((target) => target.available).length} 个可操作目标`);
    const now = this.clock().getTime();
    for (const [token, approval] of this.approvals) {
      if (approval.status !== 'executing' && Date.parse(approval.expiresAt) <= now - APPROVAL_TTL_MS) this.approvals.delete(token);
    }
    const executing = new Set([...this.approvals.values()].filter((item) => item.status === 'executing').map((item) => item.targetId));
    const items = this.targets.filter((item) => item.available && !executing.has(item.id)).map((target) => {
      const approval = this.createApproval(target);
      return { target, approvalUrl: `${this.publicBaseUrl.replace(/\/+$/, '')}/approve/${approval.token}` };
    });
    if (run.notify && items.length) {
      const due = this.reserveNotifications(items, ({ target }) => notificationKey(target, this.providerType));
      if (due.length) {
        const result = await this.notifier.sendAvailabilities(due, signal);
        if (signal.aborted) return this.snapshot();
        if (result.succeeded > 0) this.event('notification', `已发送可用通知（${due.length} 个实例）`);
        else if (result.attempted > 0) this.event('error', `通知发送失败：${result.errors.join('；')}`);
      }
    }
    return this.snapshot();
  }

  reserveNotifications(items, keyOf) {
    if (!items.length || !Object.values(this.notifier.status()).some(Boolean)) return [];
    const now = this.clock().getTime();
    const attempts = new Map(this.machineNotificationAttempts);
    for (const entry of this.notificationThrottle?.read() ?? []) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Number.isFinite(entry[1])) continue;
      const [key, timestamp] = entry;
      attempts.set(key, Math.max(attempts.get(key) ?? -Infinity, timestamp));
    }
    for (const [key, timestamp] of attempts) {
      if (now - timestamp >= this.minNotificationIntervalMs) attempts.delete(key);
    }
    const due = items.filter(item => !attempts.has(keyOf(item)));
    if (due.length) {
      // Reserve each host's window before sending, including failed attempts.
      for (const item of due) attempts.set(keyOf(item), now);
      this.machineNotificationAttempts = attempts;
      this.notificationThrottle?.write([...attempts]);
    }
    return due;
  }

  resetMarket(settings = {}, paused = this.market?.paused) {
    this.cancelMarket();
    this.market = {
      supported: Boolean(this.provider.market),
      paused: Boolean(settings.enabled && paused),
      settings: { enabled: false, all: false, models: [], region: '', ...settings },
      checkedAt: null, error: '', counts: [], machines: []
    };
  }

  cancelMarket() {
    this.marketRun?.controller.abort();
    this.marketRun = null;
  }

  setMarketPaused(paused) {
    if (!this.market.supported || !this.market.settings.enabled) {
      throw Object.assign(new Error('请先开启市场监控'), { statusCode: 409 });
    }
    if (this.market.paused === paused) return this.snapshot();
    this.resetMarket(this.market.settings, paused);
    this.event('system', paused ? '市场监控已暂停' : '市场监控已继续');
    if (!paused) this.checkMarket();
    return this.snapshot();
  }

  // Independent from instance checks: slow market pages never delay an approval.
  checkMarket() {
    if (this.market.paused || !this.market.supported || !this.market.settings.enabled) return;
    if (this.marketRun) return this.marketRun.promise;
    const run = { controller: new AbortController() };
    this.marketRun = run;
    run.promise = this.runMarketCheck(run.controller.signal).finally(() => {
      if (this.marketRun === run) this.marketRun = null;
    });
    return run.promise;
  }

  async runMarketCheck(signal) {
    const market = this.market;
    try {
      const { counts, machines } = await this.provider.market.scan(market.settings, signal);
      if (signal.aborted) return;
      Object.assign(market, { counts, machines, checkedAt: this.clock().toISOString(), error: '' });
      // A rental alert must never suppress an existing instance's power-on link.
      const due = this.reserveNotifications(machines, row => JSON.stringify(['market', row.machineId]));
      if (!due.length) return;
      const result = await this.notifier.sendMarketAvailability(due, signal);
      if (signal.aborted) return;
      if (result.succeeded > 0) this.event('notification', `已发送市场空卡通知（${due.length} 台机器）`);
      else if (result.attempted > 0) this.event('error', `市场通知失败：${result.errors.join('；')}`);
    } catch (error) {
      if (signal.aborted) return;
      const message = /登录|权限|授权/.test(error.message) ? '请更新当前账号的登录信息或检查市场权限' : '请检查网络、地区或市场接口';
      if (market.error !== message) this.event('error', '市场检测失败：' + message);
      Object.assign(market, { error: message, counts: [], machines: [] });
    }
  }

  async decide(token, decision) {
    const approval = this.approvals.get(token);
    if (!approval) throw Object.assign(new Error('确认链接无效'), { statusCode: 404 });
    if (approval.status !== 'pending') throw Object.assign(new Error('该确认请求已处理'), { statusCode: 409 });
    if (Date.parse(approval.expiresAt) <= this.clock().getTime()) {
      approval.status = 'expired';
      throw Object.assign(new Error('确认链接已过期，请重新检测'), { statusCode: 410 });
    }
    if (decision === 'decline') {
      approval.status = 'declined';
      approval.decidedAt = this.clock().toISOString();
      this.event('declined', `已选择暂不开机：${approval.target.model}`, { targetId: approval.targetId });
      return approval;
    }
    if (decision !== 'approve') throw Object.assign(new Error('不支持的操作'), { statusCode: 400 });
    const provider = this.provider;
    const latest = (await provider.listAvailability()).find((target) => target.id === approval.targetId);
    if (provider !== this.provider || this.approvals.get(token) !== approval) throw Object.assign(new Error('监控账号已切换，确认链接已失效'), { statusCode: 409 });
    if (approval.status !== 'pending') throw Object.assign(new Error('该确认请求已处理'), { statusCode: 409 });
    if (Date.parse(approval.expiresAt) <= this.clock().getTime()) {
      approval.status = 'expired';
      throw Object.assign(new Error('确认链接已过期，请重新检测'), { statusCode: 410 });
    }
    if (!latest?.available) throw Object.assign(new Error('GPU 已不可用，未执行开机'), { statusCode: 409 });
    if (Number(latest.price) !== Number(approval.target.price)) throw Object.assign(new Error('价格已变化，未执行开机，请重新确认'), { statusCode: 409 });
    approval.status = 'executing';
    try {
      approval.result = await provider.startInstance(approval.targetId);
    } catch (error) {
      approval.status = 'pending';
      throw error;
    }
    approval.status = 'approved';
    approval.decidedAt = this.clock().toISOString();
    if (provider === this.provider) {
      this.actionCooldowns.set(approval.targetId, this.clock().getTime() + 2 * 60 * 1000);
      this.event('started', `开机请求已提交：${approval.target.model}`, { targetId: approval.targetId });
      try { await this.check({ notify: false }); }
      catch (error) {
        if (provider === this.provider) this.event('error', `开机请求已提交，刷新失败：${error.message}`);
      }
    }
    return approval;
  }

  setPaused(paused) {
    if (this.paused === paused) return this.snapshot();
    this.paused = Boolean(paused);
    this.event('system', this.paused ? '实例监控已暂停' : '实例监控已继续');
    if (this.paused) this.cancelInstances();
    else this.pollInstances();
    return this.snapshot();
  }

  async testNotification() {
    const result = await this.notifier.sendTest();
    if (!result.attempted) throw Object.assign(new Error('尚未启用 Bark、Server酱或 Webhook 通知渠道'), { statusCode: 400 });
    if (!result.succeeded) throw Object.assign(new Error(result.errors.join('；') || '测试通知发送失败'), { statusCode: 502 });
    this.event('notification', `测试通知发送成功（${result.succeeded}/${result.attempted}）`);
    return result;
  }

  setProvider(provider, accountSession = null, marketSettings) {
    const sameAccount = accountSession?.id && this.accountSession?.id === accountSession.id;
    this.cancelInstances();
    this.provider = provider;
    this.providerType = provider.kind || 'unknown';
    this.accountSession = accountSession;
    this.resetMarket(marketSettings, Boolean(sameAccount && this.market.paused));
    this.targets = [];
    this.unmonitoredInstances = [];
    this.approvals.clear();
    this.actionCooldowns.clear();
    this.lastCheckedAt = null;
    this.event('system', '已切换 AutoDL 账号监控目标');
    return this.snapshot();
  }

  snapshot() {
    const now = this.clock().toISOString();
    const availableIds = new Set(this.targets.filter((target) => target.available).map((target) => target.id));
    const approvals = [...this.approvals.values()].filter((item) => item.status === 'pending' && item.expiresAt > now && availableIds.has(item.targetId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const market = { ...this.market, checking: Boolean(this.marketRun) };
    return { providerType: this.providerType, accountSession: this.accountSession || null, notificationChannels: this.notifier.status(), paused: this.paused, lastCheckedAt: this.lastCheckedAt, pollIntervalSeconds: this.pollIntervalMs / 1000, minNotificationIntervalSeconds: this.minNotificationIntervalMs / 1000, targets: this.targets, unmonitoredInstances: this.unmonitoredInstances, events: this.events, approvals, market };
  }

  start() {
    const tick = () => {
      this.checkMarket();
      this.pollInstances();
    };
    tick();
    this.timer = setInterval(tick, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.cancelInstances();
    this.cancelMarket();
    if (this.timer) clearInterval(this.timer);
  }
}
