import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor } from '../src/monitor.js';

const settings = { enabled: true, all: false, models: ['RTX 5090'], region: 'west-B' };
const host = machineId => ({ machineId, model: 'RTX 5090', region: '西北B区', name: machineId, idle: 2, price: 2.8 });
const success = { attempted: 1, succeeded: 1, errors: [] };

function fixture(overrides = {}) {
  const scans = [], marketAlerts = [], instanceAlerts = [];
  const provider = {
    kind: 'autodl-standard',
    market: {
      machines: [host('a')],
      async scan(filter, signal) {
        scans.push({ filter, signal });
        return { counts: [], machines: this.machines };
      }
    },
    async listAvailability() {
      return [{ ...host('a'), id: 'instance-a', provider: 'AutoDL 普通实例', available: true }];
    }
  };
  const notifier = {
    status: () => ({ bark: true }),
    async sendMarketAvailability(machines) {
      marketAlerts.push(machines.map(item => item.machineId));
      return success;
    },
    async sendAvailabilities(items) {
      instanceAlerts.push(items);
      return success;
    }
  };
  const monitor = new Monitor({
    provider, notifier, publicBaseUrl: 'https://monitor.example.test', pollIntervalMs: 10_000, ...overrides
  });
  return { monitor, provider, notifier, scans, marketAlerts, instanceAlerts };
}

function delayedScan(market) {
  const calls = [];
  market.scan = (filter, signal) => new Promise(resolve => {
    calls.push({ signal, finish: machineId => resolve({ counts: [], machines: [host(machineId)] }) });
  });
  return calls;
}

test('market is opt-in, is read-only, and can be disabled independently of instance monitoring', async () => {
  const { monitor, scans, marketAlerts, instanceAlerts } = fixture();
  await monitor.checkMarket();
  assert.equal(scans.length, 0);
  monitor.resetMarket(settings);
  await monitor.checkMarket();
  assert.deepEqual(scans[0].filter, settings);
  assert.deepEqual(monitor.snapshot().market.machines, [host('a')]);
  assert.deepEqual(marketAlerts, [['a']]);
  assert.deepEqual(instanceAlerts, []);
  assert.deepEqual(monitor.snapshot().approvals, []);
  assert.deepEqual(monitor.snapshot().targets, []);
  monitor.resetMarket({ ...settings, enabled: false });
  await monitor.checkMarket();
  assert.equal(scans.length, 1);
  assert.deepEqual(monitor.snapshot().market.machines, []);
  await monitor.check();
  assert.equal(instanceAlerts.length, 1);
});

for (const marketFirst of [true, false]) {
  test(`market and instance alerts on one host never suppress each other (${marketFirst ? 'market' : 'instance'} first)`, async () => {
    const { monitor, marketAlerts, instanceAlerts } = fixture();
    monitor.resetMarket(settings);
    if (marketFirst) await monitor.checkMarket();
    await monitor.check();
    await monitor.checkMarket();
    await monitor.check();
    assert.deepEqual(marketAlerts, [['a']]);
    assert.equal(instanceAlerts.length, 1);
    const { approvals } = monitor.snapshot();
    assert.deepEqual(approvals.map(item => item.targetId), ['instance-a']);
    assert.ok(instanceAlerts[0][0].approvalUrl.endsWith(approvals[0].token));
  });
}

test('market throttle is per physical host: new hosts alert, continuous stock repeats, lost stock does not', async () => {
  let now = 0;
  const { monitor, provider, marketAlerts } = fixture({ clock: () => new Date(now) });
  monitor.resetMarket(settings);
  await monitor.checkMarket();
  now = 10_000;
  provider.market.machines = [{ ...host('a'), idle: 4 }, host('b'), host('c')];
  await monitor.checkMarket();
  assert.deepEqual(marketAlerts, [['a'], ['b', 'c']]);
  now = 299_999;
  provider.market.machines = [host('a'), host('b')];
  await monitor.checkMarket();
  assert.equal(marketAlerts.length, 2);
  now = 300_000;
  await monitor.checkMarket();
  now = 310_000;
  await monitor.checkMarket();
  assert.deepEqual(marketAlerts, [['a'], ['b', 'c'], ['a'], ['b']]);
  assert.deepEqual(monitor.snapshot().market.machines, [host('a'), host('b')]);
});

