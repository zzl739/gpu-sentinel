import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore, decryptWithAesKey, encryptWithAesKey } from '../src/account-store.js';

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-account-test-'));
  const filePath = path.join(directory, 'accounts.json');
  const protect = (value) => `encrypted:${Buffer.from(value).toString('base64')}`;
  const unprotect = (value) => Buffer.from(value.slice('encrypted:'.length), 'base64').toString();
  return { directory, filePath, store: new AccountStore({ filePath, protect, unprotect }) };
}

test('saved account credentials are encrypted and omitted from account listings', () => {
  const { directory, filePath, store } = fixture();
  try {
    const saved = store.saveAccount({
      name: 'training-sub-account',
      authorization: 'secret-authorization',
      cookie: 'secret-cookie',
      instanceUuids: ['instance-1']
    });
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes('secret-authorization'), false);
    assert.equal(raw.includes('secret-cookie'), false);
    assert.equal('credentials' in store.list()[0], false);
    assert.equal(store.getAccount(saved.id).authorization, 'secret-authorization');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('account activation persists and deletion removes the selected account', () => {
  const { directory, store } = fixture();
  try {
    const first = store.saveAccount({ name: 'first', authorization: 'a1', cookie: 'c1', instanceUuids: ['i1'] });
    const second = store.saveAccount({ name: 'second', authorization: 'a2', cookie: 'c2', instanceUuids: ['i2'] });
    store.activate(first.id);
    assert.equal(store.getActive().id, first.id);
    store.remove(first.id);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].id, second.id);
    assert.equal(store.getActive(), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('Linux account store creates a persistent AES key and restores multiple accounts', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-linux-store-'));
  const filePath = path.join(directory, 'accounts.json');
  const keyPath = path.join(directory, 'master.key');
  try {
    const firstStore = new AccountStore({ filePath, keyPath, platform: 'linux' });
    firstStore.saveAccount({ name: 'sub-a', authorization: 'auth-a', cookie: 'cookie-a', instanceUuids: ['a-1', 'a-2'] });
    const second = firstStore.saveAccount({ name: 'sub-b', authorization: 'auth-b', cookie: 'cookie-b', instanceUuids: ['b-1'] });
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes('auth-a'), false);
    assert.equal(raw.includes('cookie-b'), false);
    assert.match(JSON.parse(raw).accounts[0].credentials, /^aes-256-gcm:v1:/);
    assert.equal(Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64').length, 32);

    const restartedStore = new AccountStore({ filePath, keyPath, platform: 'linux' });
    assert.equal(restartedStore.list().length, 2);
    assert.equal(restartedStore.getActive().id, second.id);
    assert.equal(restartedStore.getActive().authorization, 'auth-b');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('AES-GCM rejects tampered stored credentials', () => {
  const key = Buffer.alloc(32, 7);
  const encrypted = encryptWithAesKey('secret', key);
  const parts = encrypted.split(':');
  parts[4] = `${parts[4].slice(0, -2)}AA`;
  assert.throws(() => decryptWithAesKey(parts.join(':'), key));
});

test('vault secret persists encrypted accounts without writing the secret to disk', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-vault-store-'));
  const filePath = path.join(directory, 'accounts.json');
  const vaultKey = 'test-vault-secret-that-is-longer-than-thirty-two-characters';
  try {
    const store = new AccountStore({ filePath, vaultKey, platform: 'linux' });
    store.saveAccount({ name: 'vault-account', authorization: 'vault-auth', cookie: 'vault-cookie', instanceUuids: ['v-1'] });
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes(vaultKey), false);
    assert.equal(raw.includes('vault-cookie'), false);
    const restarted = new AccountStore({ filePath, vaultKey, platform: 'linux' });
    assert.equal(restarted.getActive().cookie, 'vault-cookie');
    assert.throws(() => new AccountStore({ filePath, vaultKey: `${vaultKey}-wrong`, platform: 'linux' }).getActive());
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('vault mode can restore accounts encrypted by the previous Linux master key', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-vault-migration-'));
  const filePath = path.join(directory, 'accounts.json');
  const keyPath = path.join(directory, 'master.key');
  try {
    const legacy = new AccountStore({ filePath, keyPath, platform: 'linux' });
    legacy.saveAccount({ name: 'legacy', authorization: 'legacy-auth', cookie: 'legacy-cookie', instanceUuids: ['old-1'] });
    const migrated = new AccountStore({
      filePath,
      keyPath,
      vaultKey: 'new-vault-secret-that-is-longer-than-thirty-two-characters',
      platform: 'linux'
    });
    assert.equal(migrated.getActive().authorization, 'legacy-auth');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
