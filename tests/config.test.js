import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { Notifier } from '../src/notifier.js';

const production = {
  NODE_ENV: 'production',
  GPU_PROVIDER: 'managed',
  HOST: '0.0.0.0',
  PUBLIC_BASE_URL: 'https://monitor.example.org',
  LOCAL_ADMIN_BYPASS: 'false',
  ADMIN_PASSWORD: 'test-admin-password',
  ADMIN_SESSION_SECRET: 's'.repeat(32),
  ACCOUNT_VAULT_KEY: 'v'.repeat(32)
};

test('local demo and local account launcher do not require server credentials', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.provider, 'mock');
  assert.equal(defaults.localAdminBypass, true);
  const local = loadConfig({ GPU_PROVIDER: 'managed', HOST: '127.0.0.1', LOCAL_ADMIN_BYPASS: 'true' });
  assert.equal(local.provider, 'managed');
  assert.equal(local.localAdminBypass, true);
});

test('server template contains no usable credentials and does not enable notifications by default', () => {
  const template = readFileSync(new URL('../.env.server.example', import.meta.url), 'utf8');
  const env = Object.fromEntries(template.split(/\r?\n/).filter(line => /^[A-Z_]+=/.test(line)).map(line => line.split('=')));
  for (const key of ['ADMIN_PASSWORD', 'ADMIN_SESSION_SECRET', 'ACCOUNT_VAULT_KEY', 'SERVERCHAN_SENDKEY', 'BARK_DEVICE_KEY', 'WEBHOOK_URL']) {
    assert.equal(env[key], '');
  }
  assert.throws(() => loadConfig(env), /PUBLIC_BASE_URL/);
  const config = loadConfig({ ...env, ...production });
  assert.deepEqual(new Notifier(config).status(), { bark: false, serverChan: false, webhook: false });
});

test('old template placeholders fail closed without echoing values', () => {
  for (const key of ['ADMIN_PASSWORD', 'ADMIN_SESSION_SECRET', 'ACCOUNT_VAULT_KEY', 'SERVERCHAN_SENDKEY']) {
    const placeholder = 'replace-with-at-least-32-random-characters';
    assert.throws(() => loadConfig({ ...production, [key]: placeholder }),
      error => error.message.includes(key) && !error.message.includes(placeholder));
  }
});

test('production, non-loopback listeners and remote origins each require disabled local bypass', () => {
  for (const settings of [{ NODE_ENV: 'production' }, { HOST: '0.0.0.0' }, { PUBLIC_BASE_URL: production.PUBLIC_BASE_URL }]) {
    assert.throws(() => loadConfig(settings), /LOCAL_ADMIN_BYPASS/);
  }
  assert.equal(loadConfig(production).localAdminBypass, false);
});

test('public deployments require valid HTTPS destinations and reject credentials in public URLs', () => {
  for (const PUBLIC_BASE_URL of ['', 'not-a-url', 'https://gpu.example.com', 'http://monitor.example.org',
    'https://127.0.0.1', 'https://monitor.example.org/app', 'https://user:secret@monitor.example.org']) {
    assert.throws(() => loadConfig({ ...production, PUBLIC_BASE_URL }), /PUBLIC_BASE_URL/);
  }
  assert.throws(() => loadConfig({ ...production, WEBHOOK_URL: 'http://hook.example.org' }), /WEBHOOK_URL/);
});

test('remote credentials must be long enough and independent', () => {
  for (const key of ['ADMIN_PASSWORD', 'ADMIN_SESSION_SECRET', 'ACCOUNT_VAULT_KEY', 'APP_KEY']) {
    assert.throws(() => loadConfig({ ...production, [key]: 'short' }), new RegExp(key));
  }
  assert.throws(() => loadConfig({ ...production, ADMIN_PASSWORD: '', APP_KEY: 'k'.repeat(32) }), /ADMIN_PASSWORD/);
  assert.throws(() => loadConfig({ ...production, ACCOUNT_VAULT_KEY: production.ADMIN_SESSION_SECRET }), /ACCOUNT_VAULT_KEY/);
});
