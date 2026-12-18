import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const AES_PREFIX = 'aes-256-gcm:v1';
const AES_AAD = Buffer.from('gpu-sentinel-account-store-v1');

const PROTECT_SCRIPT = String.raw`
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$plain = [Console]::In.ReadToEnd()
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($encrypted))
`;

const UNPROTECT_SCRIPT = String.raw`
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$encoded = [Console]::In.ReadToEnd()
$encrypted = [Convert]::FromBase64String($encoded)
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
`;

function runDpapi(script, input) {
  if (process.platform !== 'win32') throw new Error('Windows DPAPI 只能在 Windows 上使用');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
  if (result.status !== 0 || !result.stdout) throw new Error('Windows 凭证加密失败');
  return result.stdout;
}

export function protectForCurrentWindowsUser(value) {
  return runDpapi(PROTECT_SCRIPT, value);
}

export function unprotectForCurrentWindowsUser(value) {
  return runDpapi(UNPROTECT_SCRIPT, value);
}

export function encryptWithAesKey(value, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Linux 账户加密密钥必须为 32 字节');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AES_AAD);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${AES_PREFIX}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptWithAesKey(value, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Linux 账户加密密钥必须为 32 字节');
  const parts = String(value).split(':');
  if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== AES_PREFIX) throw new Error('Linux 账号凭证格式无效');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'base64'));
  decipher.setAAD(AES_AAD);
  decipher.setAuthTag(Buffer.from(parts[3], 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64')), decipher.final()]).toString('utf8');
}

function defaultStorePath() {
  if (process.env.ACCOUNT_STORE_PATH) return process.env.ACCOUNT_STORE_PATH;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'GPU-Sentinel', 'accounts.json');
  }
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(dataHome, 'gpu-sentinel', 'accounts.json');
}

