import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createProvider, createStandardProvider } from './providers.js';
import { Notifier } from './notifier.js';
import { Monitor } from './monitor.js';
import { AccountStore } from './account-store.js';
import { AdminAuth } from './admin-auth.js';
import { DashboardStreams } from './dashboard-stream.js';
import { demoMarket } from './market.js';

// The demo must never restore a saved account or contact a configured provider.
const demo = process.argv.includes('--demo');
const demoPort = process.env.GPU_DEMO_PORT || '8788';
const config = demo ? loadConfig({
  GPU_PROVIDER: 'mock', HOST: '127.0.0.1', PORT: demoPort,
  PUBLIC_BASE_URL: `http://127.0.0.1:${demoPort}`, LOCAL_ADMIN_BYPASS: 'true'
}) : loadConfig();
const publicDir = path.join(config.root, 'public');
const accountStore = demo ? null : new AccountStore({
  ...(config.accountStorePath ? { filePath: config.accountStorePath } : {}),
  ...(config.accountKeyPath ? { keyPath: config.accountKeyPath } : {}),
  vaultKey: config.accountVaultKey
});
const initialProvider = createProvider(config);
if (demo) initialProvider.market = demoMarket;
const monitor = new Monitor({
  ...config,
  demo,
  provider: initialProvider,
  notifier: new Notifier(config),
  notificationThrottle: demo ? undefined : {
    settings: () => accountStore.read().notificationPolicy,
    saveSettings: settings => accountStore.saveNotificationPolicy(settings),
    read: () => accountStore.notificationThrottle(),
    write: (records) => accountStore.saveNotificationThrottle(records)
  }
});
const adminAuth = new AdminAuth({
  password: config.adminPassword,
  sessionSecret: config.adminSessionSecret,
  ttlMs: config.adminSessionTtlMs
});
const dashboardStreams = new DashboardStreams(monitor, adminAuth);
const pendingAutoDlSessions = new Map();
const AUTODL_SESSION_TTL_MS = 10 * 60 * 1000;

function send(res, status, body, type = 'application/json; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    ...extraHeaders
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

async function readJson(req) {
  let value = '';
  for await (const chunk of req) {
    value += chunk;
    if (value.length > 32_768) throw Object.assign(new Error('请求过大'), { statusCode: 413 });
  }
  if (!value) return {};
  try { return JSON.parse(value); }
  catch { throw Object.assign(new Error('请求格式无效，请使用 JSON'), { statusCode: 400 }); }
}

function authorized(req) {
  if (!config.appKey) return true;
  const provided = Buffer.from(String(req.headers['x-app-key'] || ''));
  const expected = Buffer.from(config.appKey);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

function localConfigurationRequest(req) {
  // A reverse proxy connects from loopback/private networking. Never grant the
  // local bypass when it tells us that the original request came from a client.
  if (req.headers['x-forwarded-for'] || req.headers['forwarded']) return false;
  const remote = req.socket.remoteAddress || '';
  const remoteIsLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  let hostname = '';
  try { hostname = new URL(`http://${req.headers.host || ''}`).hostname; } catch { return false; }
  return remoteIsLocal && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]');
}

function cookies(req) {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').map((part) => {
    const index = part.indexOf('=');
    if (index < 0) return ['', ''];
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([name]) => name));
}

function requestIsHttps(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.socket.encrypted) || forwardedProto === 'https';
}

function adminSessionAuthorized(req) {
  return adminAuth.verify(cookies(req).gpu_admin);
}

function localAdminAuthorized(req) {
  return config.localAdminBypass && localConfigurationRequest(req);
}

