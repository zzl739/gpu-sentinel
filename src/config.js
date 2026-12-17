import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localBarkProxy } from './bark-transport.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function intervalMs(value, minimumSeconds) {
  const seconds = Number(value);
  return (Number.isFinite(seconds) ? Math.max(minimumSeconds, seconds) : minimumSeconds) * 1000;
}

function isLoopback(host) {
  return ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host.toLowerCase());
}

function validateDeployment(config, env) {
  // Never include the invalid value in errors: these messages appear in container logs.
  for (const name of ['ADMIN_PASSWORD', 'APP_KEY', 'ADMIN_SESSION_SECRET', 'ACCOUNT_VAULT_KEY',
    'SERVERCHAN_SENDKEY', 'BARK_DEVICE_KEY', 'WEBHOOK_URL', 'AUTODL_TOKEN', 'AUTODL_WEB_AUTHORIZATION', 'GPU_PROVIDER_TOKEN']) {
    if (/^replace-with-/i.test(env[name]?.trim())) throw new Error(`${name} 不能使用示例值`);
  }
  const url = URL.canParse(config.publicBaseUrl) && new URL(config.publicBaseUrl);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || url.hostname === 'gpu.example.com') {
    throw new Error('PUBLIC_BASE_URL 请填写自己的站点地址，不含凭据、路径或参数');
  }
  const remote = env.NODE_ENV === 'production' || !isLoopback(config.host) || !isLoopback(url.hostname);
  if (!remote) return;
  if (config.localAdminBypass) throw new Error('线上部署必须设置 LOCAL_ADMIN_BYPASS=false');
  if (url.protocol !== 'https:' || isLoopback(url.hostname)) throw new Error('PUBLIC_BASE_URL 必须是非本机的 HTTPS 地址');
  const secrets = new Set();
  const requirements = { ADMIN_PASSWORD: 12, ADMIN_SESSION_SECRET: 32, ACCOUNT_VAULT_KEY: 32 };
  if (config.appKey) requirements.APP_KEY = 32;
  for (const [name, minimum] of Object.entries(requirements)) {
    const value = env[name]?.trim() || '';
    if (value.length < minimum) throw new Error(`${name} 至少需要 ${minimum} 个字符`);
    if (secrets.has(value)) throw new Error(`${name} 必须独立设置，不得复用密码或其他密钥`);
    secrets.add(value);
  }
  if (config.webhookUrl && (!URL.canParse(config.webhookUrl) || new URL(config.webhookUrl).protocol !== 'https:')) {
    throw new Error('WEBHOOK_URL 必须是 HTTPS 地址');
  }
}

export function loadConfig(env = process.env) {
  const defaults = JSON.parse(fs.readFileSync(path.join(root, 'config', 'default.json'), 'utf8'));
  let autoDlOverrides = {};
  let autoDlStandardOverrides = {};
  try {
    autoDlOverrides = JSON.parse(env.AUTODL_INSTANCE_OVERRIDES || '{}');
  } catch {
    throw new Error('AUTODL_INSTANCE_OVERRIDES 必须是合法 JSON');
  }
  try {
    autoDlStandardOverrides = JSON.parse(env.AUTODL_STANDARD_OVERRIDES || '{}');
  } catch {
    throw new Error('AUTODL_STANDARD_OVERRIDES 必须是合法 JSON');
  }
  const notificationChannels = (env.NOTIFICATION_CHANNELS || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (notificationChannels.some((item) => !['bark', 'serverchan', 'webhook'].includes(item))) {
    throw new Error('NOTIFICATION_CHANNELS 只能包含 bark、serverchan 或 webhook');
  }
  const config = {
    root,
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    publicBaseUrl: env.PUBLIC_BASE_URL || 'http://127.0.0.1:8787',
    pollIntervalMs: intervalMs(env.POLL_INTERVAL_SECONDS, 10),
    minNotificationIntervalMs: intervalMs(env.NOTIFICATION_MIN_INTERVAL_SECONDS, 300),
    appKey: env.APP_KEY || '',
    accountStorePath: env.ACCOUNT_STORE_PATH || '',
    accountKeyPath: env.ACCOUNT_KEY_PATH || '',
    accountVaultKey: env.ACCOUNT_VAULT_KEY || '',
    adminPassword: env.ADMIN_PASSWORD || env.APP_KEY || '',
    adminSessionSecret: env.ADMIN_SESSION_SECRET || '',
    adminSessionTtlMs: Math.max(10, Number(env.ADMIN_SESSION_HOURS || 12)) * 60 * 60 * 1000,
    localAdminBypass: env.LOCAL_ADMIN_BYPASS !== 'false',
    webhookUrl: (env.WEBHOOK_URL || '').trim(),
    serverChanSendKey: (env.SERVERCHAN_SENDKEY || '').trim(),
    barkDeviceKey: (env.BARK_DEVICE_KEY || '').trim(),
    barkBaseUrl: (env.BARK_BASE_URL || 'https://api.day.app').trim(),
    barkFallbackProxy: localBarkProxy(env.BARK_FALLBACK_PROXY?.trim()),
    notificationChannels,
    provider: env.GPU_PROVIDER || 'mock',
    providerBaseUrl: env.GPU_PROVIDER_BASE_URL || '',
    providerToken: env.GPU_PROVIDER_TOKEN || '',
    autoDlToken: env.AUTODL_TOKEN || '',
    autoDlApiBaseUrl: env.AUTODL_API_BASE_URL || 'https://api.autodl.com',
    autoDlInstanceUuids: (env.AUTODL_INSTANCE_UUIDS || '').split(',').map((item) => item.trim()).filter(Boolean),
    autoDlOverrides,
    autoDlStartCommand: env.AUTODL_START_COMMAND || '',
    autoDlStandardAccountType: env.AUTODL_STANDARD_ACCOUNT_TYPE || 'sub',
    autoDlWebAuthorization: env.AUTODL_WEB_AUTHORIZATION || '',
    autoDlWebCookie: env.AUTODL_WEB_COOKIE || '',
    autoDlWebAppVersion: env.AUTODL_WEB_APP_VERSION || '',
    autoDlStandardBaseUrl: env.AUTODL_STANDARD_BASE_URL || 'https://www.autodl.com',
    autoDlStandardInstanceListPath: env.AUTODL_STANDARD_INSTANCE_LIST_PATH || '/api/v1/sub_user/instance',
    autoDlStandardMachineListPath: env.AUTODL_STANDARD_MACHINE_LIST_PATH || '/api/v1/sub_user/user/machine/list',
    autoDlStandardPowerOnPath: env.AUTODL_STANDARD_POWER_ON_PATH || '/api/v1/sub_user/instance/power_on',
    autoDlStandardReferer: env.AUTODL_STANDARD_REFERER || 'https://www.autodl.com/console/instance/list',
    autoDlStandardInstanceUuids: (env.AUTODL_STANDARD_INSTANCE_UUIDS || '').split(',').map((item) => item.trim()).filter(Boolean),
    autoDlStandardOverrides,
    targets: defaults.targets
  };
  validateDeployment(config, env);
  return config;
}
