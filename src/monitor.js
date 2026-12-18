import crypto from 'node:crypto';
import { displayInstance } from './providers.js';
import { NotificationPolicy } from './notification-policy.js';

const APPROVAL_TTL_MS = 10 * 60 * 1000;
const marketKey = row => JSON.stringify(['market', row.machineId]);

function notificationKey(target, providerType) {
  const namespace = target.provider || providerType;
  const machineId = String(target.machineId ?? '').trim();
  return JSON.stringify(machineId ? [namespace, 'machine', machineId] : [namespace, 'target', target.id]);
}

export class Monitor {
  constructor({ provider, notifier, publicBaseUrl, pollIntervalMs, minNotificationIntervalMs = 300_000, notificationThrottle, demo = false, clock = () => new Date() }) {
    this.demo = demo;
    this.provider = provider;
    this.notifier = notifier;
    this.publicBaseUrl = publicBaseUrl;
    this.pollIntervalMs = pollIntervalMs;
    this.policy = new NotificationPolicy(notificationThrottle, minNotificationIntervalMs);
    this.listeners = new Set();
    this.expiredScopes = new Set();
    this.loginAlert = null;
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
    this.changed();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed() {
    if (this.scheduled || !this.listeners.size) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      for (const listener of this.listeners) listener();
    });
  }

  configureNotifications(settings) {
    this.policy.configure(settings);
    this.event('system', '通知策略已保存');
    return this.snapshot();
  }

  muteMachine(body) {
    const { accountId, scope, id, minutes } = body ?? {};
    if (accountId !== (this.accountSession?.id ?? null)) {
      throw Object.assign(new Error('账号已切换，请刷新后重试'), { statusCode: 409 });
    }
    if (!['instances', 'market'].includes(scope) || typeof id !== 'string' || !id) {
      throw Object.assign(new Error('请指定要静音的机器'), { statusCode: 400 });
    }
    const market = scope === 'market';
    const row = market ? this.market.machines.find(item => String(item.machineId) === id)
      : this.targets.find(item => String(item.id) === id);
    if (!row) throw Object.assign(new Error('这台机器已不在当前监控列表'), { statusCode: 404 });
    this.policy.mute(market ? marketKey(row) : notificationKey(row, this.providerType), minutes, this.clock().getTime());
    const label = (market ? '市场 · ' : '实例 · ') + row.name;
    this.event('system', label + (minutes ? ' 已静音 ' + minutes + ' 分钟' : ' 已取消静音'));
    return this.snapshot();
  }

  createApproval(target) {
    const existing = [...this.approvals.values()].find((item) => item.targetId === target.id && item.status === 'pending' && item.expiresAt > this.clock().toISOString());
    if (existing && Number(existing.target.price) === Number(target.price)) return existing;
    // A token authorizes one quote only. Never change what an old link confirms.
    if (existing) existing.status = 'superseded';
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
    run.promise = this.runCheck(run).catch(async error => {
      if (run.controller.signal.aborted) return this.snapshot();
      if (error.code === 'AUTODL_LOGIN_EXPIRED') {
        await this.loginExpired('instances');
        if (run.controller.signal.aborted) return this.snapshot();
        throw Object.assign(new Error('AutoDL 登录已失效，请更新登录'), { code: error.code, statusCode: 502 });
      }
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

  setInstanceMonitored(accountId, instanceId, enabled, save) {
    if (!this.accountSession || this.accountSession.id !== accountId || !this.provider.setInstanceSelection) {
      throw Object.assign(new Error('当前账号不可用或已切换，请刷新后重试'), { statusCode: 409 });
    }
    const visible = [...this.targets, ...this.unmonitoredInstances];
    const row = visible.find(item => item.id === instanceId);
    if (!row) throw Object.assign(new Error('实例不存在或已移除，请刷新'), { statusCode: 404 });
    if (this.provider.isMonitored(instanceId) === enabled) return this.snapshot();
    if ([...this.approvals.values()].some(item => item.targetId === instanceId && item.status === 'executing')) {
      throw Object.assign(new Error('该实例正在提交开机请求，请稍后再试'), { statusCode: 409 });
    }

    // Commit synchronously before changing the running selection. Do not replace
    // the provider: its market scan and other instances' approvals must survive.
    const selection = save(visible.map(item => item.id));
    this.cancelInstances();
    this.provider.setInstanceSelection(selection);
    if (enabled) {
      this.unmonitoredInstances = this.unmonitoredInstances.filter(item => item !== row);
      this.targets.push({ ...row, available: false, availabilityLabel: '等待检测' });
    } else {
      this.targets = this.targets.filter(item => item !== row);
      this.unmonitoredInstances.push(displayInstance(row));
      for (const [token, item] of this.approvals) {
        if (item.targetId === instanceId && item.status === 'pending') this.approvals.delete(token);
      }
    }
    this.accountSession = { ...this.accountSession, monitorAll: selection.monitorAll, selectedCount: this.targets.length };
    this.event('system', (enabled ? '已开启实例监控：' : '已关闭实例监控：') + row.name);
    this.pollInstances();
    return this.snapshot();
  }

  pollInstances() {
    if (this.paused || this.inFlight) return;
    this.check().catch(error => {
      if (error.code !== 'AUTODL_LOGIN_EXPIRED') this.event('error', `实例检测失败：${error.message}`);
    });
  }

  clearLoginFailure(scope, recovered = true) {
    if (!this.expiredScopes.delete(scope) || this.expiredScopes.size) return;
    this.loginAlert?.abort();
    this.loginAlert = null;
    if (recovered) this.event('system', 'AutoDL 登录已恢复');
    else this.changed();
  }

  async loginExpired(scope) {
    // Instance and market queries share one login. A successful market scan
    // alone does not prove that a failed private instance API has recovered.
    if (!this.expiredScopes.size) this.event('error', 'AutoDL 登录已失效，请前往账号管理更新登录');
    this.expiredScopes.add(scope);
    if (this.loginAlert || this.policy.quiet(this.clock().getTime())) return;
    const channels = this.policy.channels(scope, this.notifier.status());
    if (!channels.length || !this.notifier.sendLoginExpired) return;
    const alert = this.loginAlert = new AbortController();
    try {
      const result = await this.notifier.sendLoginExpired(alert.signal, channels);
      if (alert.signal.aborted) return;
      if (result.succeeded) this.event('notification', '已发送 AutoDL 登录失效提醒');
      else this.event('error', '登录失效提醒发送失败，请检查通知渠道');
    } catch {
      if (!alert.signal.aborted) this.event('error', '登录失效提醒发送失败，请检查通知渠道');
    }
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
    this.clearLoginFailure('instances');
    this.unmonitoredInstances = unmonitoredInstances;
    if (this.accountSession) this.accountSession = { ...this.accountSession, selectedCount: targets.length };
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
    await this.dispatch('instances', items, ({ target }) => notificationKey(target, this.providerType), signal, run.notify);
    return this.snapshot();
  }

  async dispatch(scope, items, keyOf, signal, notify = true) {
    const channels = this.policy.channels(scope, this.notifier.status());
    const market = scope === 'market';
    const account = this.accountSession?.id ?? this.providerType;
    const { region, all, models } = this.market.settings;
    // Keep a compact, stable origin for market snapshots without persisting
    // another copy of the subscription's entire model list for every host.
    const source = market ? crypto.createHash('sha256')
      .update(JSON.stringify([account, region, all ? '*' : [...models].sort()])).digest('base64url') : account;
    const due = this.policy.reserve(scope, items, keyOf, this.clock().getTime(), notify && channels.length, source);
    if (!due.length) return;
    const result = market
      ? await this.notifier.sendMarketAvailability(due, signal, channels)
      : await this.notifier.sendAvailabilities(due, signal, channels);
    if (signal.aborted) return;
    if (result.attempted > 0) this.policy.finish(due, keyOf, this.clock().getTime(), result.succeeded > 0);
    if (result.succeeded > 0) {
      this.event('notification', market ? `已发送市场空卡通知（${due.length} 台机器）` : `已发送可用通知（${due.length} 个实例）`);
    }
    if (result.attempted > result.succeeded) {
      this.event('error', (market ? '市场通知失败：' : '通知发送失败：') + result.errors.join('；'));
    }
  }

  resetMarket(settings = {}, paused = this.market?.paused) {
    this.cancelMarket();
    if (!settings.enabled) this.clearLoginFailure('market', false);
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
      if (this.marketRun === run) {
        this.marketRun = null;
        this.changed();
      }
    });
    return run.promise;
  }

  async runMarketCheck(signal) {
    const market = this.market;
    try {
      const { counts, machines } = await this.provider.market.scan(market.settings, signal);
      if (signal.aborted) return;
      Object.assign(market, { counts, machines, checkedAt: this.clock().toISOString(), error: '' });
      this.clearLoginFailure('market');
      this.changed();
      await this.dispatch('market', machines, marketKey, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'AUTODL_LOGIN_EXPIRED') {
        Object.assign(market, { error: 'AutoDL 登录已失效，请更新登录', counts: [], machines: [] });
        await this.loginExpired('market');
        return;
      }
      const message = /登录|权限|授权/.test(error.message) ? '请更新当前账号的登录信息或检查市场权限' : '请检查网络、地区或市场接口';
      if (market.error !== message) this.event('error', '市场检测失败：' + message);
      Object.assign(market, { error: message, counts: [], machines: [] });
    }
  }

  assertApproval(approval, status) {
    if (this.approvals.get(approval.token) !== approval) throw Object.assign(new Error('实例监控设置已变更，确认链接已失效'), { statusCode: 409 });
    if (approval.status === 'superseded') throw Object.assign(new Error('价格已变化，未执行开机，请重新确认'), { statusCode: 409 });
    if (approval.status !== status) throw Object.assign(new Error('该确认请求已处理'), { statusCode: 409 });
    if (Date.parse(approval.expiresAt) <= this.clock().getTime()) {
      approval.status = 'expired';
      throw Object.assign(new Error('确认链接已过期，请重新检测'), { statusCode: 410 });
    }
  }

  async decide(token, decision) {
    const approval = this.approvals.get(token);
    if (!approval) throw Object.assign(new Error('确认链接无效'), { statusCode: 404 });
    this.assertApproval(approval, 'pending');
    if (decision === 'decline') {
      approval.status = 'declined';
      approval.decidedAt = this.clock().toISOString();
      this.event('declined', `已选择暂不开机：${approval.target.model}`, { targetId: approval.targetId });
      return approval;
    }
    if (decision !== 'approve') throw Object.assign(new Error('不支持的操作'), { statusCode: 400 });
    const provider = this.provider;
    const verify = (quote, status) => {
      if (provider !== this.provider) throw Object.assign(new Error('监控账号已切换，确认链接已失效'), { statusCode: 409 });
      this.assertApproval(approval, status);
      if (!quote?.available || quote.id !== approval.targetId) throw Object.assign(new Error('GPU 已不可用，未执行开机'), { statusCode: 409 });
      if (!Number.isFinite(Number(quote.price)) || Number(quote.price) !== Number(approval.target.price)) {
        approval.status = 'superseded';
        this.event('system', '价格已变化，旧确认已失效，请查看最新报价');
        throw Object.assign(new Error('价格已变化，未执行开机，请重新确认'), { statusCode: 409 });
      }
    };
    const latest = (await provider.listAvailability()).find((target) => target.id === approval.targetId);
    verify(latest, 'pending');
    approval.status = 'executing';
    try {
      approval.result = await provider.startInstance(approval.targetId, quote => verify(quote, 'executing'));
    } catch (error) {
      if (approval.status === 'executing') approval.status = 'pending';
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
    this.loginAlert?.abort();
    this.loginAlert = null;
    this.expiredScopes.clear();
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
    const channels = this.notifier.status();
    const time = Date.parse(now);
    const enabled = scope => this.policy.channels(scope, channels).length > 0;
    const instancesOn = enabled('instances'), marketOn = enabled('market');
    const notificationState = {
      instances: Object.fromEntries(this.targets.map(t => [t.id, this.policy.status(notificationKey(t, this.providerType), time, instancesOn)])),
      market: Object.fromEntries(market.machines.map(m => [m.machineId, this.policy.status(marketKey(m), time, marketOn)]))
    };
    return {
      providerType: this.providerType, accountSession: this.accountSession || null,
      notificationChannels: channels, notificationPolicy: this.demo ? null : this.policy.settings, notificationState,
      loginExpired: this.expiredScopes.size > 0, paused: this.paused, lastCheckedAt: this.lastCheckedAt,
      pollIntervalSeconds: this.pollIntervalMs / 1000, minNotificationIntervalSeconds: this.policy.intervalMs / 1000,
      targets: this.targets, unmonitoredInstances: this.unmonitoredInstances, events: this.events, approvals, market
    };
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
    this.loginAlert?.abort();
    this.cancelInstances();
    this.cancelMarket();
    if (this.timer) clearInterval(this.timer);
  }
}
