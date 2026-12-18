import { AutoDLMarket, machineQuery } from './market.js';
import { createRequire } from 'node:module';

const { version } = createRequire(import.meta.url)('../package.json');

export class MockProvider {
  constructor(targets) {
    this.kind = 'mock';
    this.targets = new Map(targets.map((target) => [target.id, { ...target }]));
  }

  async listAvailability() {
    return [...this.targets.values()].map((target) => ({ ...target }));
  }

  async startInstance(targetId) {
    const target = this.targets.get(targetId);
    if (!target) throw new Error('目标不存在');
    if (!target.available) throw new Error('GPU 已不可用，请重新检测');
    target.available = false;
    target.instanceStatus = 'running';
    target.availabilityLabel = '运行中';
    return { instanceId: `demo-${targetId}-${Date.now()}`, status: 'starting' };
  }
}

export class ManagedProvider {
  constructor() { this.kind = 'managed'; }
  async listAvailability() { return []; }
  async startInstance() { throw new Error('尚未绑定可用的 AutoDL 账号'); }
}

export class HttpProvider {
  constructor({ baseUrl, token }) {
    if (!baseUrl) throw new Error('HTTP provider requires GPU_PROVIDER_BASE_URL');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    this.kind = 'http';
  }

  async request(path, options = {}) {
    const response = await fetch(`${this.baseUrl}${path}`, { ...options, headers: this.headers });
    if (!response.ok) throw new Error(`Provider API ${response.status}`);
    return response.json();
  }

  async listAvailability() {
    const data = await this.request('/availability');
    if (!Array.isArray(data.targets)) throw new Error('Provider response must contain targets[]');
    return data.targets;
  }

  async startInstance(targetId) {
    return this.request(`/targets/${encodeURIComponent(targetId)}/start`, {
      method: 'POST',
      body: JSON.stringify({ confirmed: true })
    });
  }
}

const AUTODL_GPU_NAMES = {
  h800: 'H800 80GB',
  'v-48g': '4090 48GB',
  'pro6000-p': 'RTX PRO 6000 96GB',
  'v-32g-p': '4080(S) 32GB',
  'v-48g-350w': '3090 48GB',
  '5090-p': 'RTX 5090 32GB',
  '4090D': 'RTX 4090D'
};

// Only these fields are needed to display an instance outside the monitoring allowlist.
export function displayInstance({ id, name, provider, model, region, price, instanceStatus, gpuAmount, instanceOrder }) {
  return {
    id, name, provider, model, region, price, instanceStatus, gpuAmount,
    ...(instanceOrder !== undefined ? { instanceOrder } : {})
  };
}

export class AutoDLProProvider {
  constructor({ token, baseUrl = 'https://api.autodl.com', instanceUuids = [], overrides = {}, startCommand = '', fetchImpl = fetch }) {
    if (!token) throw new Error('AutoDL Pro provider requires AUTODL_TOKEN');
    this.kind = 'autodl-pro';
    this.token = token;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.instanceUuids = new Set(instanceUuids);
    this.overrides = overrides;
    this.startCommand = startCommand;
    this.fetch = fetchImpl;
  }

