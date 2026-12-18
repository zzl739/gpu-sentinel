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

test('legacy bindings follow all instances except explicit switches, including after restart', () => {
  const { directory, filePath, store } = fixture();
  try {
    const old = store.saveAccount({ name: 'existing', authorization: 'fixture', instanceUuids: ['one'] });
    const only = store.saveAccount({ name: 'market', authorization: 'fixture', instanceUuids: [] });
    const data = store.read();
    for (const item of data.accounts) {
      delete item.monitorAll;
      delete item.excludedInstanceUuids;
    }
    store.write(data);
    assert.equal(store.getActive().monitorAll, false);
    assert.equal(store.activate(old.id).monitorAll, true);
    const rows = ['one', 'two'];
    assert.throws(() => store.saveInstanceSelection(only.id, 'one', false, rows), { statusCode: 409 });
    assert.throws(() => store.saveInstanceSelection(old.id, 'other', true, rows), { statusCode: 404 });
    store.saveInstanceSelection(old.id, 'one', false, rows);
    store.saveInstanceSelection(old.id, 'two', false, ['two']);
    const reopened = new AccountStore({ filePath, protect: store.protect, unprotect: store.unprotect });
    assert.equal(reopened.getActive().monitorAll, true);
    assert.deepEqual(reopened.getActive().excludedInstanceUuids, rows);
    assert.deepEqual(reopened.saveInstanceSelection(old.id, 'one', true, rows).excludedInstanceUuids, ['two']);
    reopened.activate(only.id);
    assert.deepEqual(reopened.saveInstanceSelection(only.id, 'two', true, rows).excludedInstanceUuids, ['one']);
    assert.deepEqual(reopened.read().accounts.map(a => a.credentials), data.accounts.map(a => a.credentials));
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

test('market preferences stay private to each account across switches, restarts and login updates', () => {
  const { directory, filePath, store } = fixture();
  try {
    const sub = store.saveAccount({ name: 'sub', authorization: 'sub-auth', cookie: 'sub-cookie', instanceUuids: ['s'] });
    assert.equal(store.getActive().marketSettings, undefined);
    const subSettings = { enabled: true, all: false, models: ['RTX 5090', 'RTX 3080'] };
    store.saveMarketSettings(sub.id, subSettings);
    const main = store.saveAccount({ accountType: 'main', name: 'personal', authorization: 'main-auth', cookie: '', instanceUuids: ['m'] });
    assert.equal(store.getActive().marketSettings, undefined);
    const mainSettings = { enabled: true, all: true, models: [] };
    const records = [['machine-a', 5000]];
    store.saveNotificationThrottle(records);
    const encrypted = store.read().accounts.map(account => account.credentials);
    store.saveMarketSettings(main.id, { ...mainSettings, extra: 'ignored' });
    assert.deepEqual(store.read().accounts.map(account => account.credentials), encrypted);
    assert.deepEqual(store.notificationThrottle(), records);
    const reopened = new AccountStore({ filePath, protect: store.protect, unprotect: store.unprotect });
    assert.deepEqual(reopened.getActive().marketSettings, mainSettings);
    assert.deepEqual(reopened.getAccount(sub.id).marketSettings, subSettings);
    assert.equal(reopened.list().some(account => 'marketSettings' in account), false);
    assert.deepEqual(reopened.activate(sub.id).marketSettings, subSettings);
    reopened.saveAccount({ id: sub.id, name: 'sub', authorization: 'new-auth', cookie: 'new-cookie', instanceUuids: ['s2'] });
    assert.deepEqual(reopened.getActive().marketSettings, subSettings);
    assert.equal(reopened.getActive().authorization, 'new-auth');
    assert.deepEqual(reopened.activate(main.id).marketSettings, mainSettings);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('market settings reject stale, missing and removed accounts without changing the store', () => {
  const { directory, store } = fixture();
  try {
    const settings = { enabled: false, all: false, models: [] };
    assert.throws(() => store.saveMarketSettings('missing', settings), { statusCode: 409 });
    const first = store.saveAccount({ name: 'first', authorization: 'a1', cookie: 'c1', instanceUuids: ['i1'] });
    const second = store.saveAccount({ name: 'second', authorization: 'a2', cookie: 'c2', instanceUuids: ['i2'] });
    const original = store.read();
    assert.throws(() => store.saveMarketSettings(first.id, settings), { statusCode: 409 });
    assert.deepEqual(store.read(), original);
    store.remove(second.id);
    assert.throws(() => store.saveMarketSettings(second.id, settings), { statusCode: 409 });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('notification throttle persists independently of account selection', () => {
  const { directory, filePath, store } = fixture();
  try {
    const profile = store.saveAccount({ name: 'fixture', authorization: 'fake', cookie: '', instanceUuids: ['one'] });
    assert.deepEqual(store.notificationThrottle(), []);
    const records = [['machine-a', 0], ['machine-b', 10_000]];
    store.saveNotificationThrottle(records);
    const reopened = new AccountStore({ filePath, protect: store.protect, unprotect: store.unprotect });
    assert.deepEqual(reopened.notificationThrottle(), records);
    assert.equal(reopened.getActive().id, profile.id);
    reopened.remove(profile.id);
    assert.deepEqual(reopened.notificationThrottle(), records);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('main account survives restarts without changing legacy sub-account records', () => {
  const { directory, filePath, store } = fixture();
  try {
    const sub = store.saveAccount({ name: 'legacy', authorization: 'sub-auth', cookie: 'sub-cookie', instanceUuids: ['sub-1'] });
    const legacy = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    delete legacy.accounts[0].accountType;
    fs.writeFileSync(filePath, JSON.stringify(legacy));
    assert.equal(store.getActive().accountType, 'sub');
    const main = store.saveAccount({ accountType: 'main', name: 'personal', authorization: 'main-auth', cookie: '', appVersion: 'v-test', instanceUuids: ['main-1'] });
    const restarted = new AccountStore({ filePath, protect: store.protect, unprotect: store.unprotect });
    assert.deepEqual(restarted.list().map(({ accountType, active }) => [accountType, active]), [['sub', false], ['main', true]]);
    assert.equal(restarted.getActive().appVersion, 'v-test');
    assert.equal(restarted.list()[1].appVersion, undefined);
    assert.equal(restarted.list()[1].authorization, undefined);
    assert.equal(restarted.activate(sub.id).cookie, 'sub-cookie');
    assert.throws(() => restarted.saveAccount({ id: main.id, name: 'wrong', authorization: 'sub-auth', cookie: 'sub-cookie', instanceUuids: ['sub-1'] }), /不能更改账号类型/);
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