test('failed market push reserves its host across restart until exactly five minutes', async () => {
  let now = 0, records = [];
  const options = {
    clock: () => new Date(now),
    notificationThrottle: { read: () => records, write: entries => { records = entries; } }
  };
  const first = fixture(options);
  first.notifier.sendMarketAvailability = async () => ({ attempted: 1, succeeded: 0, errors: ['fixture'] });
  first.monitor.resetMarket(settings);
  await first.monitor.checkMarket();
  assert.equal(first.monitor.snapshot().events[0].type, 'error');
  const next = fixture(options);
  next.monitor.resetMarket(settings);
  now = 299_999;
  await next.monitor.checkMarket();
  assert.equal(next.marketAlerts.length, 0);
  now = 300_000;
  await next.monitor.checkMarket();
  assert.deepEqual(next.marketAlerts, [['a']]);
});

test('overlapping market checks share one scan and never delay an existing instance alert', async () => {
  const { monitor, provider, marketAlerts, instanceAlerts } = fixture();
  const calls = delayedScan(provider.market);
  monitor.resetMarket(settings);
  const first = monitor.checkMarket();
  const second = monitor.checkMarket();
  assert.equal(calls.length, 1);
  assert.equal(monitor.snapshot().market.checking, true);
  await monitor.check();
  assert.equal(instanceAlerts.length, 1);
  calls[0].finish('a');
  await Promise.all([first, second]);
  assert.deepEqual(marketAlerts, [['a']]);
  assert.equal(monitor.snapshot().market.checking, false);
});

test('market pause cancels an ongoing scan and does not notify stale stock on resume', async () => {
  const { monitor, provider, marketAlerts } = fixture();
  const calls = delayedScan(provider.market);
  monitor.resetMarket(settings);
  const previous = monitor.checkMarket();
  const paused = monitor.setMarketPaused(true);
  assert.equal(paused.paused, false);
  assert.equal(paused.market.paused, true);
  assert.deepEqual(paused.market.settings, settings);
  assert.equal(calls[0].signal.aborted, true);
  await monitor.checkMarket();
  assert.equal(calls.length, 1);
  await monitor.check();
  assert.equal(monitor.snapshot().approvals.length, 1);
  monitor.setMarketPaused(false);
  assert.equal(calls.length, 2);
  const current = monitor.checkMarket();
  calls[0].finish('old');
  await previous;
  assert.equal(monitor.snapshot().market.checking, true);
  assert.deepEqual(marketAlerts, []);
  calls[1].finish('new');
  await current;
  assert.deepEqual(marketAlerts, [['new']]);
});

test('pausing or resuming instances never cancels, starts or blocks a market scan', async () => {
  const { monitor, provider, marketAlerts, instanceAlerts } = fixture();
  const calls = delayedScan(provider.market);
  monitor.resetMarket(settings);
  const pending = monitor.checkMarket();
  const paused = monitor.setPaused(true);
  assert.equal(paused.paused, true);
  assert.equal(paused.market.paused, false);
  assert.equal(calls[0].signal.aborted, false);
  calls[0].finish('a');
  await pending;
  const second = monitor.checkMarket();
  calls[1].finish('b');
  await second;
  assert.deepEqual(marketAlerts, [['a'], ['b']]);
  assert.equal(instanceAlerts.length, 0);
  monitor.setPaused(false);
  await monitor.check();
  assert.equal(instanceAlerts.length, 1);
  assert.equal(calls.length, 2);
});