function loadOrCreateLinuxKey(keyPath) {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(keyPath)) {
    const generated = crypto.randomBytes(32).toString('base64');
    try { fs.writeFileSync(keyPath, generated, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const key = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error('Linux 账号加密密钥文件无效');
  try { fs.chmodSync(keyPath, 0o600); } catch { /* Best effort on non-POSIX filesystems. */ }
  return key;
}

function keyFromVaultSecret(secret) {
  const value = String(secret || '');
  if (value.length < 32) throw new Error('ACCOUNT_VAULT_KEY 至少需要 32 个字符');
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export class AccountStore {
  constructor({ filePath = defaultStorePath(), keyPath = process.env.ACCOUNT_KEY_PATH || path.join(path.dirname(filePath), 'master.key'), vaultKey = process.env.ACCOUNT_VAULT_KEY || '', protect = null, unprotect = null, platform = process.platform, clock = () => new Date() } = {}) {
    this.filePath = filePath;
    this.keyPath = keyPath;
    this.clock = clock;
    if (protect && unprotect) {
      this.protect = protect;
      this.unprotect = unprotect;
    } else if (vaultKey) {
      const key = keyFromVaultSecret(vaultKey);
      const legacyKey = fs.existsSync(this.keyPath) ? loadOrCreateLinuxKey(this.keyPath) : null;
      this.protect = (value) => encryptWithAesKey(value, key);
      this.unprotect = (value) => {
        try { return decryptWithAesKey(value, key); } catch (error) {
          if (legacyKey) return decryptWithAesKey(value, legacyKey);
          throw error;
        }
      };
    } else if (platform === 'win32') {
      this.protect = protectForCurrentWindowsUser;
      this.unprotect = unprotectForCurrentWindowsUser;
    } else {
      const key = loadOrCreateLinuxKey(this.keyPath);
      this.protect = (value) => encryptWithAesKey(value, key);
      this.unprotect = (value) => decryptWithAesKey(value, key);
    }
  }

  read() {
    if (!fs.existsSync(this.filePath)) return { version: 1, activeAccountId: null, accounts: [] };
    const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.accounts)) throw new Error('本地账号库格式无效');
    for (const account of data.accounts) {
      account.accountType ??= 'sub';
      // Old bindings had only a list of IDs. An empty list meant market only.
      account.monitorAll ??= account.instanceUuids.length > 0;
      account.excludedInstanceUuids ??= [];
    }
    return data;
  }

  write(data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* Best effort on Windows. */ }
  }

  list() {
    const data = this.read();
    return data.accounts.map(({ credentials, marketSettings, ...account }) => ({ ...account, active: account.id === data.activeAccountId }));
  }

  saveAccount({ id = '', name, accountType = 'sub', authorization, cookie, appVersion = '', instanceUuids,
    monitorAll = instanceUuids.length > 0, excludedInstanceUuids = [] }) {
    const data = this.read();
    const now = this.clock().toISOString();
    const existing = id ? data.accounts.find((account) => account.id === id) : null;
    if (id && !existing) throw Object.assign(new Error('要更新的账号不存在'), { statusCode: 404 });
    if (existing && existing.accountType !== accountType) throw Object.assign(new Error('更新登录不能更改账号类型，请新增账号'), { statusCode: 400 });
    const account = existing || { id: crypto.randomUUID(), createdAt: now };
    account.name = name;
    account.accountType = accountType;
    account.credentials = this.protect(JSON.stringify({ authorization, cookie, appVersion }));
    account.instanceUuids = [...new Set(instanceUuids)];
    account.monitorAll = monitorAll;
    account.excludedInstanceUuids = [...new Set(excludedInstanceUuids)];
    account.updatedAt = now;
    if (!existing) data.accounts.push(account);
    data.activeAccountId = account.id;
    this.write(data);
    return { ...account, credentials: undefined, active: true };
  }

  getAccount(id) {
    const data = this.read();
    const account = data.accounts.find((item) => item.id === id);
    if (!account) throw Object.assign(new Error('账号不存在'), { statusCode: 404 });
    const credentials = JSON.parse(this.unprotect(account.credentials));
    return { ...account, ...credentials, active: account.id === data.activeAccountId };
  }

  activate(id) {
    const data = this.read();
    const account = data.accounts.find((item) => item.id === id);
    if (!account) throw Object.assign(new Error('账号不存在'), { statusCode: 404 });
    account.lastUsedAt = this.clock().toISOString();
    data.activeAccountId = id;
    this.write(data);
    return this.getAccount(id);
  }

  remove(id) {
    const data = this.read();
    const before = data.accounts.length;
    data.accounts = data.accounts.filter((account) => account.id !== id);
    if (data.accounts.length === before) throw Object.assign(new Error('账号不存在'), { statusCode: 404 });
    if (data.activeAccountId === id) data.activeAccountId = null;
    this.write(data);
  }

  getActive() {
    const data = this.read();
    return data.activeAccountId ? this.getAccount(data.activeAccountId) : null;
  }

  saveInstanceSelection(accountId, instanceId, enabled, visibleIds) {
    const data = this.read();
    const account = data.accounts.find(item => item.id === accountId);
    if (!account || data.activeAccountId !== accountId) {
      throw Object.assign(new Error('当前监控账号已变更，请刷新后重试'), { statusCode: 409 });
    }
    if (!visibleIds.includes(instanceId)) throw Object.assign(new Error('实例不存在或已移除'), { statusCode: 404 });
    // Opting in from market-only must not also enable every other existing row.
    const excluded = new Set(account.monitorAll ? account.excludedInstanceUuids : visibleIds);
    if (enabled) excluded.delete(instanceId);
    else excluded.add(instanceId);
    const selection = {
      monitorAll: true,
      excludedInstanceUuids: [...excluded],
      instanceUuids: visibleIds.filter(id => !excluded.has(id))
    };
    Object.assign(account, selection, { updatedAt: this.clock().toISOString() });
    this.write(data);
    return selection;
  }

  saveMarketSettings(accountId, settings) {
    const data = this.read();
    const account = data.accounts.find(item => item.id === accountId);
    if ((!account && accountId !== null) || data.activeAccountId !== accountId) {
      throw Object.assign(new Error('当前监控账号已变更，请刷新后重试'), { statusCode: 409 });
    }
    const { enabled, all, models, region } = settings;
    const saved = { enabled, all, models: [...models], ...(region ? { region } : {}) };
    if (account) account.marketSettings = saved;
    else data.environmentMarketSettings = saved;
    this.write(data);
    return saved;
  }

  notificationThrottle() {
    const records = this.read().machineNotificationAttempts;
    return Array.isArray(records) ? records : [];
  }

  saveNotificationPolicy(settings) {
    const data = this.read();
    data.notificationPolicy = settings;
    this.write(data);
  }

  saveNotificationThrottle(records) {
    const data = this.read();
    data.machineNotificationAttempts = records;
    delete data.lastAvailabilityNotificationAttemptAt;
    this.write(data);
  }
}