function clientAddress(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function adminCookie(token, maxAgeSeconds, secure) {
  return `gpu_admin=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function configurationAuthorized(req, res) {
  if (localAdminAuthorized(req)) return true;
  if (!requestIsHttps(req)) {
    send(res, 426, { error: '线上账号管理必须通过 HTTPS 访问' });
    return false;
  }
  if (!adminSessionAuthorized(req) && (!config.appKey || !authorized(req))) {
    send(res, 401, { error: '管理员登录已失效，请重新登录' });
    return false;
  }
  return true;
}

async function activateStoredAccount(account, { check = true } = {}) {
  const provider = createStandardProvider(config, account);
  monitor.setProvider(provider, {
    id: account.id,
    name: account.name,
    type: account.accountType === 'main' ? 'AutoDL 主账号' : 'AutoDL 子账号',
    accountType: account.accountType,
    monitorAll: account.monitorAll,
    selectedCount: account.instanceUuids.length,
    boundAt: account.lastUsedAt || account.updatedAt
  }, account.marketSettings);
  if (check) {
    monitor.checkMarket();
    try { return await monitor.check({ notify: false }); }
    catch (error) {
      if (monitor.provider === provider) monitor.event('error', `已切换账号，但首次检测失败：${error.message}`);
    }
  }
  return monitor.snapshot();
}

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const dashboardEvents = url.pathname === '/api/dashboard/events' && req.method === 'GET';
    if (req.method === 'POST' || req.method === 'DELETE' || dashboardEvents) {
      const expectedOrigin = localConfigurationRequest(req) ? url.origin : new URL(config.publicBaseUrl).origin;
      if ((req.headers.origin && req.headers.origin !== expectedOrigin) ||
          ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
        return send(res, 403, { error: '请从监控台所在站点操作' });
      }
    }
    if (demo && (url.pathname.startsWith('/api/autodl/') || url.pathname.startsWith('/api/notifications/'))) {
      return send(res, 403, { error: '模拟模式不支持绑定账号或发送通知' });
    }
    if (url.pathname === '/api/config/capabilities' && req.method === 'GET') {
      return send(res, 200, {
        localAccountManagement: !demo && localConfigurationRequest(req),
        localAdminBypass: config.localAdminBypass,
        remoteAccountManagement: adminAuth.configured,
        linuxAccountEncryption: process.platform !== 'win32'
      });
    }
    if (url.pathname === '/api/admin/session' && req.method === 'GET') {
      return send(res, 200, {
        authenticated: localAdminAuthorized(req) || adminSessionAuthorized(req),
        localBypass: localAdminAuthorized(req),
        configured: adminAuth.configured
      });
    }
    if (url.pathname === '/api/admin/login' && req.method === 'POST') {
      if (!localConfigurationRequest(req) && !requestIsHttps(req)) {
        return send(res, 426, { error: '管理员登录必须通过 HTTPS 访问' });
      }
      const body = await readJson(req);
      const session = adminAuth.login(body.password, clientAddress(req));
      return send(res, 200, { authenticated: true, expiresAt: new Date(session.expiresAt).toISOString() }, 'application/json; charset=utf-8', {
        'set-cookie': adminCookie(session.token, Math.floor(config.adminSessionTtlMs / 1000), requestIsHttps(req))
      });
    }
    if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
      dashboardStreams.logout(cookies(req).gpu_admin);
      return send(res, 200, { authenticated: false }, 'application/json; charset=utf-8', {
        'set-cookie': adminCookie('', 0, requestIsHttps(req))
      });
    }
    if (url.pathname === '/api/autodl/session/inspect' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      const accountType = body.accountType ?? 'sub';
      if (accountType !== 'main' && accountType !== 'sub') return send(res, 400, { error: '请选择主账号或子账号' });
      const accountId = String(body.accountId || '');
      const savedAccount = accountId ? accountStore.list().find((account) => account.id === accountId) : null;
      if (accountId && !savedAccount) return send(res, 404, { error: '要更新的账号不存在' });
      if (savedAccount && savedAccount.accountType !== accountType) return send(res, 400, { error: '更新登录不能更改账号类型，请新增账号' });
      const authorization = String(body.authorization || '').trim();
      const cookie = String(body.cookie || '').trim();
      const appVersion = String(body.appVersion || '').trim();
      if (!authorization) return send(res, 400, { error: '请填写完整 Authorization' });
      if (accountType === 'sub' && !cookie) return send(res, 400, { error: '请填写完整 Cookie 请求头' });
      if ([authorization, cookie, appVersion].some((value) => /[^\x20-\x7e]/.test(value))) {
        return send(res, 400, { error: '标头值包含换行或不支持的字符，请只粘贴请求标头的值' });
      }
      const session = { accountType, authorization, cookie, appVersion };
      const provider = createStandardProvider(config, { ...session, instanceUuids: ['__session_inspection__'] });
      const instances = await provider.listSelectableInstances();
      const token = crypto.randomBytes(24).toString('base64url');
      for (const [expiredToken, pending] of pendingAutoDlSessions) {
        if (pending.expiresAt <= Date.now()) pendingAutoDlSessions.delete(expiredToken);
      }
      pendingAutoDlSessions.set(token, {
        ...session,
        accountId,
        updatedAt: savedAccount?.updatedAt,
        instanceIds: new Set(instances.map((instance) => instance.id)),
        expiresAt: Date.now() + AUTODL_SESSION_TTL_MS
      });
      const monitorAll = savedAccount?.monitorAll ?? true;
      const excluded = new Set(savedAccount?.excludedInstanceUuids);
      const selectedInstanceUuids = monitorAll
        ? instances.map(item => item.id).filter(id => !excluded.has(id))
        : savedAccount.instanceUuids;
      return send(res, 200, { token, expiresInSeconds: AUTODL_SESSION_TTL_MS / 1000, instances, monitorAll, selectedInstanceUuids });
    }
    if (url.pathname === '/api/autodl/session/select' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      const pending = pendingAutoDlSessions.get(String(body.token || ''));
      if (!pending || pending.expiresAt <= Date.now()) return send(res, 410, { error: '账号验证已过期，请重新绑定' });
      if (body.accountId !== undefined && body.accountId !== pending.accountId) return send(res, 400, { error: '请重新验证要更新的账号' });
      const selected = Array.isArray(body.instanceUuids) ? [...new Set(body.instanceUuids.map(String))] : [];
      if (!selected.length && body.marketOnly !== true && !(body.monitorAll === true && Array.isArray(body.instanceUuids))) {
        return send(res, 400, { error: '请至少选择一个实例，或选择仅监控市场' });
      }
      if (selected.length && body.marketOnly === true) return send(res, 400, { error: '仅监控市场时不能同时勾选实例' });
      if (selected.some((id) => !pending.instanceIds.has(id))) return send(res, 400, { error: '选择中包含当前账号以外的实例' });
      const name = String(body.name || '').trim();
      if (!name) return send(res, 400, { error: '请填写账号名称' });
      const existing = pending.accountId && accountStore.list().find(item => item.id === pending.accountId);
      if (pending.accountId && (!existing || existing.updatedAt !== pending.updatedAt)) {
        return send(res, 409, { error: '账号或实例选择已更改，请重新验证' });
      }
      const excluded = new Set(existing?.excludedInstanceUuids);
      const checked = new Set(selected);
      for (const id of pending.instanceIds) {
        if (checked.has(id)) excluded.delete(id);
        else excluded.add(id);
      }
      const saved = accountStore.saveAccount({
        id: pending.accountId,
        name,
        accountType: pending.accountType,
        authorization: pending.authorization,
        cookie: pending.cookie,
        appVersion: pending.appVersion,
        instanceUuids: selected,
        monitorAll: body.marketOnly !== true,
        excludedInstanceUuids: body.marketOnly === true ? [] : [...excluded]
      });
      pendingAutoDlSessions.delete(String(body.token || ''));
      const account = accountStore.activate(saved.id);
      return send(res, 200, await activateStoredAccount(account));
    }
    if (url.pathname === '/api/autodl/instances/monitor' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      if (typeof body?.accountId !== 'string' || !body.accountId || typeof body.instanceId !== 'string' ||
          !body.instanceId || typeof body.enabled !== 'boolean') {
        return send(res, 400, { error: '请指定账号、实例和监控开关状态' });
      }
      const { accountId, instanceId, enabled } = body;
      return send(res, 200, monitor.setInstanceMonitored(accountId, instanceId, enabled,
        ids => accountStore.saveInstanceSelection(accountId, instanceId, enabled, ids)));
    }
    if (url.pathname === '/api/autodl/accounts' && req.method === 'GET') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, { accounts: accountStore.list() });
    }
    const accountMatch = url.pathname.match(/^\/api\/autodl\/accounts\/([^/]+)$/);
    if (accountMatch && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const account = accountStore.activate(decodeURIComponent(accountMatch[1]));
      return send(res, 200, await activateStoredAccount(account));
    }
    if (accountMatch && req.method === 'DELETE') {
      if (!configurationAuthorized(req, res)) return;
      const id = decodeURIComponent(accountMatch[1]);
      const wasActive = accountStore.list().some((account) => account.id === id && account.active);
      accountStore.remove(id);
      if (wasActive) monitor.setProvider(initialProvider, null, environmentMarketSettings());
      return send(res, 200, { accounts: accountStore.list(), dashboard: monitor.snapshot() });
    }
    if (url.pathname === '/api/market/catalog' && req.method === 'GET') {
      if (!configurationAuthorized(req, res)) return;
      const { provider } = monitor;
      if (!provider.market) return send(res, 409, { error: '请先启用 AutoDL 主账号或子账号' });
      let catalog;
      try { catalog = await provider.market.catalog(); }
      catch { return send(res, 502, { error: '获取 AutoDL 市场型号失败，请稍后重试' }); }
      if (provider !== monitor.provider) return send(res, 409, { error: '账号已切换，请刷新' });
      return send(res, 200, catalog);
    }
    if (url.pathname === '/api/market/pause' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      if (typeof body?.paused !== 'boolean' || (body.accountId !== null && typeof body.accountId !== 'string')) {
        return send(res, 400, { error: '请指定当前账号和是否暂停市场监控' });
      }
      if (body.accountId !== (monitor.accountSession?.id ?? null)) {
        return send(res, 409, { error: '当前账号已切换，请刷新后重试' });
      }
      return send(res, 200, monitor.setMarketPaused(body.paused));
    }
    if (url.pathname === '/api/market/settings' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      const { provider, market } = monitor;
      const accountId = monitor.accountSession?.id ?? null;
      if (!provider.market || body.accountId !== accountId) return send(res, 409, { error: '当前账号不可用或已切换，请刷新后重试' });
      if (typeof body.enabled !== 'boolean') return send(res, 400, { error: '请选择是否开启市场监控' });
      // Turning monitoring off must work even if the upstream catalog is unavailable.
      let settings = { ...market.settings, enabled: false };
      if (body.enabled) {
        const { all, models, region = '' } = body;
        if (typeof all !== 'boolean' || !Array.isArray(models) || (!all && !models.length) || (all && models.length)) {
          return send(res, 400, { error: '请勾选 GPU 型号或选择全部型号' });
        }
        let catalog;
        try { catalog = await provider.market.catalog(); }
        catch { return send(res, 502, { error: '获取 AutoDL 市场型号失败，请稍后重试' }); }
        if (market !== monitor.market) return send(res, 409, { error: '账号或设置已改变，请刷新' });
        if ((region !== '' && !catalog.regions.includes(region)) || models.some(model => !catalog.models.includes(model))) {
          return send(res, 400, { error: '不支持的地区或 GPU 型号，请重新选择' });
        }
        settings = { enabled: true, all, region, models: [...new Set(models)] };
      }
      if (!demo) accountStore.saveMarketSettings(accountId, settings);
      monitor.resetMarket(settings);
      const action = monitor.market.paused ? '算力市场筛选已保存，仍暂停：' : '算力市场监控已启用：';
      monitor.event('system', settings.enabled ? action + (settings.all ? '全部 GPU' : settings.models.join('、')) : '算力市场监控已关闭');
      monitor.checkMarket();
      return send(res, 200, monitor.snapshot());
    }
    if (url.pathname === '/api/notifications/settings' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, monitor.configureNotifications(await readJson(req)));
    }
    if (url.pathname === '/api/notifications/mute' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, monitor.muteMachine(await readJson(req)));
    }
    if (url.pathname === '/api/notifications/test' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, await monitor.testNotification());
    }
    if (dashboardEvents) {
      if (!configurationAuthorized(req, res)) return;
      const token = localAdminAuthorized(req) || (config.appKey && authorized(req)) ? null : cookies(req).gpu_admin;
      if (!dashboardStreams.open(res, token)) {
        return send(res, 429, { error: '实时连接数已达上限，请稍后重试' }, undefined, { 'retry-after': '15' });
      }
      return;
    }
    if (url.pathname === '/api/dashboard' && req.method === 'GET') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, monitor.snapshot());
    }
    if (url.pathname === '/api/monitor/check' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, await monitor.check());
    }
    if (url.pathname === '/api/monitor/pause' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      if (typeof body?.paused !== 'boolean') return send(res, 400, { error: '请选择是否暂停实例监控' });
      return send(res, 200, monitor.setPaused(body.paused));
    }
    const decisionMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
    if (decisionMatch && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      return send(res, 200, await monitor.decide(decisionMatch[1], body.decision));
    }
    if (url.pathname === '/api/health') return send(res, 200, { ok: true, provider: config.provider });
    const requested = url.pathname.startsWith('/approve/') ? 'index.html' : (url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    const filePath = path.resolve(publicDir, requested);
    if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    return send(res, 200, fs.readFileSync(filePath), mime[path.extname(filePath)] || 'application/octet-stream');
  } catch (error) {
    // Avoid logging request bodies, credential-bearing URLs or approval tokens.
    if (!error.statusCode || error.statusCode >= 500) console.error('请求失败', error.statusCode || 500);
    return send(res, error.statusCode || 500, { error: error.message || '服务器错误' });
  }
});

function environmentMarketSettings() {
  return config.provider === 'autodl-standard' ? accountStore.read().environmentMarketSettings : undefined;
}

server.listen(config.port, config.host, () => {
  if (demo) monitor.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`GPU 哨兵运行于 ${monitor.publicBaseUrl}`);
  try {
    const activeAccount = accountStore?.getActive();
    if (activeAccount) activateStoredAccount(activeAccount, { check: false });
    else monitor.resetMarket(environmentMarketSettings());
  } catch (error) {
    monitor.event('error', `恢复本地账号失败：${error.message}`);
  }
  // Maintenance restarts can preserve a quiet session before the very first tick.
  if (!demo && process.env.GPU_SENTINEL_START_PAUSED === 'true') {
    monitor.setPaused(true);
    if (monitor.market.supported && monitor.market.settings.enabled) monitor.setMarketPaused(true);
  }
  monitor.start();
});

function shutdown() { dashboardStreams.stop(); monitor.stop(); server.close(() => process.exit(0)); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
