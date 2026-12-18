import { setTimeout as delay } from 'node:timers/promises';
import { BarkConnectError, BarkTransportError, postBarkWithFallback } from './bark-transport.js';
import { rentalUrl } from './market.js';

function requestSignal(signal, ms = 10_000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Keep monitor-only metadata and arbitrary upstream fields out of webhook payloads.
function webhookItem({ target, approvalUrl }) {
  const { id, name, provider, model, region, price, instanceStatus, gpuAmount,
    machineId, regionSigns, available, availabilityLabel, statusAt, checkedAt } = target;
  return {
    target: { id, name, provider, model, region, price, instanceStatus, gpuAmount,
      machineId, regionSigns, available, availabilityLabel, statusAt, checkedAt },
    approvalUrl
  };
}

function deliveryResult(results, channels) {
  const successes = results.filter(item => item.status === 'fulfilled').map(item => item.value.channel);
  const errors = results.filter(item => item.status === 'rejected').map(item => item.reason?.message || '通知发送失败');
  return {
    attempted: results.length, succeeded: successes.length, errors,
    ...(channels !== undefined ? { succeededChannels: successes } : {})
  };
}

function barkApprovalUrl(value) {
  try {
    const url = new URL(value);
    const isLoopback = url.hostname === 'localhost' || url.hostname.startsWith('127.') || url.hostname === '[::1]';
    return url.protocol === 'https:' && !isLoopback ? url.href : '';
  } catch { return ''; }
}

const marketListUrl = 'https://www.autodl.com/market/list';
const marketPreviewLimit = 8;

function marketSummary(machines) {
  const label = value => String(value).replace(/[\[\]<>\s]+/g, ' ').trim().slice(0, 32);
  const groups = new Map();
  for (const machine of machines) {
    const heading = `${label(machine.model)} · ${label(machine.region)}`;
    if (!groups.has(heading)) groups.set(heading, []);
    groups.get(heading).push(machine);
  }
  const lines = [];
  const first = machines[0];
  if (first.rentalUrl) lines.push(`点击直达 ${label(first.name || first.machineId)} 的租用页（默认 1 卡）`);
  let shown = 0;
  let groupsRemaining = groups.size;
  // Reserve space for other models and regions when a single group has many hosts.
  for (const [heading, hosts] of groups) {
    if (shown === marketPreviewLimit) break;
    groupsRemaining--;
    lines.push(heading);
    // Keep the single-host maximum visible even if a linkable host was promoted above it.
    const minimum = shown === 0 && hosts[1]?.idle > first.idle ? 2 : 1;
    const limit = Math.max(minimum, marketPreviewLimit - shown - groupsRemaining);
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
  constructor(config, fetchImpl, waitForRetry = delay) {
    this.config = config;
    this.fetch = fetchImpl ?? fetch;
    // Even direct-only requests need transport-level proof that a POST was not submitted.
    this.barkFetch = fetchImpl ?? ((url, options) => postBarkWithFallback(url, options, config.barkFallbackProxy));
    this.waitForRetry = waitForRetry;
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

  async sendServerChan(title, description, signal) {
    if (!this.config.serverChanSendKey) return null;
    const endpoint = `https://sctapi.ftqq.com/${encodeURIComponent(this.config.serverChanSendKey)}.send`;
    let response;
    try {
      response = await this.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title, desp: description }),
        redirect: 'error',
        signal: requestSignal(signal)
      });
    } catch { throw new Error('无法连接 Server酱，请检查网络和服务地址'); }
    let payload = null;
    try { payload = await response.json(); } catch { /* HTTP status is still checked below. */ }
    if (!response.ok) throw new Error(`Server酱 HTTP ${response.status}`);
    if (payload?.code !== 0 && payload?.code !== '0') throw new Error('Server酱未确认推送成功，请检查 SendKey 和发送额度');
    return { channel: 'serverChan', ok: true };
  }

  async sendWebhook(body, signal) {
    if (!this.config.webhookUrl) return null;
    let response;
    try {
      response = await this.fetch(this.config.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: requestSignal(signal)
      });
    } catch { throw new Error('无法连接 Webhook，请检查网络和服务地址'); }
    if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
    return { channel: 'webhook', ok: true };
  }

  async sendBark(title, body, url, signal) {
    let endpoint;
    try {
      endpoint = new URL(this.config.barkBaseUrl || 'https://api.day.app');
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error();
      endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/push`;
    } catch { throw new Error('BARK_BASE_URL 必须是有效的 HTTPS 服务地址，不含密钥或请求参数'); }
    const post = async () => {
      signal?.throwIfAborted();
      return this.barkFetch(endpoint.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ device_key: this.config.barkDeviceKey, title, body, group: 'GPU 哨兵', ...(url ? { url } : {}) }),
        redirect: 'error',
        signal: requestSignal(signal, this.config.barkFallbackProxy ? 15_000 : 10_000)
      });
    };
    let response;
    try {
      response = await post().catch(async error => {
        if (!(error instanceof BarkConnectError) || signal?.aborted) throw error;
        await this.waitForRetry(2_000, undefined, { signal });
        return post();
      });
    } catch (error) {
      if (error instanceof BarkTransportError) throw error;
      throw new Error('无法连接 Bark 推送服务，请检查网络和服务地址');
    }
    if (!response.ok) throw new Error(`Bark 推送失败（HTTP ${response.status}）`);
    const payload = await response.json().catch(() => null);
    if (payload?.code !== 200) throw new Error('Bark 未确认推送成功，请检查设备密钥和服务地址');
    return { channel: 'bark', ok: true };
  }

  async dispatch({ title, description, webhookBody, barkBody, barkUrl }, signal, channels) {
    if (signal?.aborted) return deliveryResult([], channels);
    const jobs = [];
    const configured = this.status();
    const enabled = key => configured[key] && (channels === undefined || (Array.isArray(channels) && channels.includes(key)));
    if (enabled('webhook')) jobs.push(this.sendWebhook(webhookBody, signal));
    if (enabled('serverChan')) jobs.push(this.sendServerChan(title, description, signal));
    if (enabled('bark')) jobs.push(this.sendBark(title, barkBody, barkUrl, signal));
    return deliveryResult(await Promise.allSettled(jobs), channels);
  }

  async sendAvailability(target, approvalUrl, signal, channels) {
    const title = `${target.model} ${target.availabilityLabel || '可用'}，需要确认开机`;
    const description = `${target.name}｜${target.region}｜¥${target.price.toFixed(2)}/小时`;
    const barkUrl = barkApprovalUrl(approvalUrl);
    return this.dispatch({
      title,
      description: `${description}\n\n[在手机上选择是否开机](${approvalUrl})`,
      barkBody: barkUrl ? description : `${description}\n当前没有手机可打开的 HTTPS 确认链接，请在电脑上确认。`,
      barkUrl,
      webhookBody: { event: 'gpu.available', title, description, ...webhookItem({ target, approvalUrl }) }
    }, signal, channels);
  }

  async sendAvailabilities(items, signal, channels) {
    if (!items.length) return deliveryResult([], channels);
    if (items.length === 1) return this.sendAvailability(items[0].target, items[0].approvalUrl, signal, channels);
    const title = `${items.length} 个 GPU 实例可确认开机`;
    const summaries = items.slice(0, 8).map(({ target: item }) => `${item.name}（${item.model}）`);
    if (items.length > summaries.length) summaries.push(`另有 ${items.length - summaries.length} 个，请在面板查看。`);
    const description = summaries.join('\n');
    const dashboardUrl = new URL('/', items[0].approvalUrl).href;
    const barkUrl = barkApprovalUrl(dashboardUrl);
    const webhookItems = items.map(webhookItem);
    return this.dispatch({
      title,
      description: `${description}\n\n[打开监控总览选择实例](${dashboardUrl})`,
      barkBody: barkUrl ? description : `${description}\n请在运行 GPU 哨兵的电脑上确认。`,
      barkUrl,
      webhookBody: { event: 'gpu.available', title, description, ...webhookItems[0], items: webhookItems }
    }, signal, channels);
  }

  async sendMarketAvailability(machines, signal, channels) {
    if (!machines.length) return deliveryResult([], channels);
    const items = machines.map(({ machineId, name, region, regionSign, model, idle, price }) => {
      const url = rentalUrl({ machineId, regionSign });
      return {
        machineId, name, region, model, idle, price: Number.isFinite(price) ? price : null,
        ...(url ? { rentalUrl: url } : {})
      };
    }).sort((a, b) => b.idle - a.idle);
    const totalIdle = items.reduce((sum, item) => sum + item.idle, 0);
    const totalMachines = items.length;
    const maxIdle = items[0].idle;
    const firstDirect = items.findIndex(item => item.rentalUrl);
    if (firstDirect > 0) items.unshift(...items.splice(firstDirect, 1));
    const marketUrl = items[0].rentalUrl || marketListUrl;
    const action = items[0].rentalUrl ? '打开首台主机的租用页' : '查看 AutoDL 算力市场';
    const title = `AutoDL 市场可租 · ${totalMachines} 台主机，单机最多空闲 ${maxIdle} 卡`;
    const description = marketSummary(items);
    return this.dispatch({
      title,
      description: `${description.replaceAll('\n', '  \n')}\n\n[${action}](${marketUrl})`,
      barkBody: description,
      barkUrl: marketUrl,
      webhookBody: { event: 'market.available', title, description, marketUrl, totalMachines, totalIdle, machines: items }
    }, signal, channels);
  }

  async sendLoginExpired(signal, channels) {
    const title = 'AutoDL 登录已过期';
    const description = '请重新登录 AutoDL，然后在 GPU 哨兵的「账号管理」中选择「更新登录」。';
    return this.dispatch({
      title, description, barkBody: description,
      webhookBody: { event: 'autodl.login_expired', title, description }
    }, signal, channels);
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
