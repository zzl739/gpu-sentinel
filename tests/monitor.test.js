import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor } from '../src/monitor.js';
import { AutoDLStandardProvider } from '../src/providers.js';

function fixture(overrides = {}) {
  const provider = {
    kind: 'mock',
    targets: [{ id: 'gpu-1', model: 'RTX 4090', region: 'test', provider: 'test', price: 2.8, available: true }],
    async listAvailability() { return this.targets.map((item) => ({ ...item })); },
    async startInstance(id) { this.targets[0].available = false; return { instanceId: id, status: 'starting' }; }
  };
  const sent = [];
  const notifier = {
    status() { return { bark: true, serverChan: true, webhook: false }; },
    async sendAvailabilities(items) { sent.push(items); return { attempted: 1, succeeded: 1, errors: [] }; },
    async sendTest() { return { attempted: 1, succeeded: 1, errors: [] }; }
  };
  return { provider, sent, notifier, monitor: new Monitor({ provider, notifier, publicBaseUrl: 'https://example.test', pollIntervalMs: 10000, ...overrides }) };
}

test('availability creates one reusable pending approval', async () => {
  const { monitor } = fixture();
  await monitor.check();
  await monitor.check();
  assert.equal(monitor.snapshot().approvals.length, 1);
});

test('approved action rechecks price and availability before start', async () => {
  const { monitor, provider } = fixture();
  await monitor.check();
  const approval = monitor.snapshot().approvals[0];
  provider.targets[0].price = 3.1;
  await assert.rejects(() => monitor.decide(approval.token, 'approve'), /价格已变化/);
  assert.equal(monitor.snapshot().approvals.length, 0);
  provider.targets[0].price = 2.8;
  await assert.rejects(monitor.decide(approval.token, 'approve'), { statusCode: 409 });
});

test('a new quote replaces the token in both the dashboard and the next notification', async () => {
  let now = Date.now();
  const { monitor, provider, sent } = fixture({ clock: () => new Date(now) });
  const [old] = (await monitor.check()).approvals;
  provider.targets[0].price = 3.1;
  const [fresh] = (await monitor.check()).approvals;
  assert.notEqual(fresh.token, old.token);
  assert.equal(old.target.price, 2.8);
  assert.equal(fresh.target.price, 3.1);
  assert.equal(sent.length, 1);
  now += 300000;
  await monitor.check();
  assert.equal(sent[1][0].approvalUrl, 'https://example.test/approve/' + fresh.token);
  await assert.rejects(monitor.decide(old.token, 'approve'), /价格已变化/);
  assert.equal((await monitor.decide(fresh.token, 'approve')).status, 'approved');
});

test('switching account provider clears old targets and approvals', async () => {
  const { monitor } = fixture();
  await monitor.check();
  const nextProvider = {
    kind: 'autodl-standard',
    async listAvailability() { return []; },
    async startInstance() { throw new Error('not expected'); }
  };
  monitor.setProvider(nextProvider, { type: 'AutoDL 子账号', selectedCount: 2 });
  const snapshot = monitor.snapshot();
  assert.equal(snapshot.providerType, 'autodl-standard');
  assert.equal(snapshot.targets.length, 0);
  assert.equal(snapshot.approvals.length, 0);
  assert.equal(snapshot.accountSession.selectedCount, 2);
});

test('test notification reports configured notifier success', async () => {
  const { monitor } = fixture();
  const result = await monitor.testNotification();
  assert.equal(result.succeeded, 1);
  assert.equal(monitor.snapshot().notificationChannels.serverChan, true);
});

test('approval is single use', async () => {
  const { monitor } = fixture();
  await monitor.check();
  const approval = monitor.snapshot().approvals[0];
  const result = await monitor.decide(approval.token, 'approve');
  assert.equal(result.status, 'approved');
  await assert.rejects(() => monitor.decide(approval.token, 'approve'), /已处理/);
});

test('in-flight inventory from the old account is ignored after switching', async () => {
  const { monitor, provider } = fixture();
  let finishListing;
  provider.listAvailability = () => new Promise((resolve) => { finishListing = resolve; });
  const oldCheck = monitor.check();
  monitor.setProvider({ kind: 'autodl-standard', async listAvailability() { return []; } });
  finishListing(provider.targets);
  await oldCheck;
  assert.equal(monitor.snapshot().targets.length, 0);
  assert.equal(monitor.snapshot().approvals.length, 0);
});

test('quick instance pause/resume ignores stale results and reuses a valid confirmation', async () => {
  const { monitor, provider, sent } = fixture();
  const first = await monitor.check();
  const calls = [];
  provider.listAvailability = signal => new Promise(resolve => { calls.push({ signal, resolve }); });
  const oldCheck = monitor.check();
  assert.deepEqual(monitor.setPaused(true).approvals, first.approvals);
  assert.equal(calls[0].signal.aborted, true);
  await monitor.check();
  assert.equal(calls.length, 1);
  monitor.setPaused(false);
  assert.equal(calls.length, 2);
  const resumed = monitor.check();
  calls[0].resolve([{ ...provider.targets[0], id: 'stale' }]);
  await oldCheck;
  assert.deepEqual(monitor.snapshot().approvals, first.approvals);
  calls[1].resolve(provider.targets);
  assert.deepEqual((await resumed).approvals, first.approvals);
  assert.equal(sent.length, 1);
});

