import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { coalescedRead, monitorStatus } from '../public/dashboard-sync.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('frequent SSE and fallback ticks allow slow snapshots to render and queue just one follow-up', async () => {
  const requests = [], applied = [];
  const queue = coalescedRead({
    read() {
      const request = deferred();
      requests.push(request);
      return request.promise;
    },
    apply: value => applied.push(value),
    failed: assert.fail,
    retry: () => queue.request()
  });
  for (let i = 0; i < 3; i++) {
    for (let n = 0; n < 10; n++) queue.request();
    assert.equal(requests.length, i + 1);
    requests[i].resolve(i);
    await setImmediate();
    assert.equal(applied.at(-1), i);
    assert.equal(requests.length, i + 2);
  }
  requests[3].resolve(3);
  await setImmediate();
  assert.deepEqual(applied, [0, 1, 2, 3]);
  assert.equal(requests.length, 4);
});

test('manual detection supersedes a queued read; logout discards outstanding results', async () => {
  const slow = deferred(), applied = [];
  const queue = coalescedRead({
    read: (signal, force) => force ? 'manual' : slow.promise,
    apply: value => applied.push(value),
    failed: assert.fail, retry: assert.fail
  });
  const old = queue.request();
  queue.request();
  assert.equal(await queue.request(true), true);
  const loggedOut = queue.request();
  queue.cancel();
  slow.resolve('stale');
  assert.equal(await old, false);
  assert.equal(await loggedOut, false);
  assert.deepEqual(applied, ['manual']);
});

test('unbound managed mode is distinct from a configured provider or an empty account', () => {
  const managed = { providerType: 'managed', accountSession: null };
  assert.deepEqual(monitorStatus(managed), { text: '尚未绑定账号', className: 'paused' });
  assert.equal(monitorStatus({ providerType: 'http' }).text, '实例监控中');
  const empty = { accountSession: { monitorAll: true, selectedCount: 0 } };
  assert.equal(monitorStatus(empty).text, '等待新增实例');
  assert.equal(monitorStatus({ ...empty, paused: true }).text, '监控已暂停');
  const market = { settings: { enabled: true }, paused: false };
  assert.equal(monitorStatus({ ...empty, market }).text, '市场监控中');
});

test('the expired-login link on a mobile confirmation leaves the approval-only path', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const href = html.match(/id="loginExpired"[^>]*>[^<]*<a href="([^"]+)"/)?.[1];
  const target = new URL(href, 'https://sentinel.example/approve/one-time-token');
  assert.equal(target.href, 'https://sentinel.example/#/accounts');
});

test('a second tab can switch or delete accounts without stale list responses overwriting drafts', async t => {
  // Exercise the app's real navigation, SSE and timer wiring with DOM stand-ins.
  const elements = new Map();
  function element(selector) {
    if (selector.includes('aria-busy')) return null;
    if (!elements.has(selector)) elements.set(selector, {
      value: '', dataset: {}, classList: { toggle() {} }, contains: () => false,
      addEventListener() {}, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false, replaceChildren() {}
    });
    return elements.get(selector);
  }
  const links = ['monitor', 'accounts'].map(view => {
    const link = element('#navigation a[href="#/' + view + '"]');
    link.hash = '#/' + view;
    return link;
  });
  const panel = element('#accountBinding');
  panel.dataset.view = 'accounts';
  element('#accountManagerContent').hidden = true;
  let events, tick;
  class FakeSource extends EventTarget {
    constructor() { super(); events = this; this.readyState = 1; }
  }
  const globals = {
    document: {
      querySelector: element,
      querySelectorAll: selector => selector === '#navigation a' ? links : selector === 'main > [data-view]' ? [panel] : []
    },
    window: { EventSource: FakeSource, addEventListener() {} },
    EventSource: FakeSource,
    location: { hash: '#/accounts', pathname: '/' }
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  }
  t.mock.method(globalThis, 'setInterval', fn => { tick = fn; });
  const a = { id: 'a', name: 'Alpha', monitorAll: true }, b = { id: 'b', name: 'Beta', monitorAll: true };
  let active = a, accounts = [a, b], delayed;
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === '/api/autodl/accounts' && delayed) return delayed.promise;
    const response = {
      '/api/admin/session': { authenticated: true, localBypass: true },
      '/api/config/capabilities': { localAccountManagement: true },
      '/api/dashboard': { accountSession: active, providerType: active ? 'autodl-standard' : 'managed',
        targets: [], approvals: [], events: [], notificationChannels: {} },
      '/api/autodl/accounts': { accounts: accounts.map(row => ({ ...row, active: row === active })) }
    }[path];
    assert.ok(response, path);
    return { ok: true, json: async () => response };
  });
  await import('../public/app.js');
  await setImmediate();
  const list = element('#savedAccountList');
  assert.match(list.innerHTML, /saved-account active">\s*<div><strong>Alpha/);
  element('#accountId').value = 'a';
  element('#accountAuthorization').value = 'unsaved-fixture';
  const old = delayed = deferred();
  tick();
  delayed = null;
  active = b;
  events.dispatchEvent(new Event('update'));
  await setImmediate();
  old.resolve({ ok: true, json: async () => ({ accounts: [a] }) });
  await setImmediate();
  assert.match(list.innerHTML, /saved-account active">\s*<div><strong>Beta/);
  assert.match(list.innerHTML, /data-account-action="activate" data-account-id="a"/);
  accounts = [b]; // An inactive deletion does not emit SSE.
  tick();
  await setImmediate();
  assert.doesNotMatch(list.innerHTML, /Alpha/);
  assert.equal(element('#accountAuthorization').value, 'unsaved-fixture');
  assert.match(element('#accountFeedback').textContent, /已被删除/);
  accounts = [];
  active = null;
  events.dispatchEvent(new Event('update'));
  await setImmediate();
  assert.match(list.innerHTML, /还没有保存账号/);
  assert.equal(element('#monitorStatus').textContent, '尚未绑定账号');
});
