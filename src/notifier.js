function barkApprovalUrl(value) {
  try {
    const url = new URL(value);
    const isLoopback = url.hostname === 'localhost' || url.hostname.startsWith('127.') || url.hostname === '[::1]';
    return url.protocol === 'https:' && !isLoopback ? url.href : '';
  } catch { return ''; }
}

const marketUrl = 'https://www.autodl.com/market/list';
const marketPreviewLimit = 8;

function marketSummary(machines) {
  const label = value => String(value).replace(/[\[\]<>\s]+/g, ' ').trim().slice(0, 32);
  const groups = new Map();
  // Always include the host with the single-machine maximum quoted in the title.
  for (const machine of [...machines].sort((a, b) => b.idle - a.idle)) {
    const heading = `${label(machine.model)} · ${label(machine.region)}`;
    if (!groups.has(heading)) groups.set(heading, []);
    groups.get(heading).push(machine);
  }
  const lines = [];
  let shown = 0;
  let groupsRemaining = groups.size;
  // Reserve space for other models and regions when a single group has many hosts.
  for (const [heading, hosts] of groups) {
    if (shown === marketPreviewLimit) break;
    groupsRemaining--;
    lines.push(heading);
    const limit = Math.max(1, marketPreviewLimit - shown - groupsRemaining);
    for (const host of hosts.slice(0, limit)) {
      const price = host.price === null ? '' : ` · ¥${host.price.toFixed(2)}/卡时`;
      lines.push(`空闲 ${host.idle} 卡 · ${label(host.name || host.machineId)}${price}`);
      shown++;
    }
  }
  if (shown < machines.length) lines.push(`另有 ${machines.length - shown} 台主机，请到算力市场查看。`);
  if (machines.length > 1) lines.push('空闲卡数按主机列出，不可跨机相加。');
  lines.push('仅提醒市场可租资源，未自动租用。');
  return lines.join('\n');
}

export class Notifier {
  constructor(config, fetchImpl = fetch) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  status() {
    const selected = this.config.notificationChannels || [];
    const enabled = (channel, value) => Boolean(value) && (!selected.length || selected.includes(channel));
    return {
      serverChan: enabled('serverchan', this.config.serverChanSendKey),
      bark: enabled('bark', this.config.barkDeviceKey),
      webhook: enabled('webhook', this.config.webhookUrl)
    };
  }

  async sendServerChan(title, description) {
    if (!this.config.serverChanSendKey) return null;
    const endpoint = `https://sctapi.ftqq.com/${encodeURIComponent(this.config.serverChanSendKey)}.send`;
    let response;
    try {
      response = await this.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title, desp: description }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
    } catch { throw new Error('无法连接 Server酱，请检查网络和服务地址'); }
    let payload = null;
    try { payload = await response.json(); } catch { /* HTTP status is still checked below. */ }
    if (!response.ok) throw new Error(`Server酱 HTTP ${response.status}`);
    if (payload?.code !== 0 && payload?.code !== '0') throw new Error('Server酱未确认推送成功，请检查 SendKey 和发送额度');
    return { channel: 'serverChan', ok: true };
  }

  async sendWebhook(body) {
    if (!this.config.webhookUrl) return null;
    let response;
    try {
      response = await this.fetch(this.config.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
    } catch { throw new Error('无法连接 Webhook，请检查网络和服务地址'); }
    if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
    return { channel: 'webhook', ok: true };
  }

  async sendBark(title, body, url) {
    let endpoint;
    try {
      endpoint = new URL(this.config.barkBaseUrl || 'https://api.day.app');
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error();
      endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/push`;
    } catch { throw new Error('BARK_BASE_URL 必须是有效的 HTTPS 服务地址，不含密钥或请求参数'); }
    let response;
    try {
      response = await this.fetch(endpoint.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ device_key: this.config.barkDeviceKey, title, body, group: 'GPU 哨兵', ...(url ? { url } : {}) }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
    } catch { throw new Error('无法连接 Bark 推送服务，请检查网络和服务地址'); }
    if (!response.ok) throw new Error(`Bark 推送失败（HTTP ${response.status}）`);
    const payload = await response.json().catch(() => null);
    if (payload?.code !== 200) throw new Error('Bark 未确认推送成功，请检查设备密钥和服务地址');
    return { channel: 'bark', ok: true };
  }

  async dispatch({ title, description, webhookBody, barkBody, barkUrl }) {
    const jobs = [];
    const enabled = this.status();
    if (enabled.webhook) jobs.push(this.sendWebhook(webhookBody));
    if (enabled.serverChan) jobs.push(this.sendServerChan(title, description));
    if (enabled.bark) jobs.push(this.sendBark(title, barkBody, barkUrl));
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
    const barkUrl = barkApprovalUrl(approvalUrl);
    return this.dispatch({
      title,
      description: `${description}\n\n[在手机上选择是否开机](${approvalUrl})`,
      barkBody: barkUrl ? description : `${description}\n当前没有手机可打开的 HTTPS 确认链接，请在电脑上确认。`,
      barkUrl,
      webhookBody: { event: 'gpu.available', title, description, approvalUrl, target }
    });
  }

  async sendAvailabilities(items) {
    const [{ target, approvalUrl }] = items;
    if (items.length === 1) return this.sendAvailability(target, approvalUrl);
    const title = `${items.length} 个 GPU 实例可确认开机`;
    const summaries = items.slice(0, 8).map(({ target: item }) => `${item.name}（${item.model}）`);
    if (items.length > summaries.length) summaries.push(`另有 ${items.length - summaries.length} 个，请在面板查看。`);
    const description = summaries.join('\n');
    const dashboardUrl = new URL('/', approvalUrl).href;
    const barkUrl = barkApprovalUrl(dashboardUrl);
    return this.dispatch({
      title,
      description: `${description}\n\n[打开监控总览选择实例](${dashboardUrl})`,
      barkBody: barkUrl ? description : `${description}\n请在运行 GPU 哨兵的电脑上确认。`,
      barkUrl,
      webhookBody: { event: 'gpu.available', title, description, approvalUrl, target, items }
    });
  }

  async sendMarketAvailability(machines) {
    if (!machines.length) return { attempted: 0, succeeded: 0, errors: [] };
    const items = machines.map(({ machineId, name, region, model, idle, price }) => ({
      machineId, name, region, model, idle, price: Number.isFinite(price) ? price : null
    }));
    const totalIdle = items.reduce((sum, item) => sum + item.idle, 0);
    const totalMachines = items.length;
    const maxIdle = items.reduce((max, item) => Math.max(max, item.idle), 0);
    const title = `AutoDL 市场可租 · ${totalMachines} 台主机，单机最多空闲 ${maxIdle} 卡`;
    const description = marketSummary(items);
    return this.dispatch({
      title,
      description: `${description.replaceAll('\n', '  \n')}\n\n[查看 AutoDL 算力市场](${marketUrl})`,
      barkBody: description,
      barkUrl: marketUrl,
      webhookBody: { event: 'market.available', title, description, marketUrl, totalMachines, totalIdle, machines: items }
    });
  }

  async sendTest() {
    const title = 'GPU 哨兵测试通知';
    const description = '收到此消息表示 GPU 哨兵的通知渠道已送达。这条测试不会启动实例。';
    return this.dispatch({
      title,
      description,
      barkBody: description,
      webhookBody: { event: 'notification.test', title, description }
    });
  }
}