test('changing a selection cannot revive an in-flight approval or overwrite a failed save', async () => {
  const { monitor, provider } = fixture();
  let monitored = true;
  provider.isMonitored = () => monitored;
  provider.setInstanceSelection = settings => { monitored = settings.instanceUuids.length > 0; };
  monitor.setProvider(provider, { id: 'account', selectedCount: 1, monitorAll: true });
  const before = await monitor.check();
  const token = before.approvals[0].token;
  const toggle = (enabled, save = () => ({ monitorAll: true, instanceUuids: enabled ? ['gpu-1'] : [] })) =>
    monitor.setInstanceMonitored('account', 'gpu-1', enabled, save);
  assert.throws(() => toggle(false, () => { throw new Error('write failed'); }), /write failed/);
  assert.equal(monitored, true);
  assert.deepEqual(monitor.snapshot().approvals, before.approvals);
  let finish;
  provider.listAvailability = () => new Promise(resolve => { finish = resolve; });
  const decision = monitor.decide(token, 'approve');
  monitor.setPaused(true);
  toggle(false);
  toggle(true);
  finish(provider.targets);
  await assert.rejects(decision, { statusCode: 409 });
  assert.equal(provider.targets[0].available, true);
  assert.equal(monitor.snapshot().targets[0].available, false);
  assert.deepEqual(monitor.snapshot().approvals, []);
});

test('a late inventory response cannot turn monitoring back on or notify a disabled instance', async () => {
  const { monitor, provider, sent } = fixture();
  let monitored = true;
  provider.isMonitored = () => monitored;
  provider.setInstanceSelection = () => { monitored = false; };
  monitor.setProvider(provider, { id: 'account', selectedCount: 1, monitorAll: true });
  await monitor.check({ notify: false });
  const queries = [];
  provider.listDashboard = signal => new Promise(resolve => queries.push({ signal, resolve }));
  const stale = monitor.check();
  const disabled = monitor.setInstanceMonitored('account', 'gpu-1', false,
    () => ({ monitorAll: true, excludedInstanceUuids: ['gpu-1'], instanceUuids: [] }));
  assert.equal(queries[0].signal.aborted, true);
  assert.equal(disabled.approvals.length, 0);
  const fresh = monitor.check();
  queries[1].resolve({ targets: [], unmonitoredInstances: disabled.unmonitoredInstances });
  await fresh;
  queries[0].resolve({ targets: provider.targets, unmonitoredInstances: [] });
  await stale;
  const state = monitor.snapshot();
  assert.equal(state.accountSession.selectedCount, 0);
  assert.deepEqual(state.unmonitoredInstances.map(item => item.id), ['gpu-1']);
  assert.deepEqual(state.targets, []);
  assert.deepEqual(state.approvals, []);
  assert.deepEqual(sent, []);
});

test('a toggle is refused while that instance is starting and nothing is saved', async () => {
  const { monitor, provider } = fixture();
  provider.isMonitored = () => true;
  provider.setInstanceSelection = () => assert.fail('must not change selection');
  monitor.setProvider(provider, { id: 'account', selectedCount: 1, monitorAll: true });
  const { approvals } = await monitor.check({ notify: false });
  provider.startInstance = async () => {
    assert.throws(() => monitor.setInstanceMonitored('account', 'gpu-1', false,
      () => assert.fail('must not save')), { statusCode: 409 });
    return { status: 'starting' };
  };
  assert.equal((await monitor.decide(approvals[0].token, 'approve')).status, 'approved');
  assert.equal(monitor.snapshot().accountSession.selectedCount, 1);
});

test('pausing the standard provider aborts instance HTTP reads including capacity requests', async () => {
  const requests = [];
  let inventoryStarted;
  const inventory = new Promise(resolve => { inventoryStarted = resolve; });
  const provider = new AutoDLStandardProvider({
    authorization: 'fixture', instanceUuids: ['mine'],
    fetchImpl: async (url, { signal }) => {
      requests.push(signal);
      if (url.endsWith('/instance')) {
        const list = [{ uuid: 'mine', status: 'stopped', machine_id: 'host', region_sign: 'west-B' }];
        return { ok: true, json: async () => ({ code: 'Success', data: { list } }) };
      }
      assert.ok(url.endsWith('/machine/list'));
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        inventoryStarted();
      });
    }
  });
  const { monitor, sent } = fixture({ provider });
  const pending = monitor.check();
  await inventory;
  monitor.setPaused(true);
  assert.deepEqual(requests.map(signal => signal.aborted), [true, true]);
  await pending;
  assert.equal(sent.length, 0);
});

