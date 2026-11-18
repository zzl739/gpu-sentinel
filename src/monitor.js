import crypto from 'node:crypto';

const APPROVAL_TTL_MS = 10 * 60 * 1000;

export class Monitor {
  constructor({ provider, notifier, publicBaseUrl, pollIntervalMs, clock = () => new Date() }) {
    this.provider = provider;
    this.notifier = notifier;
    this.publicBaseUrl = publicBaseUrl;
    this.pollIntervalMs = pollIntervalMs;
    this.clock = clock;
    this.providerType = provider.kind || 'unknown';
    this.accountSession = null;
    this.targets = [];
    this.events = [];
    this.approvals = new Map();
    this.actionCooldowns = new Map();
    this.paused = false;
    this.lastCheckedAt = null;
    this.timer = null;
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
    const previous = new Map(this.targets.map((target) => [target.id, target.available]));
    this.targets = (await this.provider.listAvailability()).map((target) => {
      const cooldownUntil = this.actionCooldowns.get(target.id) || 0;
      if (cooldownUntil > this.clock().getTime()) return { ...target, available: false, availabilityLabel: '开机中', checkedAt: this.clock().toISOString() };
      this.actionCooldowns.delete(target.id);
      return { ...target, checkedAt: this.clock().toISOString() };
    });
    this.lastCheckedAt = this.clock().toISOString();
    this.event('check', `检测完成，发现 ${this.targets.filter((target) => target.available).length} 个可操作目标`);
    for (const target of this.targets.filter((item) => item.available)) {
      if (!previous.has(target.id) || previous.get(target.id) === false) {
        const approval = this.createApproval(target);
        if (notify) {
          const url = `${this.publicBaseUrl}/approve/${approval.token}`;
          const result = await this.notifier.sendAvailability(target, url);
          const message = !result.attempted
            ? `已生成 ${target.model} 确认请求（通知渠道未配置）`
            : result.succeeded > 0
              ? `已发送 ${target.model} 可用通知`
              : `通知发送失败：${result.errors.join('；')}`;
          this.event(result.attempted > 0 && result.succeeded === 0 ? 'error' : 'notification', message, { targetId: target.id });
        }
      }
    }
    return this.snapshot();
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
    const latest = (await this.provider.listAvailability()).find((target) => target.id === approval.targetId);
    if (!latest?.available) throw Object.assign(new Error('GPU 已不可用，未执行开机'), { statusCode: 409 });
    if (Number(latest.price) !== Number(approval.target.price)) throw Object.assign(new Error('价格已变化，未执行开机，请重新确认'), { statusCode: 409 });
    approval.status = 'executing';
    try {
      approval.result = await this.provider.startInstance(approval.targetId);
      approval.status = 'approved';
      approval.decidedAt = this.clock().toISOString();
      this.actionCooldowns.set(approval.targetId, this.clock().getTime() + 2 * 60 * 1000);
      this.event('started', `开机请求已提交：${approval.target.model}`, { targetId: approval.targetId });
      await this.check({ notify: false });
      return approval;
    } catch (error) {
      approval.status = 'pending';
      throw error;
    }
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.event('system', this.paused ? '监控已暂停' : '监控已继续');
    return this.snapshot();
  }

  async testNotification() {
    const result = await this.notifier.sendTest();
    if (!result.attempted) throw Object.assign(new Error('尚未配置 Server酱或 Webhook'), { statusCode: 400 });
    if (!result.succeeded) throw Object.assign(new Error(result.errors.join('；') || '测试通知发送失败'), { statusCode: 502 });
    this.event('notification', `测试通知发送成功（${result.succeeded}/${result.attempted}）`);
    return result;
  }

  setProvider(provider, accountSession = null) {
    this.provider = provider;
    this.providerType = provider.kind || 'unknown';
    this.accountSession = accountSession;
    this.targets = [];
    this.approvals.clear();
    this.actionCooldowns.clear();
    this.lastCheckedAt = null;
    this.event('system', '已切换 AutoDL 账号监控目标');
    return this.snapshot();
  }

  snapshot() {
    const approvals = [...this.approvals.values()].filter((item) => item.status === 'pending').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { providerType: this.providerType, accountSession: this.accountSession || null, notificationChannels: this.notifier.status(), paused: this.paused, lastCheckedAt: this.lastCheckedAt, targets: this.targets, events: this.events, approvals };
  }

  start() {
    this.check().catch((error) => this.event('error', `检测失败：${error.message}`));
    this.timer = setInterval(() => this.check().catch((error) => this.event('error', `检测失败：${error.message}`)), this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearInterval(this.timer); }
}
