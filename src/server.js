import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { AutoDLStandardProvider, createProvider } from './providers.js';
import { Notifier } from './notifier.js';
import { Monitor } from './monitor.js';
import { AccountStore } from './account-store.js';
import { AdminAuth } from './admin-auth.js';

const config = loadConfig();
const monitor = new Monitor({ ...config, provider: createProvider(config), notifier: new Notifier(config) });
const publicDir = path.join(config.root, 'public');
const accountStore = new AccountStore({
  ...(config.accountStorePath ? { filePath: config.accountStorePath } : {}),
  ...(config.accountKeyPath ? { keyPath: config.accountKeyPath } : {}),
  vaultKey: config.accountVaultKey
});
const adminAuth = new AdminAuth({
  password: config.adminPassword,
  sessionSecret: config.adminSessionSecret,
  ttlMs: config.adminSessionTtlMs
});
const pendingAutoDlSessions = new Map();
const AUTODL_SESSION_TTL_MS = 10 * 60 * 1000;

function send(res, status, body, type = 'application/json; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extraHeaders });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

async function readJson(req) {
  let value = '';
  for await (const chunk of req) {
    value += chunk;
    if (value.length > 32_768) throw Object.assign(new Error('请求过大'), { statusCode: 413 });
  }
  return value ? JSON.parse(value) : {};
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
    send(res, 426, { error: '线上子账户管理必须通过 HTTPS 访问' });
    return false;
  }
  if (!adminSessionAuthorized(req) && (!config.appKey || !authorized(req))) {
    send(res, 401, { error: '管理员登录已失效，请重新登录' });
    return false;
  }
  return true;
}

function createStandardProvider({ authorization, cookie, instanceUuids }) {
  return new AutoDLStandardProvider({
    authorization,
    cookie,
    baseUrl: config.autoDlStandardBaseUrl,
    instanceListPath: config.autoDlStandardInstanceListPath,
    machineListPath: config.autoDlStandardMachineListPath,
    powerOnPath: config.autoDlStandardPowerOnPath,
    referer: config.autoDlStandardReferer,
    instanceUuids,
    overrides: config.autoDlStandardOverrides
  });
}

async function activateStoredAccount(account, { check = true } = {}) {
  const provider = createStandardProvider(account);
  monitor.setProvider(provider, {
    id: account.id,
    name: account.name,
    type: 'AutoDL 子账号',
    selectedCount: account.instanceUuids.length,
    boundAt: account.lastUsedAt || account.updatedAt
  });
  return check ? monitor.check({ notify: false }) : monitor.snapshot();
}

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/api/config/capabilities' && req.method === 'GET') {
      return send(res, 200, {
        localAccountManagement: localConfigurationRequest(req),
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
      return send(res, 200, { authenticated: false }, 'application/json; charset=utf-8', {
        'set-cookie': adminCookie('', 0, requestIsHttps(req))
      });
    }
    if (url.pathname === '/api/autodl/session/inspect' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      const authorization = String(body.authorization || '').trim();
      const cookie = String(body.cookie || '').trim();
      if (!authorization) return send(res, 400, { error: '请填写完整 Authorization' });
      if (!cookie) return send(res, 400, { error: '请填写完整 Cookie 请求头' });
      const provider = createStandardProvider({ authorization, cookie, instanceUuids: ['__session_inspection__'] });
      const instances = await provider.listSelectableInstances();
      const token = crypto.randomBytes(24).toString('base64url');
      pendingAutoDlSessions.set(token, {
        authorization,
        cookie,
        instanceIds: new Set(instances.map((instance) => instance.id)),
        expiresAt: Date.now() + AUTODL_SESSION_TTL_MS
      });
      return send(res, 200, { token, expiresInSeconds: AUTODL_SESSION_TTL_MS / 1000, instances });
    }
    if (url.pathname === '/api/autodl/session/select' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      const body = await readJson(req);
      const pending = pendingAutoDlSessions.get(String(body.token || ''));
      if (!pending || pending.expiresAt <= Date.now()) return send(res, 410, { error: '账号验证已过期，请重新绑定' });
      const selected = Array.isArray(body.instanceUuids) ? [...new Set(body.instanceUuids.map(String))] : [];
      if (!selected.length) return send(res, 400, { error: '请至少选择一个实例' });
      if (selected.some((id) => !pending.instanceIds.has(id))) return send(res, 400, { error: '选择中包含当前账号以外的实例' });
      const name = String(body.name || '').trim();
      if (!name) return send(res, 400, { error: '请填写子账户名称' });
      const saved = accountStore.saveAccount({
        id: String(body.accountId || ''),
        name,
        authorization: pending.authorization,
        cookie: pending.cookie,
        instanceUuids: selected
      });
      pendingAutoDlSessions.delete(String(body.token || ''));
      const account = accountStore.activate(saved.id);
      return send(res, 200, await activateStoredAccount(account));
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
      if (wasActive) monitor.setProvider(createProvider(config), null);
      return send(res, 200, { accounts: accountStore.list(), dashboard: monitor.snapshot() });
    }
    if (url.pathname === '/api/notifications/test' && req.method === 'POST') {
      if (!configurationAuthorized(req, res)) return;
      return send(res, 200, await monitor.testNotification());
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
    console.error(error);
    return send(res, error.statusCode || 500, { error: error.message || '服务器错误' });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`GPU 哨兵运行于 ${config.publicBaseUrl}`);
  try {
    const activeAccount = accountStore.getActive();
    if (activeAccount) activateStoredAccount(activeAccount, { check: false });
  } catch (error) {
    monitor.event('error', `恢复本地子账户失败：${error.message}`);
  }
  monitor.start();
});

function shutdown() { monitor.stop(); server.close(() => process.exit(0)); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
