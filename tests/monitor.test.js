import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor } from '../src/monitor.js';

function fixture(overrides = {}) {
  const provider = {
    kind: 'mock',
    targets: [{ id: 'gpu-1', model: 'RTX 4090', region: 'test', provider: 'test', price: 2.8, available: true }],
    async listAvailability() { return this.targets.map((item) => ({ ...item })); },
    async startInstance(id) { this.targets[0].available = false; return { instanceId: id, status: 'starting' }; }
  };
  return { provider, monitor: new Monitor({ provider, notifier: { status() { return { serverChan: true, webhook: false }; }, async sendAvailability() { return { attempted: 1, succeeded: 1, errors: [] }; }, async sendTest() { return { attempted: 1, succeeded: 1, errors: [] }; } }, publicBaseUrl: 'https://example.test', pollIntervalMs: 30000, ...overrides }) };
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