test('switching accounts during a confirmation cannot start either account using a stale link', async () => {
  const { monitor, provider } = fixture();
  await monitor.check();
  const { token } = monitor.snapshot().approvals[0];
  let finishListing;
  provider.listAvailability = () => new Promise((resolve) => { finishListing = resolve; });
  let starts = 0;
  provider.startInstance = async () => { starts += 1; };
  const decision = monitor.decide(token, 'approve');
  monitor.setProvider({ kind: 'autodl-standard', startInstance: provider.startInstance });
  finishListing(provider.targets);
  await assert.rejects(decision, /账号已切换/);
  assert.equal(starts, 0);
});

test('one summary is sent for multiple GPUs and it repeats only after five minutes', async () => {
  let now = 0;
  const { monitor, provider, sent } = fixture({ clock: () => new Date(now) });
  provider.targets.push({ ...provider.targets[0], id: 'gpu-2' });
  await monitor.check();
  assert.deepEqual(sent[0].map(({ target }) => target.id), ['gpu-1', 'gpu-2']);
  now = 299_999;
  await monitor.check();
  assert.equal(sent.length, 1);
  now = 300_000;
  await monitor.check();
  assert.equal(sent.length, 2);
  assert.equal(sent[1][0].approvalUrl, sent[0][0].approvalUrl);
  now = 600_000;
  await monitor.check();
  assert.equal(sent.length, 3);
  assert.notEqual(sent[2][0].approvalUrl, sent[1][0].approvalUrl);
});

test('availability lost during the throttle is not replayed and recent state survives restart', async () => {
  let now = 0;
  let stored = [];
  const notificationThrottle = { read: () => stored, write: (records) => { stored = records; } };
  const options = { clock: () => new Date(now), notificationThrottle };
  const first = fixture(options);
  await first.monitor.check();
  assert.equal(stored.length, 1);
  assert.equal(stored[0][1], 0);
  now = 100_000;
  const next = fixture(options);
  await next.monitor.check();
  assert.equal(next.sent.length, 0);
  next.provider.targets[0].available = false;
  now = 300_000;
  await next.monitor.check();
  assert.equal(next.sent.length, 0);
  now += 10_000;
  next.provider.targets[0].available = true;
  await next.monitor.check();
  assert.equal(next.sent.length, 1);
});

test('newly available machines notify immediately while the first machine is still in cooldown', async () => {
  let now = 0;
  const { monitor, provider, sent } = fixture({ clock: () => new Date(now) });
  provider.targets[0].machineId = 'host-a';
  provider.targets.push({ ...provider.targets[0], id: 'gpu-2', machineId: 'host-b', available: false });
  await monitor.check();
  assert.deepEqual(sent[0].map(({ target }) => target.id), ['gpu-1']);

  now = 10_000;
  provider.targets[1].available = true;
  await monitor.check();
  assert.deepEqual(sent[1].map(({ target }) => target.id), ['gpu-2']);

  now = 300_000;
  await monitor.check();
  assert.deepEqual(sent[2].map(({ target }) => target.id), ['gpu-1']);
  now = 310_000;
  await monitor.check();
  assert.deepEqual(sent[3].map(({ target }) => target.id), ['gpu-2']);
});

test('a newly available instance on the same physical machine shares the cooldown', async () => {
  let now = 0;
  const { monitor, provider, sent } = fixture({ clock: () => new Date(now) });
  provider.targets[0].machineId = 'same-host';
  await monitor.check();
  now = 10_000;
  provider.targets.push({ ...provider.targets[0], id: 'other-instance' });
  await monitor.check();
  assert.equal(sent.length, 1);
  now = 300_000;
  await monitor.check();
  assert.deepEqual(sent[1].map(({ target }) => target.id), ['gpu-1', 'other-instance']);
});

test('overlapping checks share one provider request and one notification', async () => {
  const { monitor, provider, sent } = fixture();
  let resolveCheck;
  let calls = 0;
  provider.listAvailability = () => {
    calls += 1;
    return new Promise((resolve) => { resolveCheck = resolve; });
  };
  const first = monitor.check({ notify: false });
  const second = monitor.check();
  resolveCheck(provider.targets);
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(sent.length, 1);
});

test('a failed push still consumes the throttle window, without blocking future checks', async () => {
  let now = 0;
  const { monitor, notifier } = fixture({ clock: () => new Date(now) });
  let attempts = 0;
  notifier.sendAvailabilities = async () => {
    attempts += 1;
    return { attempted: 1, succeeded: 0, errors: ['fixture failure'] };
  };
  await monitor.check();
  now = 10_000;
  await monitor.check();
  assert.equal(attempts, 1);
  now = 300_000;
  await monitor.check();
  assert.equal(attempts, 2);
});