test('market pause survives same-account edits but not disabling or switching accounts', async () => {
  const { monitor, provider, scans, marketAlerts } = fixture();
  monitor.setProvider(provider, { id: 'first' }, settings);
  await monitor.checkMarket();
  monitor.setMarketPaused(true);
  const updated = { ...settings, region: '' };
  monitor.resetMarket(updated);
  monitor.setProvider(provider, { id: 'first' }, updated);
  assert.equal(monitor.snapshot().market.paused, true);
  assert.deepEqual(monitor.snapshot().market.settings, updated);
  await monitor.checkMarket();
  assert.equal(scans.length, 1);
  monitor.setMarketPaused(false);
  await monitor.checkMarket();
  assert.equal(scans.length, 2);
  assert.deepEqual(marketAlerts, [['a']]); // pause did not clear the throttle
  monitor.setMarketPaused(true);
  monitor.resetMarket({ ...updated, enabled: false });
  assert.equal(monitor.snapshot().market.paused, false);
  assert.throws(() => monitor.setMarketPaused(false), { statusCode: 409 });
  monitor.resetMarket(updated);
  assert.equal(monitor.snapshot().market.paused, false);
  monitor.setMarketPaused(true);
  monitor.setProvider(provider, { id: 'second' }, settings);
  assert.equal(monitor.snapshot().market.paused, false);
});

test('pauses cancel only the matching in-flight notification retries', async () => {
  const { monitor, notifier } = fixture();
  const delay = onStart => (_items, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    onStart(signal);
  });
  const marketStarted = new Promise(resolve => { notifier.sendMarketAvailability = delay(resolve); });
  const instanceStarted = new Promise(resolve => { notifier.sendAvailabilities = delay(resolve); });
  monitor.resetMarket(settings);
  const pending = Promise.all([monitor.checkMarket(), monitor.check()]);
  const [marketSignal, instanceSignal] = await Promise.all([marketStarted, instanceStarted]);
  monitor.setMarketPaused(true);
  assert.equal(marketSignal.aborted, true);
  assert.equal(instanceSignal.aborted, false);
  monitor.setPaused(true);
  assert.equal(instanceSignal.aborted, true);
  await pending;
  assert.equal(monitor.snapshot().events.some(event => event.type === 'error'), false);
});

test('disabling market alerts discards an in-flight result even if the provider ignores abort', async () => {
  const { monitor, provider, marketAlerts } = fixture();
  const calls = delayedScan(provider.market);
  monitor.resetMarket(settings);
  const previous = monitor.checkMarket();
  monitor.resetMarket({ ...settings, enabled: false });
  calls[0].finish('stale');
  await previous;
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(marketAlerts, []);
  assert.deepEqual(monitor.snapshot().market.machines, []);
});

test('account switch loads the new filter and rejects late market results from the old account', async () => {
  const { monitor, provider, marketAlerts } = fixture();
  const calls = delayedScan(provider.market);
  monitor.resetMarket(settings);
  const previous = monitor.checkMarket();
  const next = fixture();
  const nextSettings = { enabled: true, all: true, models: [], region: '' };
  monitor.setProvider(next.provider, { id: 'next' }, nextSettings);
  await monitor.checkMarket();
  calls[0].finish('stale');
  await previous;
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(next.scans[0].filter, nextSettings);
  assert.deepEqual(marketAlerts, [['a']]);
  assert.deepEqual(monitor.snapshot().market.machines, [host('a')]);
});

test('market errors clear stale data without exposing upstream details or affecting instance approvals', async () => {
  const { monitor, provider } = fixture();
  monitor.resetMarket(settings);
  await monitor.checkMarket();
  await monitor.check();
  const { approvals } = monitor.snapshot();
  const scan = provider.market.scan;
  provider.market.scan = async () => { throw new Error('登录失效: private-fixture'); };
  await monitor.checkMarket();
  await monitor.checkMarket();
  const snapshot = monitor.snapshot();
  assert.match(snapshot.market.error, /登录/);
  assert.deepEqual(snapshot.market.machines, []);
  assert.deepEqual(snapshot.approvals, approvals);
  assert.equal(snapshot.events.filter(item => item.type === 'error').length, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-fixture/);
  provider.market.scan = scan;
  await monitor.checkMarket();
  assert.equal(monitor.snapshot().market.error, '');
  assert.deepEqual(monitor.snapshot().market.machines, [host('a')]);
});
