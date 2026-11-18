export class Notifier {
  constructor(config, fetchImpl = fetch) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  status() {
    return {
      serverChan: Boolean(this.config.serverChanSendKey),
      webhook: Boolean(this.config.webhookUrl)
    };
  }

  async sendServerChan(title, description) {
    if (!this.config.serverChanSendKey) return null;
    const endpoint = `https://sctapi.ftqq.com/${encodeURIComponent(this.config.serverChanSendKey)}.send`;
    const response = await this.fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title, desp: description })
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* HTTP status is still checked below. */ }
    if (!response.ok) throw new Error(`Server酱 HTTP ${response.status}`);
    if (payload && payload.code !== undefined && Number(payload.code) !== 0) {
      throw new Error(`Server酱返回失败：${payload.message || payload.code}`);
    }
    return { channel: 'serverChan', ok: true };
  }

  async sendWebhook(body) {
    if (!this.config.webhookUrl) return null;
    const response = await this.fetch(this.config.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
    return { channel: 'webhook', ok: true };
  }

  async dispatch({ title, description, webhookBody }) {
    const jobs = [];
    if (this.config.webhookUrl) jobs.push(this.sendWebhook(webhookBody));
    if (this.config.serverChanSendKey) jobs.push(this.sendServerChan(title, description));
    const results = await Promise.allSettled(jobs);
    const errors = results.filter((item) => item.status === 'rejected').map((item) => item.reason?.message || '通知发送失败');
    return {
      attempted: jobs.length,
      succeeded: results.filter((item) => item.status === 'fulfilled').length,
      errors
    };
  }

  async sendAvailability(target, approvalUrl) {
    const title = `${target.model} ${target.availabilityLabel || '可用'}，需要确认开机`;
    const description = `${target.name}｜${target.region}｜¥${target.price.toFixed(2)}/小时`;
    return this.dispatch({
      title,
      description: `${description}\n\n[在手机上选择是否开机](${approvalUrl})`,
      webhookBody: { event: 'gpu.available', title, description, approvalUrl, target }
    });
  }

  async sendTest() {
    const title = 'GPU 哨兵测试通知';
    const description = 'Server酱通知渠道连接正常。收到此消息表示微信推送配置已经生效。';
    return this.dispatch({
      title,
      description,
      webhookBody: { event: 'notification.test', title, description }
    });
  }
}
