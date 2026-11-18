import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig() {
  const defaults = JSON.parse(fs.readFileSync(path.join(root, 'config', 'default.json'), 'utf8'));
  let autoDlOverrides = {};
  let autoDlStandardOverrides = {};
  try {
    autoDlOverrides = JSON.parse(process.env.AUTODL_INSTANCE_OVERRIDES || '{}');
  } catch {
    throw new Error('AUTODL_INSTANCE_OVERRIDES 必须是合法 JSON');
  }
  try {
    autoDlStandardOverrides = JSON.parse(process.env.AUTODL_STANDARD_OVERRIDES || '{}');
  } catch {
    throw new Error('AUTODL_STANDARD_OVERRIDES 必须是合法 JSON');
  }
  return {
    root,
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 8787),
    publicBaseUrl: process.env.PUBLIC_BASE_URL || 'http://127.0.0.1:8787',
    pollIntervalMs: Math.max(10, Number(process.env.POLL_INTERVAL_SECONDS || 30)) * 1000,
    appKey: process.env.APP_KEY || '',
    accountStorePath: process.env.ACCOUNT_STORE_PATH || '',
    accountKeyPath: process.env.ACCOUNT_KEY_PATH || '',
    accountVaultKey: process.env.ACCOUNT_VAULT_KEY || '',
    adminPassword: process.env.ADMIN_PASSWORD || process.env.APP_KEY || '',
    adminSessionSecret: process.env.ADMIN_SESSION_SECRET || '',
    adminSessionTtlMs: Math.max(10, Number(process.env.ADMIN_SESSION_HOURS || 12)) * 60 * 60 * 1000,
    localAdminBypass: process.env.LOCAL_ADMIN_BYPASS !== 'false',
    webhookUrl: process.env.WEBHOOK_URL || '',
    serverChanSendKey: process.env.SERVERCHAN_SENDKEY || '',
    provider: process.env.GPU_PROVIDER || 'mock',
    providerBaseUrl: process.env.GPU_PROVIDER_BASE_URL || '',
    providerToken: process.env.GPU_PROVIDER_TOKEN || '',
    autoDlToken: process.env.AUTODL_TOKEN || '',
    autoDlApiBaseUrl: process.env.AUTODL_API_BASE_URL || 'https://api.autodl.com',
    autoDlInstanceUuids: (process.env.AUTODL_INSTANCE_UUIDS || '').split(',').map((item) => item.trim()).filter(Boolean),
    autoDlOverrides,
    autoDlStartCommand: process.env.AUTODL_START_COMMAND || '',
    autoDlWebAuthorization: process.env.AUTODL_WEB_AUTHORIZATION || '',
    autoDlWebCookie: process.env.AUTODL_WEB_COOKIE || '',
    autoDlStandardBaseUrl: process.env.AUTODL_STANDARD_BASE_URL || 'https://www.autodl.com',
    autoDlStandardInstanceListPath: process.env.AUTODL_STANDARD_INSTANCE_LIST_PATH || '/api/v1/sub_user/instance',
    autoDlStandardMachineListPath: process.env.AUTODL_STANDARD_MACHINE_LIST_PATH || '/api/v1/sub_user/user/machine/list',
    autoDlStandardPowerOnPath: process.env.AUTODL_STANDARD_POWER_ON_PATH || '/api/v1/sub_user/instance/power_on',
    autoDlStandardReferer: process.env.AUTODL_STANDARD_REFERER || 'https://www.autodl.com/console/instance/list',
    autoDlStandardInstanceUuids: (process.env.AUTODL_STANDARD_INSTANCE_UUIDS || '').split(',').map((item) => item.trim()).filter(Boolean),
    autoDlStandardOverrides,
    targets: defaults.targets
  };
}