  async request(path, body) {
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: this.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000)
    });
    let data;
    try { data = await response.json(); } catch { throw new Error(`AutoDL API 返回了非 JSON 响应（HTTP ${response.status}）`); }
    if (!response.ok || data.code !== 'Success') {
      const message = data?.msg || data?.code || `HTTP ${response.status}`;
      throw new Error(`AutoDL API 请求失败：${message}`);
    }
    return data;
  }

  async listInstances() {
    const items = [];
    let pageIndex = 1;
    let maxPage = 1;
    do {
      const response = await this.request('/api/v1/dev/instance/pro/list', { page_index: pageIndex, page_size: 100 });
      const page = response.data || {};
      items.push(...(Array.isArray(page.list) ? page.list : []));
      maxPage = Math.max(1, Number(page.max_page || 1));
      pageIndex += 1;
    } while (pageIndex <= maxPage && pageIndex <= 100);
    return items;
  }

  mapInstance(instance) {
    const override = this.overrides[instance.uuid] || {};
    const status = String(instance.status || 'unknown').toLowerCase();
    const canRequestStart = status === 'stopped';
    return {
      id: instance.uuid,
      name: override.name || instance.name || instance.uuid,
      provider: 'AutoDL Pro',
      model: override.model || AUTODL_GPU_NAMES[instance.gpu_spec_uuid] || instance.gpu_spec_uuid || 'GPU',
      region: override.region || instance.region_name || instance.region_sign || '自动调度',
      price: Number(override.price || 0),
      available: canRequestStart,
      availabilityLabel: canRequestStart ? '可确认开机' : (status === 'running' ? '运行中' : status),
      instanceStatus: status,
      gpuAmount: Number(instance.req_gpu_amount || 1),
      statusAt: instance.status_at || null
    };
  }

  async listDashboard() {
    const targets = [], unmonitoredInstances = [];
    for (const instance of await this.listInstances()) {
      const target = this.mapInstance(instance);
      if (!this.instanceUuids.size || this.instanceUuids.has(instance.uuid)) targets.push(target);
      else unmonitoredInstances.push(displayInstance(target));
    }
    return { targets, unmonitoredInstances };
  }

  async listAvailability() {
    return (await this.listDashboard()).targets;
  }

  async startInstance(targetId, beforeStart) {
    if (this.instanceUuids.size > 0 && !this.instanceUuids.has(targetId)) throw new Error('实例不在 AutoDL 允许列表中');
    const latest = (await this.listAvailability()).find((target) => target.id === targetId);
    if (!latest) throw new Error('AutoDL Pro 实例不存在或不在允许列表中');
    if (latest.instanceStatus !== 'stopped') throw new Error(`实例当前状态为 ${latest.availabilityLabel}，未执行开机`);
    beforeStart?.(latest);
    const body = { instance_uuid: targetId, payload: 'gpu' };
    if (this.startCommand) body.start_command = this.startCommand;
    const response = await this.request('/api/v1/dev/instance/pro/power_on', body);
    return { instanceId: targetId, status: 'starting', requestId: response.request_id || '' };
  }
}

function firstValue(object, keys, fallback = undefined) {
  for (const key of keys) {
    if (object?.[key] !== undefined && object[key] !== null && object[key] !== '') return object[key];
  }
  return fallback;
}

const standardRoutes = {
  main: ['/api/v1/instance', '/api/v1/user/machine/list', '/api/v1/instance/power_on'],
  sub: ['/api/v1/sub_user/instance', '/api/v1/sub_user/user/machine/list', '/api/v1/sub_user/instance/power_on']
};

const inventoryPageSize = 100;
const inventoryPageLimit = 100;
const inventoryConcurrency = 3;

function loginExpiredError() {
  return Object.assign(new Error('AutoDL 登录已失效，请重新登录并更新账号'), { code: 'AUTODL_LOGIN_EXPIRED' });
}

function isLoginExpired(data) {
  const code = String(data?.code ?? '').replace(/[\s_-]/g, '').toLowerCase();
  if (/^(?:401|notlogin|notloggedin|loginrequired|invalidtoken|(?:login|session|token|accesstoken|jwt)(?:expired?|timeout|invalid))$/.test(code)) return true;
  return [data?.msg, data?.message].some(message => typeof message === 'string' && (
    /(?:登[录陆](?:状态|凭证|会话|信息|态)?|会话|令牌|token)\s*(?:已经|已)?(?:过期|失效|超时)|未登[录陆]|请先登[录陆]/i.test(message) ||
    /\b(?:login|session|token|jwt)\s+(?:(?:has|is)\s+)?(?:expired|timed out)\b/i.test(message)
  ));
}

export class AutoDLStandardProvider {
  constructor({
    accountType = 'sub', authorization, cookie = '', appVersion = '', baseUrl = 'https://www.autodl.com',
    instanceListPath, machineListPath, powerOnPath, referer = 'https://www.autodl.com/console/instance/list',
    instanceUuids = [], monitorAll = false, excludedInstanceUuids = [], marketOnly = false, overrides = {}, fetchImpl = fetch
  }) {
    if (!authorization) throw new Error('AutoDL standard provider requires AUTODL_WEB_AUTHORIZATION');
    if (!instanceUuids.length && monitorAll !== true && !marketOnly) throw new Error('AutoDL standard provider requires AUTODL_STANDARD_INSTANCE_UUIDS allowlist');
    if (accountType !== 'main' && accountType !== 'sub') throw new Error('无效的 AutoDL 账号类型');
    const [defaultList, defaultInventory, defaultPowerOn] = standardRoutes[accountType];
    const normalize = (value) => value.startsWith('/') ? value : `/${value}`;
    this.kind = 'autodl-standard';
    this.accountType = accountType;
    this.authorization = authorization;
    this.cookie = cookie;
    this.appVersion = appVersion;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.instanceListPath = normalize(instanceListPath ?? defaultList);
    this.machineListPath = normalize(machineListPath ?? defaultInventory);
    this.powerOnPath = normalize(powerOnPath ?? defaultPowerOn);
    this.referer = referer;
    this.setInstanceSelection({ monitorAll, instanceUuids, excludedInstanceUuids });
    this.overrides = overrides;
    this.fetch = fetchImpl;
    this.market = new AutoDLMarket(this);
  }

