import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { DashboardStreams } from '../src/dashboard-stream.js';

const instanceMonitor = '/api/autodl/instances/monitor';
const inspect = '/api/autodl/session/inspect';
const select = '/api/autodl/session/select';
const notificationSettings = '/api/notifications/settings';
const notificationMute = '/api/notifications/mute';
const dashboardEvents = '/api/dashboard/events';
const updateFrame = 'event: update\ndata:\n\n';

// HTTP chunks need not line up with event boundaries.
async function openEventStream(base, headers) {
  const response = await fetch(base + dashboardEvents, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body.getReader();
  let buffer = '';
  async function next() {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) {
        assert.equal(buffer, '');
        return null;
      }
      buffer += Buffer.from(value).toString('utf8');
    }
    const end = buffer.indexOf('\n\n') + 2;
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end);
    return frame;
  }
  assert.equal(await next(), updateFrame);
  return { next, close: () => reader.cancel() };
}

function mockStream(blocked = false) {
  const res = new EventEmitter();
  res.frames = [];
  res.writeHead = () => {};
  res.write = frame => { res.frames.push(frame); return !blocked; };
  res.end = () => { res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

test('dashboard stream coalesces changes, checks expiry even when idle and removes disconnected clients', async t => {
  const listeners = new Set();
  const monitor = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  let valid = true;
  const auth = { verify: token => valid && token === 'fixture-session' };
  const streams = new DashboardStreams(monitor, auth, { heartbeatMs: 10, updateMs: 5 });
  t.after(() => streams.stop());
  const blocked = mockStream(true);
  streams.open(blocked, null);
  assert.equal(blocked.destroyed, true);
  assert.equal(listeners.size, 0);

  const session = mockStream(), local = mockStream();
  streams.open(session, 'fixture-session');
  streams.open(local, null);
  assert.equal(listeners.size, 1);
  for (let i = 0; i < 100; i++) {
    for (const notify of listeners) notify({ token: 'private-approval' });
  }
  local.emit('close');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(local.frames, [updateFrame]);
  assert.deepEqual(session.frames.filter(frame => !frame.startsWith(':')), [updateFrame, updateFrame]);
  assert.ok(session.frames.includes(': keep-alive\n\n'));
  assert.doesNotMatch(session.frames.join(''), /private-approval|fixture-session/);
  valid = false;
  const count = session.frames.length;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(session.frames.length, count);
  assert.equal(session.writableEnded, true);
  assert.equal(listeners.size, 0);
});

test('dashboard stream limits per-session and total clients and releases slots on disconnect', t => {
  const streams = new DashboardStreams({ subscribe: () => () => {} }, { verify: () => true });
  t.after(() => streams.stop());
  const first = mockStream();
  assert.equal(streams.open(first, 'one'), true);
  for (let i = 1; i < 8; i++) assert.equal(streams.open(mockStream(), 'one'), true);
  assert.equal(streams.open(mockStream(), 'one'), false);
  for (let i = 8; i < 64; i++) assert.equal(streams.open(mockStream(), 'other-' + i), true);
  assert.equal(streams.open(mockStream(), 'another'), false);
  first.emit('close');
  assert.equal(streams.open(mockStream(), 'one'), true);
  streams.stop();
  assert.equal(streams.open(mockStream(), 'one'), false);
});

// Never let credentials, proxies or notification channels leak in from the developer's shell.
function testEnvironment() {
  return Object.fromEntries(['SystemRoot', 'PATH', 'TEMP', 'TMP', 'HOME']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
}

test('isolated demo does not load a saved account, send notifications or bind real accounts', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-demo-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storePath = path.join(directory, 'accounts.json');
  fs.writeFileSync(storePath, 'invalid store - demo should ignore this');
  const child = spawn(process.execPath, ['src/server.js', '--demo'], {
    env: {
      ...testEnvironment(), GPU_DEMO_PORT: '0', GPU_PROVIDER: 'managed', NODE_ENV: 'production',
      ACCOUNT_STORE_PATH: storePath, ACCOUNT_VAULT_KEY: 'short',
      BARK_DEVICE_KEY: 'fixture', BARK_BASE_URL: 'http://127.0.0.1'
    },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true
  });
  try {
    const [log] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    const base = log.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    const dashboard = await (await fetch(base + '/api/dashboard')).json();
    assert.equal(dashboard.providerType, 'mock');
    assert.equal(dashboard.accountSession, null);
    assert.deepEqual(dashboard.notificationChannels, { bark: false, serverChan: false, webhook: false });
    const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', body, headers });
    assert.equal((await post('/api/autodl/session/inspect', '{}')).status, 403);
    assert.equal((await post(instanceMonitor, '{}')).status, 403);
    assert.equal((await post('/api/notifications/test', '{}')).status, 403);
    for (const route of [notificationSettings, notificationMute]) {
      assert.equal((await post(route, '{}')).status, 403);
    }
    const catalog = await (await fetch(base + '/api/market/catalog')).json();
    assert.ok(catalog.models.includes('RTX 5090'));
    const settings = JSON.stringify({ accountId: null, enabled: true, all: false, models: ['RTX 5090'] });
    const pauseMarket = '/api/market/pause';
    const pause = JSON.stringify({ accountId: null, paused: true });
    assert.equal((await post(pauseMarket, pause, { origin: 'https://other.example' })).status, 403);
    assert.equal((await post(pauseMarket, pause)).status, 409);
    assert.equal((await post('/api/market/settings', settings, { origin: 'https://other.example' })).status, 403);
    assert.equal((await post('/api/market/settings', settings)).status, 200);
    const after = await (await fetch(base + '/api/dashboard')).json();
    assert.deepEqual(after.market.machines.map(m => m.model), ['RTX 5090']);
    assert.equal(after.market.machines[0].rentalUrl, undefined);
    assert.deepEqual(after.approvals, dashboard.approvals);
    assert.equal((await post(pauseMarket, '{"paused":true}')).status, 400);
    assert.equal((await post(pauseMarket, '{"accountId":null,"paused":"false"}')).status, 400);
    const pausedMarket = await (await post(pauseMarket, pause)).json();
    assert.equal(pausedMarket.market.paused, true);
    assert.equal(pausedMarket.paused, false);
    assert.deepEqual(pausedMarket.market.settings, after.market.settings);
    const stream = await openEventStream(base, { origin: base });
    const bothPaused = await (await post('/api/monitor/pause', '{"paused":true}')).json();
    assert.equal(await stream.next(), updateFrame);
    await stream.close();
    assert.equal(bothPaused.market.paused, true);
    assert.equal(bothPaused.paused, true);
    assert.deepEqual(bothPaused.approvals, dashboard.approvals);
    const resumedMarket = await (await post(pauseMarket, '{"accountId":null,"paused":false}')).json();
    assert.equal(resumedMarket.market.paused, false);
    assert.equal(resumedMarket.paused, true);
    assert.equal(resumedMarket.market.checking, true);
    assert.equal((await post('/api/monitor/pause', '{"paused":false}')).status, 200);
    assert.equal((await post('/api/monitor/pause', '{"paused":"true"}')).status, 400);
    assert.equal((await post('/api/monitor/pause', '{}', { origin: 'https://other.example' })).status, 403);
    const invalid = await post('/api/monitor/pause', 'fixture-private-value');
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(await invalid.text(), /fixture-private-value/);
    const decision = '/api/approvals/' + dashboard.approvals[0].token + '/decision';
    const result = await (await post(decision, '{"decision":"approve"}', { origin: base })).json();
    assert.match(result.result.instanceId, /^demo-/);
    assert.equal((await post(decision, '{"decision":"approve"}')).status, 409);
    assert.equal(fs.readFileSync(storePath, 'utf8'), 'invalid store - demo should ignore this');
  } finally {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  }
});

async function waitForServer(url) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return;
    } catch { /* Wait for the child process to listen. */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('test server did not start');
}

test('remote account management requires HTTPS and accepts an HttpOnly admin session', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-server-auth-'));
  const port = 19000 + (process.pid % 1000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...testEnvironment(),
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_BASE_URL: baseUrl,
      GPU_PROVIDER: 'managed',
      APP_KEY: 'test-admin-key',
      ADMIN_PASSWORD: 'test-strong-admin-password',
      ADMIN_SESSION_SECRET: 'test-session-secret-that-is-at-least-32-characters',
      LOCAL_ADMIN_BYPASS: 'false',
      ACCOUNT_STORE_PATH: path.join(directory, 'accounts.json'),
      ACCOUNT_KEY_PATH: path.join(directory, 'master.key')
    },
    stdio: 'ignore',
    windowsHide: true
  });
  try {
    await waitForServer(baseUrl);
    const remoteHeaders = { 'x-forwarded-for': '203.0.113.10' };
    const insecure = await fetch(`${baseUrl}/api/autodl/accounts`, { headers: remoteHeaders });
    assert.equal(insecure.status, 426);
    const wrongKey = await fetch(`${baseUrl}/api/autodl/accounts`, { headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', 'x-app-key': 'wrong' } });
    assert.equal(wrongKey.status, 401);
    const dashboardWithoutLogin = await fetch(`${baseUrl}/api/dashboard`, { headers: { ...remoteHeaders, 'x-forwarded-proto': 'https' } });
    assert.equal(dashboardWithoutLogin.status, 401);
    const toggle = (headers) => fetch(baseUrl + instanceMonitor, { method: 'POST', headers, body: '{}' });
    assert.equal((await toggle(remoteHeaders)).status, 426);
    assert.equal((await toggle({ ...remoteHeaders, 'x-forwarded-proto': 'https' })).status, 401);
    for (const [path, method] of [['catalog', 'GET'], ['settings', 'POST'], ['pause', 'POST']]) {
      const denied = await fetch(baseUrl + '/api/market/' + path, { method, headers: { ...remoteHeaders, 'x-forwarded-proto': 'https' } });
      assert.equal(denied.status, 401);
    }
    const authorized = await fetch(`${baseUrl}/api/autodl/accounts`, { headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', 'x-app-key': 'test-admin-key' } });
    assert.equal(authorized.status, 200);
    assert.deepEqual((await authorized.json()).accounts, []);

    const insecureLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-strong-admin-password' })
    });
    assert.equal(insecureLogin.status, 426);

    const login = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-strong-admin-password' })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /gpu_admin=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Secure/);

    const sessionAuthorized = await fetch(`${baseUrl}/api/autodl/accounts`, {
      headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', cookie }
    });
    assert.equal(sessionAuthorized.status, 200);
    const dashboardAuthorized = await fetch(`${baseUrl}/api/dashboard`, {
      headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', cookie }
    });
    assert.equal(dashboardAuthorized.status, 200);
    assert.equal((await toggle({ ...remoteHeaders, 'x-forwarded-proto': 'https', cookie, origin: 'https://other.example' })).status, 403);
    assert.equal((await toggle({ ...remoteHeaders, 'x-forwarded-proto': 'https', cookie })).status, 400);
    for (const route of [notificationSettings, notificationMute]) {
      const post = headers => fetch(baseUrl + route, { method: 'POST', headers, body: '{}' });
      const secure = { ...remoteHeaders, 'x-forwarded-proto': 'https' };
      assert.equal((await post(remoteHeaders)).status, 426);
      assert.equal((await post(secure)).status, 401);
      assert.equal((await post({ ...secure, cookie, origin: 'https://other.example' })).status, 403);
    }
    const unsupported = await fetch(baseUrl + '/api/market/pause', {
      method: 'POST', headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', cookie },
      body: JSON.stringify({ accountId: null, paused: true })
    });
    assert.equal(unsupported.status, 409);

    const getEvents = headers => fetch(baseUrl + dashboardEvents, { headers, signal: AbortSignal.timeout(3000) });
    const secure = { ...remoteHeaders, 'x-forwarded-proto': 'https' };
    assert.equal((await getEvents(remoteHeaders)).status, 426);
    assert.equal((await getEvents(secure)).status, 401);
    assert.equal((await getEvents({ ...secure, cookie, origin: 'https://other.example' })).status, 403);
    assert.equal((await getEvents({ ...secure, cookie, 'sec-fetch-site': 'same-site' })).status, 403);
    const stream = await openEventStream(baseUrl, { ...secure, cookie });
    const keyStream = await openEventStream(baseUrl, { ...secure, 'x-app-key': 'test-admin-key' });
    const logout = await fetch(baseUrl + '/api/admin/logout', { method: 'POST', headers: { ...secure, cookie } });
    assert.equal(logout.status, 200);
    assert.equal(await stream.next(), null);
    const paused = await fetch(baseUrl + '/api/monitor/pause', {
      method: 'POST', headers: { ...secure, 'x-app-key': 'test-admin-key' }, body: '{"paused":true}'
    });
    assert.equal(paused.status, 200);
    assert.equal(await keyStream.next(), updateFrame);
    await keyStream.close();
  } finally {
    child.kill();
    if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 1000); });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