  setInstanceSelection({ monitorAll = false, instanceUuids = [], excludedInstanceUuids = [] }) {
    this.monitorAll = monitorAll === true;
    this.instanceUuids = new Set(instanceUuids);
    this.excludedInstanceUuids = new Set(excludedInstanceUuids);
  }

  isMonitored(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    return this.monitorAll ? !this.excludedInstanceUuids.has(id) : this.instanceUuids.has(id);
  }

  async request(path, body, signal) {
    const catalog = body === undefined;
    const timeout = AbortSignal.timeout(12_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const options = {
      method: catalog ? 'GET' : 'POST',
      headers: catalog ? {} : {
        authorization: this.authorization,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(this.appVersion ? { appversion: this.appVersion } : {}),
        'content-type': 'application/json;charset=UTF-8',
        'user-agent': `Mozilla/5.0 GPU-Sentinel/${version}`,
        origin: new URL(this.baseUrl).origin,
        referer: this.referer
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: requestSignal
    };
    let response;
    try { response = await this.fetch(`${this.baseUrl}${path}`, options); }
    catch {
      requestSignal.throwIfAborted();
      throw new Error('无法连接 AutoDL 网页接口，请检查网络');
    }
    requestSignal.throwIfAborted();
    if (response.status === 401) throw loginExpiredError();
    let data;
    try { data = await response.json(); } catch {
      requestSignal.throwIfAborted();
      throw new Error(`AutoDL 网页接口返回了非 JSON 响应（HTTP ${response.status}）`);
    }
    requestSignal.throwIfAborted();
    if (!response.ok || data?.code !== 'Success') {
      // Upstream errors may echo account/session data. Only expose known categories.
      if (response.status === 403 || /权限不足|无当前资源访问权限|无权访问/.test(data?.msg || data?.message)) {
        throw new Error('AutoDL 网页接口请求失败：无当前资源访问权限');
      }
      if ((response.ok || response.status === 400) && isLoginExpired(data)) throw loginExpiredError();
      throw new Error(response.ok ? 'AutoDL 网页接口请求失败，请检查账号或稍后重试' : `AutoDL 网页接口请求失败（HTTP ${response.status}）`);
    }
    return data;
  }

  async listAccountInstances(signal) {
    const instances = new Map();
    const pageSize = 100;
    for (let page = 1; page <= 100; page++) {
      signal?.throwIfAborted();
      const { data } = await this.request(this.instanceListPath, {
        date_from: '', date_to: '', page_index: page, page_size: pageSize, status: [], charge_type: [],
        ...(this.accountType === 'main' ? { sub_name: '', unbind_sub_user: false } : {})
      }, signal);
      if (!Array.isArray(data?.list)) throw new Error('AutoDL 实例列表格式异常');
      const rows = data.list;
      const previousSize = instances.size;
      for (const instance of rows) {
        if (instance.uuid) instances.set(instance.uuid, instance);
      }
      if (instances.size === previousSize) break;
      const pages = Number(data.max_page);
      const total = Number(data.total_count ?? data.total);
      if (pages > 0 ? page >= pages : total > 0 ? instances.size >= total : rows.length < pageSize) break;
    }
    return [...instances.values()];
  }

  async listSelectableInstances() {
    return (await this.listAccountInstances()).map((instance) => {
      const details = this.details(instance);
      return {
        id: instance.uuid,
        name: instance.machine_alias || instance.name || instance.uuid,
        status: String(instance.status || 'unknown').toLowerCase(),
        model: details.model,
        region: instance.region_name || instance.region_sign || details.regionSigns.join(',') || '未知地区'
      };
    });
  }

  details(instance) {
    const override = this.overrides[instance.uuid] || {};
    const gpuInfo = instance.gpu_info || instance.gpu || {};
    const gpuType = override.gpuType || firstValue(instance, ['gpu_type_name', 'gpu_name', 'gpu_alias_name'], firstValue(gpuInfo, ['gpu_type_name', 'gpu_name', 'alias_name']));
    // Snapshot aliases are display names, not necessarily valid market filters.
    const snapshotModel = typeof instance.snapshot_gpu_alias_name === 'string' ? instance.snapshot_gpu_alias_name.trim() : '';
    const regionValue = override.regionSigns || firstValue(instance, ['region_sign_list', 'region_signs', 'region_sign'], []);
    const regionSigns = Array.isArray(regionValue) ? regionValue : (regionValue ? [regionValue] : []);
    return {
      machineId: override.machineId || firstValue(instance, ['machine_id', 'machine_uuid']),
      gpuType,
      model: gpuType || snapshotModel || 'GPU',
      gpuAmount: Number(override.gpuAmount || firstValue(instance, ['req_gpu_amount', 'gpu_num', 'gpu_amount'], 1)),
      regionSigns,
      // A configured fallback must never hide a changed live quote at approval time.
      price: Number(firstValue(instance, ['payg_price', 'price'], override.price || 0))
    };
  }

  async scanInventoryGroup({ details, pending }, signal) {
    const { regionSigns, gpuType, gpuAmount } = details;
    const seen = new Set();
    let pages = 0, total = 0, read = 0, size = inventoryPageSize;
    for (let page = 1; page <= inventoryPageLimit; page++) {
      signal.throwIfAborted();
      const { data } = await this.request(this.machineListPath,
        machineQuery(regionSigns, gpuType ? [gpuType] : [], gpuAmount, page, inventoryPageSize), signal);
      signal.throwIfAborted();
      if (!Array.isArray(data?.list)) throw new Error('AutoDL 原机器库存格式异常');
      const previous = seen.size;
      for (const machine of data.list) {
        const id = machine?.machine_id;
        if (!id) throw new Error('AutoDL 原机器库存格式异常');
        seen.add(id);
        const matches = pending.get(id);
        if (!matches) continue;
        const value = machine.gpu_idle_num;
        const idle = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
        if (!Number.isSafeInteger(idle) || idle < 0) throw new Error('AutoDL 原机器空闲卡数异常');
        for (const row of matches) row.availability = { available: idle >= gpuAmount, idle, found: true };
        pending.delete(id);
        if (!pending.size) return;
      }

      pages = Number(data.max_page) || pages;
      total = Number(data.result_total ?? data.total_count ?? data.total) || total;
      size = Number(data.page_size) || size;
      read += data.list.length;
      const more = pages > 0 ? page < pages : total > 0 ? read < total : data.list.length >= size;
      if (seen.size === previous && (data.list.length || more)) throw new Error('AutoDL 原机器库存分页异常');
      if (!more) return;
    }
    throw new Error('AutoDL 原机器库存页数超出上限');
  }

  async machineHasCapacity(details, signal) {
    const row = { details };
    await this.checkInventory([row], signal);
    return row.availability || { available: false, idle: 0, found: false };
  }

  async checkInventory(rows, signal) {
    signal?.throwIfAborted();
    // Each query and its results belong to this round only, including power-on rechecks.
    const groups = new Map();
    for (const row of rows) {
      const { machineId, regionSigns, gpuType, gpuAmount } = row.details;
      if (!machineId || !regionSigns.length) {
        row.availability = { available: false, reason: '缺少机器或地区信息，请配置覆盖项' };
        continue;
      }
      if (!Number.isSafeInteger(gpuAmount) || gpuAmount < 1) throw new Error('AutoDL 实例所需卡数异常');
      const key = JSON.stringify([[...new Set(regionSigns)].sort(), gpuType || '', gpuAmount]);
      if (!groups.has(key)) groups.set(key, { details: row.details, pending: new Map() });
      const { pending } = groups.get(key);
      if (!pending.has(machineId)) pending.set(machineId, []);
      pending.get(machineId).push(row);
    }
    if (!groups.size) return;
    const controller = new AbortController();
    const scoped = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const queue = groups.values();
    const worker = async () => {
      for (const group of queue) await this.scanInventoryGroup(group, scoped);
    };
    try {
      await Promise.all(Array.from({ length: Math.min(inventoryConcurrency, groups.size) }, worker));
    } catch (error) {
      controller.abort();
      throw error;
    }
  }

  async listDashboard(signal) {
    const targets = [], unmonitoredInstances = [];
    const instances = await this.listAccountInstances(signal);
    signal?.throwIfAborted();
    const rows = instances.map((instance, instanceOrder) => {
      const status = String(instance.status || 'unknown').toLowerCase();
      const details = this.details(instance);
      const price = details.price >= 100 ? details.price / 1000 : details.price;
      const info = {
        id: instance.uuid,
        instanceOrder,
        name: this.overrides[instance.uuid]?.name || instance.machine_alias || instance.name || instance.uuid,
        provider: 'AutoDL 普通实例',
        model: details.model,
        region: instance.region_name || instance.region_sign || details.regionSigns.join(',') || '未知地区',
        price,
        instanceStatus: status,
        gpuAmount: details.gpuAmount
      };
      const isStopped = status === 'stopped' || status === 'shutdown';
      return { info, details, isStopped };
    });
    await this.checkInventory(rows.filter(row => row.isStopped && this.isMonitored(row.info.id)), signal);
    signal?.throwIfAborted();
    for (const { info, details, isStopped, availability = { available: false } } of rows) {
      if (!this.isMonitored(info.id)) {
        unmonitoredInstances.push(displayInstance(info));
        continue;
      }
      const status = info.instanceStatus;
      targets.push({
        ...info,
        available: isStopped && availability.available,
        availabilityLabel: status === 'running' ? '运行中' : !isStopped ? status : (availability.reason || (availability.available ? `原机器空闲 ${availability.idle} 卡` : '原机器暂无空闲卡')),
        machineId: details.machineId,
        regionSigns: details.regionSigns
      });
    }
    return { targets, unmonitoredInstances };
  }

  async listAvailability(signal) {
    return (await this.listDashboard(signal)).targets;
  }

  async startInstance(targetId, beforeStart) {
    if (!this.isMonitored(targetId)) throw new Error('实例不在 AutoDL 允许列表中');
    const latest = (await this.listAvailability()).find((target) => target.id === targetId);
    // Selection can change while refreshing the account and its machine inventory.
    if (!this.isMonitored(targetId)) throw new Error('实例不在 AutoDL 允许列表中');
    if (!latest) throw new Error('AutoDL 实例不存在或网页授权已失效');
    if (latest.instanceStatus !== 'stopped' && latest.instanceStatus !== 'shutdown') throw new Error(`实例当前状态为 ${latest.availabilityLabel}，未执行开机`);
    if (!latest.available) throw new Error('原机器当前没有足够空闲 GPU，未执行开机');
    // No async gap between validating the final quote and sending power_on.
    beforeStart?.(latest);
    // The main account defaults to GPU mode when payload is omitted.
    const response = await this.request(this.powerOnPath, { instance_uuid: targetId, ...(this.accountType === 'sub' ? { payload: 'gpu' } : {}) });
    return { instanceId: targetId, status: 'starting', requestId: response.request_id || '' };
  }
}

export function createStandardProvider(config, {
  accountType = 'sub', authorization, cookie, appVersion, instanceUuids = [], monitorAll, excludedInstanceUuids, id
}) {
  const automatic = Boolean(id) && monitorAll === true;
  return new AutoDLStandardProvider({
    accountType,
    authorization,
    cookie,
    appVersion,
    baseUrl: config.autoDlStandardBaseUrl,
    ...(accountType === 'sub' ? {
      instanceListPath: config.autoDlStandardInstanceListPath,
      machineListPath: config.autoDlStandardMachineListPath,
      powerOnPath: config.autoDlStandardPowerOnPath
    } : {}),
    referer: config.autoDlStandardReferer,
    instanceUuids,
    monitorAll: automatic,
    excludedInstanceUuids,
    marketOnly: Boolean(id) && !automatic && instanceUuids.length === 0,
    overrides: config.autoDlStandardOverrides
  });
}

export function createProvider(config) {
  if (config.provider === 'managed') return new ManagedProvider();
  if (config.provider === 'autodl-standard') return createStandardProvider(config, {
    accountType: config.autoDlStandardAccountType,
    authorization: config.autoDlWebAuthorization,
    cookie: config.autoDlWebCookie,
    appVersion: config.autoDlWebAppVersion,
    instanceUuids: config.autoDlStandardInstanceUuids
  });
  if (config.provider === 'autodl-pro') return new AutoDLProProvider({
    token: config.autoDlToken,
    baseUrl: config.autoDlApiBaseUrl,
    instanceUuids: config.autoDlInstanceUuids,
    overrides: config.autoDlOverrides,
    startCommand: config.autoDlStartCommand
  });
  if (config.provider === 'http') return new HttpProvider({ baseUrl: config.providerBaseUrl, token: config.providerToken });
  return new MockProvider(config.targets);
}