async function withAccountServer(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-two-accounts-'));
  const upstreamCalls = [];
  const mainInstances = [
    { uuid: 'personal-1', status: 'shutdown', machine_id: 'main-machine', region_sign: 'west-B' },
    { uuid: 'personal-2', status: 'running' }
  ];
  let marketScans = 0;
  const upstream = createServer((req, res) => {
    if (req.url === '/api/v1/machine/region/gpu_type') marketScans++;
    const market = {
      '/api/v1/machine/gpu_type': [{ gpu_name: 'RTX 5090' }],
      '/api/v1/region/list': [{ region_name: '西北区', region_sign: 'west-B' }],
      '/api/v1/machine/region/gpu_type': [{ 'RTX 5090': { idle_gpu_num: 1, total_gpu_num: 4 } }]
    }[req.url];
    if (market) {
      assert.equal(req.headers.authorization, req.method === 'GET' ? undefined : 'fixture-main');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ code: 'Success', data: market }));
    }
    upstreamCalls.push({ path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, version: req.headers.appversion });
    const list = {
      '/api/v1/instance': mainInstances,
      '/api/v1/sub_user/instance': [{ uuid: 'sub-1', status: 'running' }],
      '/api/v1/user/machine/list': [{ machine_id: 'main-machine', region_sign: 'west-B', gpu_idle_num: 1, gpu_name: 'RTX 5090', region_name: '西北区', gpu_order_num: 1 }]
    }[req.url];
    res.writeHead(list ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(list ? { code: 'Success', data: { list } } : { code: 'UnexpectedEndpoint' }));
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = 21000 + (process.pid % 1000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...testEnvironment(),
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_BASE_URL: baseUrl,
      GPU_PROVIDER: 'managed',
      LOCAL_ADMIN_BYPASS: 'true',
      ACCOUNT_STORE_PATH: path.join(directory, 'accounts.json'),
      ACCOUNT_KEY_PATH: path.join(directory, 'master.key'),
      ACCOUNT_VAULT_KEY: 'fixture-isolated-vault-key-at-least-32-characters',
      AUTODL_STANDARD_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
      AUTODL_STANDARD_INSTANCE_LIST_PATH: '/api/v1/sub_user/instance',
      AUTODL_STANDARD_OVERRIDES: '{}',
      SERVERCHAN_SENDKEY: '',
      WEBHOOK_URL: ''
    },
    stdio: 'ignore',
    windowsHide: true
  });
  const api = async (pathname, body, expected = 200) => {
    const response = await fetch(`${baseUrl}${pathname}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    return result;
  };
  try {
    await waitForServer(baseUrl);
    await run({ api, baseUrl, mainInstances, upstreamCalls, marketScans: () => marketScans });
    assert.equal(upstreamCalls.some(({ path }) => path.endsWith('/power_on')), false);
  } finally {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('binds and switches personal and sub-accounts with isolated routes and approvals', () =>
  withAccountServer(async ({ api, upstreamCalls, marketScans }) => {
    await api(inspect, { accountType: 'unexpected', authorization: 'fixture' }, 400);
    await api(inspect, { accountType: 'sub', authorization: 'fixture-sub' }, 400);
    const sub = await api(inspect, { accountType: 'sub', authorization: 'fixture-sub', cookie: 'sess=fixture-sub' });
    const subDashboard = await api(select, { name: 'sub', token: sub.token, instanceUuids: ['sub-1'] });
    const subId = subDashboard.accountSession.id;
    await api(inspect, { accountType: 'main', accountId: subId, authorization: 'fixture-main' }, 400);
    const main = await api(inspect, { accountType: 'main', authorization: 'fixture-main', appVersion: 'v0.0.1' });
    assert.deepEqual(main.instances.map(({ id }) => id), ['personal-1', 'personal-2']);
    await api(select, { name: 'wrong', token: main.token, accountId: subId, instanceUuids: ['personal-1'] }, 400);
    await api(select, { name: 'wrong', token: main.token, instanceUuids: ['sub-1'] }, 400);
    const mainDashboard = await api(select, { name: 'my account', token: main.token, instanceUuids: ['personal-1'], accountType: 'sub' });
    assert.equal(mainDashboard.accountSession.accountType, 'main');
    assert.deepEqual(mainDashboard.targets.map(({ id }) => id), ['personal-1']);
    assert.deepEqual(mainDashboard.unmonitoredInstances.map(({ id, instanceStatus }) => [id, instanceStatus]), [['personal-2', 'running']]);
    assert.deepEqual(mainDashboard.approvals.map(item => item.targetId), ['personal-1']);
    assert.equal(mainDashboard.targets[0].available, true);
    const { accounts } = await api('/api/autodl/accounts');
    assert.deepEqual(accounts.map(({ accountType, active }) => [accountType, active]), [['sub', false], ['main', true]]);
    assert.doesNotMatch(JSON.stringify(accounts), /fixture-main|fixture-sub/);
    const marketPath = '/api/market/settings';
    const prefs = { accountId: mainDashboard.accountSession.id, enabled: true, all: false, models: ['RTX 5090'], region: '西北区' };
    await api(marketPath, { ...prefs, models: [] }, 400);
    await api(marketPath, { ...prefs, models: ['CPU'] }, 400);
    await api(marketPath, { ...prefs, region: 'unknown' }, 400);
    await api(marketPath, { ...prefs, accountId: subId }, 409);
    await api(marketPath, prefs);
    let dashboard;
    for (let n = 0; n < 50; n++) {
      dashboard = await api('/api/dashboard');
      if (!dashboard.market.checking) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(dashboard.market.machines.length, 1);
    assert.equal(dashboard.market.machines[0].rentalUrl, 'https://www.autodl.com/create/west-B/main-machine/1/payg');
    assert.deepEqual(dashboard.approvals, mainDashboard.approvals);
    const before = marketScans();
    const manual = await api('/api/monitor/check', {});
    assert.equal(manual.market.checking, false);
    assert.equal(marketScans(), before);
    const pause = '/api/market/pause';
    await api(pause, { accountId: subId, paused: true }, 409);
    const paused = await api(pause, { accountId: prefs.accountId, paused: true });
    assert.equal(paused.market.paused, true);
    assert.deepEqual(paused.approvals, mainDashboard.approvals);
    const toggle = { accountId: prefs.accountId, instanceId: 'personal-2' };
    for (const enabled of [true, false]) {
      const changed = await api(instanceMonitor, { ...toggle, enabled });
      assert.deepEqual(changed.market, paused.market);
      assert.equal(changed.accountSession.selectedCount, enabled ? 2 : 1);
      assert.deepEqual(changed.approvals, mainDashboard.approvals);
    }
    assert.equal(marketScans(), before);
    const edited = await api(marketPath, { ...prefs, region: '' });
    assert.equal(edited.market.paused, true);
    assert.equal(edited.market.checking, false);
    assert.equal(edited.market.settings.region, '');
    await api(marketPath, prefs);
    const activeSub = await api(`/api/autodl/accounts/${subId}`, {});
    assert.equal(activeSub.accountSession.accountType, 'sub');
    assert.equal(activeSub.market.settings.enabled, false);
    assert.equal(activeSub.market.paused, false);
    await api(pause, { accountId: prefs.accountId, paused: false }, 409);
    assert.deepEqual(activeSub.market.machines, []);
    await api(marketPath, prefs, 409);
    assert.deepEqual(activeSub.unmonitoredInstances, []);
    await api(`/api/approvals/${mainDashboard.approvals[0].token}/decision`, { decision: 'approve' }, 404);
    const restored = await api('/api/autodl/accounts/' + prefs.accountId, {});
    assert.equal(restored.market.paused, false);
    assert.deepEqual(restored.market.settings, { enabled: true, all: false, models: ['RTX 5090'], region: '西北区' });
    const off = await api(marketPath, { enabled: false, accountId: prefs.accountId });
    assert.equal(off.market.settings.enabled, false);
    assert.deepEqual(off.market.settings.models, prefs.models);
    const updated = await api(inspect, { accountType: 'main', accountId: prefs.accountId, authorization: 'fixture-main', appVersion: 'v0.0.1' });
    assert.deepEqual(updated.selectedInstanceUuids, ['personal-1']);
    const only = await api(select, { token: updated.token, accountId: prefs.accountId, name: 'market', instanceUuids: [], marketOnly: true });
    assert.equal(only.unmonitoredInstances.length, 2);
    assert.deepEqual(only.approvals, []);
    assert.deepEqual(only.targets, []);
    assert.equal(only.accountSession.monitorAll, false);
    assert.equal(only.accountSession.selectedCount, 0);
    for (const call of upstreamCalls) {
      const isSub = call.path.includes('/sub_user/');
      assert.equal(call.auth, isSub ? 'fixture-sub' : 'fixture-main');
      assert.equal(call.cookie, isSub ? 'sess=fixture-sub' : undefined);
      assert.equal(call.version, isSub ? undefined : 'v0.0.1');
    }
  }));

test('notification settings and machine mutes update dashboard state without streaming account data', () =>
  withAccountServer(async ({ api, baseUrl }) => {
    const { token } = await api(inspect, { accountType: 'main', authorization: 'fixture-main' });
    const bound = await api(select, { token, name: 'main', instanceUuids: ['personal-1'] });
    const stream = await openEventStream(baseUrl, { origin: baseUrl });
    const policy = {
      intervalMinutes: 1, mode: 'once',
      quiet: { enabled: false, start: '01:00', end: '08:00' },
      channels: { instances: null, market: [] }
    };
    const saved = await api(notificationSettings, policy);
    assert.deepEqual(saved.notificationPolicy, policy);
    assert.equal(await stream.next(), updateFrame);
    await api(notificationSettings, { ...policy, intervalMinutes: 0 }, 400);

    const mute = { accountId: bound.accountSession.id, scope: 'instances', id: 'personal-1', minutes: 30 };
    await api(notificationMute, { ...mute, accountId: 'previous-account' }, 409);
    await api(notificationMute, { ...mute, id: 'personal-2' }, 404);
    await api(notificationMute, { ...mute, minutes: -1 }, 400);
    const muted = await api(notificationMute, mute);
    const until = muted.notificationState.instances[mute.id].mutedUntil;
    const duration = mute.minutes * 60_000;
    // Compare with the server's own event, not two samples from the parent process.
    const logged = muted.events.find(event => event.type === 'system' && event.message.includes('已静音'));
    assert.ok(Math.abs(Date.parse(until) - Date.parse(logged.at) - duration) < 1000);
    assert.equal(await stream.next(), updateFrame);
    await stream.close();
    const dashboard = await api('/api/dashboard');
    assert.deepEqual(dashboard.notificationPolicy, policy);
    assert.equal(dashboard.notificationState.instances[mute.id].mutedUntil, until);
    assert.deepEqual(dashboard.approvals, bound.approvals);
    const unmuted = await api(notificationMute, { ...mute, minutes: 0 });
    assert.equal(unmuted.notificationState.instances[mute.id].mutedUntil, null);
  }));

test('instance switches persist per account, follow new instances and revoke only the disabled approval', () =>
  withAccountServer(async ({ api, mainInstances }) => {
    const credentials = { accountType: 'main', authorization: 'fixture-main' };
    const sub = await api(inspect, { accountType: 'sub', authorization: 'fixture-sub', cookie: 'sess=fixture-sub' });
    assert.deepEqual(sub.selectedInstanceUuids, ['sub-1']);
    const subDashboard = await api(select, { name: 'sub', token: sub.token, instanceUuids: sub.selectedInstanceUuids });
    const subId = subDashboard.accountSession.id;
    const main = await api(inspect, credentials);
    assert.deepEqual(main.selectedInstanceUuids, ['personal-1', 'personal-2']);
    const bound = await api(select, { name: 'main', token: main.token, instanceUuids: ['personal-1'] });
    const accountId = bound.accountSession.id;
    const toggle = { accountId, instanceId: 'personal-1', enabled: false };
    assert.equal(bound.accountSession.monitorAll, true);
    assert.equal(bound.accountSession.selectedCount, 1);
    await api(instanceMonitor, { ...toggle, accountId: subId }, 409);
    await api(instanceMonitor, { ...toggle, enabled: 'false' }, 400);
    await api(instanceMonitor, { ...toggle, instanceId: 'unknown' }, 404);

    // A partial selection excludes known unchecked IDs, not future instances.
    mainInstances.push({ ...mainInstances[0], uuid: 'personal-3' });
    const check = () => api('/api/monitor/check', {});
    const active = await check();
    const ids = rows => rows.map(row => row.id).sort();
    assert.deepEqual(ids(active.targets), ['personal-1', 'personal-3']);
    assert.deepEqual(ids(active.unmonitoredInstances), ['personal-2']);
    assert.equal(active.accountSession.selectedCount, 2);
    const first = active.approvals.find(item => item.targetId === 'personal-1');
    const third = active.approvals.find(item => item.targetId === 'personal-3');
    assert.ok(first && third);
    const pending = await api(inspect, { ...credentials, accountId });
    assert.deepEqual(pending.selectedInstanceUuids, ['personal-1', 'personal-3']);

    await api('/api/monitor/pause', { paused: true });
    const disabled = await api(instanceMonitor, toggle);
    assert.equal(disabled.paused, true);
    assert.equal(disabled.accountSession.selectedCount, 1);
    assert.deepEqual(ids(disabled.targets), ['personal-3']);
    assert.deepEqual(ids(disabled.unmonitoredInstances), ['personal-1', 'personal-2']);
    assert.deepEqual(disabled.approvals, [third]);
    await api(`/api/approvals/${first.token}/decision`, { decision: 'approve' }, 404);
    await api(select, { accountId, name: 'main', token: pending.token, instanceUuids: pending.selectedInstanceUuids }, 409);

    const enabled = await api(instanceMonitor, { ...toggle, enabled: true });
    assert.equal(enabled.paused, true);
    assert.deepEqual(ids(enabled.targets), ['personal-1', 'personal-3']);
    assert.deepEqual(ids(enabled.unmonitoredInstances), ['personal-2']);
    assert.equal(enabled.accountSession.selectedCount, 2);
    assert.deepEqual(enabled.approvals, [third]);
    await api('/api/monitor/pause', { paused: false });
    const resumed = await check();
    const replacement = resumed.approvals.find(item => item.targetId === 'personal-1');
    assert.ok(replacement);
    assert.notEqual(replacement.token, first.token);
    assert.deepEqual(resumed.approvals.find(item => item.targetId === 'personal-3'), third);

    await api(instanceMonitor, toggle);
    const switchTo = id => api('/api/autodl/accounts/' + id, {});
    assert.deepEqual(ids((await switchTo(subId)).targets), ['sub-1']);
    await api(instanceMonitor, { accountId: subId, instanceId: 'sub-1', enabled: false });
    const restored = await switchTo(accountId);
    assert.deepEqual(ids(restored.targets), ['personal-3']);
    assert.deepEqual(ids(restored.unmonitoredInstances), ['personal-1', 'personal-2']);
    assert.equal(restored.accountSession.selectedCount, 1);
    assert.deepEqual(ids((await switchTo(subId)).unmonitoredInstances), ['sub-1']);
  }));

test('empty selection with monitorAll follows future instances, unlike a market-only account', () =>
  withAccountServer(async ({ api, mainInstances }) => {
    const credentials = { accountType: 'main', authorization: 'fixture-main' };
    const { token } = await api(inspect, credentials);
    const empty = { token, name: 'main', instanceUuids: [] };
    await api(select, empty, 400);
    const saved = await api(select, { ...empty, monitorAll: true });
    assert.equal(saved.accountSession.monitorAll, true);
    assert.equal(saved.accountSession.selectedCount, 0);
    assert.equal(saved.unmonitoredInstances.length, 2);
    mainInstances.push({ uuid: 'new-running', status: 'running' });
    const check = () => api('/api/monitor/check', {});
    assert.deepEqual((await check()).targets.map(row => row.id), ['new-running']);

    const accountId = saved.accountSession.id;
    const updated = await api(inspect, { ...credentials, accountId });
    assert.deepEqual(updated.selectedInstanceUuids, ['new-running']);
    await api(select, { ...empty, token: updated.token, accountId, marketOnly: true });
    mainInstances.push({ ...mainInstances[0], uuid: 'new-shutdown' });
    const only = await check();
    assert.equal(only.accountSession.monitorAll, false);
    assert.equal(only.unmonitoredInstances.length, 4);
    assert.deepEqual(only.targets, []);
    assert.deepEqual(only.approvals, []);
  }));
