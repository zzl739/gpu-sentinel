import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor } from '../src/monitor.js';

const start = Date.parse('2026-06-01T21:59:30+08:00');
const policy = {
  intervalMinutes: 1, mode: 'repeat', quiet: { enabled: false, start: '22:00', end: '08:00' },
  channels: { instances: ['bark'], market: ['webhook'] }
};
const success = { attempted: 1, succeeded: 1, errors: [] };
const machine = id => ({ id, name: id, machineId: id, available: true, model: 'example', price: 2 });

function scenario() {
  const memory = {};
  const clock = { now: start };
  const sent = [];
  const provider = {
    kind: 'autodl-standard', targets: [machine('a')],
    async listAvailability() { return this.targets; },
    market: { async scan() { return { machines: [machine('a')], counts: [] }; } }
  };
  const notifier = {
    status: () => ({ bark: true, webhook: true, serverChan: false }),
    async sendAvailabilities(items, signal, channels) {
      sent.push(['instances', channels, items.map(item => item.target.id)]);
      return success;
    },
    async sendMarketAvailability(items, signal, channels) { sent.push(['market', channels]); return success; },
    async sendLoginExpired(signal, channels) { sent.push(['expired', channels]); return success; }
  };
  function open() {
    const monitor = new Monitor({
      provider, notifier, publicBaseUrl: 'https://example.test', clock: () => new Date(clock.now),
      notificationThrottle: {
        read: () => memory.rows,
        write: rows => {
          if (memory.failWrite) throw new Error('write failed');
          memory.rows = JSON.parse(JSON.stringify(rows));
        },
        settings: () => memory.settings, saveSettings: settings => { memory.settings = settings; }
      }
    });
    monitor.resetMarket({ enabled: true });
    return monitor;
  }
  const monitor = open();
  monitor.configureNotifications(policy);
  return { monitor, clock, sent, provider, notifier, open, memory };
}

test('custom intervals and channel allowlists apply separately; empty explicitly silences only one scope', async () => {
  const { monitor, clock, sent } = scenario();
  await monitor.check();
  await monitor.checkMarket();
  assert.deepEqual(sent, [['instances', ['bark'], ['a']], ['market', ['webhook']]]);
  monitor.configureNotifications({ ...policy, intervalMinutes: 7, channels: { instances: [], market: null } });
  clock.now += 419999;
  await monitor.checkMarket();
  assert.equal(sent.length, 2);
  clock.now += 1;
  await monitor.check();
  await monitor.checkMarket();
  assert.deepEqual(sent.slice(2), [['market', ['bark', 'webhook']]]);
  assert.equal(monitor.snapshot().notificationState.instances.a.enabled, false);
  assert.equal(monitor.snapshot().approvals.length, 1);
});

test('once mode survives restarts and errors, then rearms per host on a successful loss of stock', async () => {
  const { monitor, clock, sent, provider, open } = scenario();
  monitor.configureNotifications({ ...policy, mode: 'once' });
  await monitor.check();
  clock.now += 600000;
  const next = open();
  const list = provider.listAvailability;
  provider.listAvailability = async () => { throw new Error('offline'); };
  await assert.rejects(next.check(), /offline/);
  provider.listAvailability = list;
  provider.targets.push(machine('b'));
  const state = await next.check();
  assert.equal(state.notificationState.instances.a.waitingForChange, true);
  assert.equal(state.notificationState.instances.a.nextAt, null);
  provider.targets[0].available = false;
  await next.check();
  provider.targets[0].available = true;
  await next.check();
  assert.deepEqual(sent.map(item => item[2]), [['a'], ['b'], ['a']]);
});

test('switching to an empty account cannot rearm a continuously available instance or market host', async () => {
  const { monitor, clock, sent, provider, open } = scenario();
  const settings = { enabled: true, all: true };
  const empty = {
    kind: provider.kind, async listAvailability() { return []; },
    market: { async scan() { return { machines: [], counts: [] }; } }
  };
  monitor.configureNotifications({ ...policy, mode: 'once' });
  monitor.setProvider(provider, { id: 'first' }, settings);
  await monitor.check();
  await monitor.checkMarket();
  monitor.setProvider(empty, { id: 'second' }, settings);
  await monitor.check({ notify: false });
  await monitor.checkMarket();
  clock.now += 8 * 24 * 3600000;
  await monitor.check();
  await monitor.checkMarket();
  const next = open();
  next.setProvider(provider, { id: 'first' }, settings);
  await next.check();
  await next.checkMarket();
  assert.deepEqual(sent.map(item => item[0]), ['instances', 'market']);
  assert.equal(next.snapshot().notificationState.instances.a.waitingForChange, true);
  assert.equal(next.snapshot().notificationState.market.a.waitingForChange, true);
});

test('only stock loss under a matching market subscription rearms once mode', async () => {
  const { monitor, clock, sent, provider } = scenario();
  const settings = { enabled: true, region: 'west', models: ['A', 'B'] };
  let available = true;
  provider.market.scan = async ({ region }) => ({
    counts: [], machines: available && region === 'west' ? [machine('a')] : []
  });
  monitor.configureNotifications({ ...policy, mode: 'once' });
  monitor.resetMarket(settings);
  await monitor.checkMarket();
  monitor.resetMarket({ ...settings, region: 'east' });
  await monitor.checkMarket();
  clock.now += 61000;
  monitor.resetMarket(settings);
  await monitor.checkMarket();
  assert.equal(sent.length, 1);
  available = false;
  monitor.resetMarket({ ...settings, models: ['B', 'A'] });
  await monitor.checkMarket();
  available = true;
  await monitor.checkMarket();
  assert.equal(sent.length, 2);
});

test('switching accounts retains the physical host cooldown and mute across different instance ids', async () => {
  const { monitor, clock, sent, provider } = scenario();
  monitor.setProvider(provider, { id: 'first' });
  await monitor.check();
  const other = { ...provider, targets: [{ ...machine('sibling'), machineId: 'a' }] };
  monitor.setProvider(other, { id: 'second' });
  clock.now += 10000;
  await monitor.check();
  monitor.muteMachine({ accountId: 'second', scope: 'instances', id: 'sibling', minutes: 30 });
  monitor.setProvider(provider, { id: 'first' });
  clock.now += 61000;
  assert.ok((await monitor.check()).notificationState.instances.a.mutedUntil);
  assert.equal(sent.length, 1);
});

test('legacy attempts and once flags still suppress duplicates and migrate on observation', async () => {
  const { monitor, clock, sent, provider, memory, open } = scenario();
  monitor.configureNotifications({ ...policy, mode: 'once' });
  provider.targets.push(machine('b'));
  await monitor.check();
  memory.rows = [memory.rows[0].slice(0, 6), memory.rows[1].slice(0, 2)];
  const next = open();
  next.setProvider(provider, { id: 'first' });
  await next.check();
  assert.equal(sent.length, 1);
  clock.now += 61000;
  await next.check();
  assert.deepEqual(sent.map(item => item[2]), [['a', 'b'], ['b']]);
});

test('a failed reservation rolls back both new attempts and rearming before the next scan', async () => {
  const { monitor, clock, sent, provider, memory } = scenario();
  monitor.configureNotifications({ ...policy, mode: 'once' });
  await monitor.check();
  clock.now += 61000;
  provider.targets[0].available = false;
  provider.targets.push(machine('b'));
  memory.failWrite = true;
  await assert.rejects(monitor.check(), /write failed/);
  const state = monitor.snapshot().notificationState.instances;
  assert.equal(state.a.waitingForChange, true);
  assert.equal(state.b.lastAttemptAt, null);
  assert.equal(sent.length, 1);
  memory.failWrite = false;
  provider.targets[0].available = true;
  clock.now += 10000;
  await monitor.check();
  assert.deepEqual(sent.map(item => item[2]), [['a'], ['b']]);
});

test('cross-midnight quiet hours use Beijing time; do not replay vanished hosts at the end', async () => {
  const { monitor, clock, sent, provider } = scenario();
  monitor.configureNotifications({ ...policy, quiet: { ...policy.quiet, enabled: true } });
  await monitor.check();
  const end = '2026-06-02T00:00:00.000Z';
  assert.equal(monitor.snapshot().notificationState.instances.a.nextAt, end);
  provider.targets.push(machine('temporary'));
  for (const time of [start + 30000, Date.parse(end) - 1]) {
    clock.now = time;
    await monitor.check();
    await monitor.checkMarket();
  }
  assert.equal(sent.length, 1);
  provider.targets.pop();
  clock.now++;
  await monitor.check();
  await monitor.checkMarket();
  assert.deepEqual(sent.slice(1), [['instances', ['bark'], ['a']], ['market', ['webhook']]]);
});

test('host mute persists through a restart, covers siblings, not market or other machines', async () => {
  const { monitor, clock, sent, provider, open } = scenario();
  await monitor.check({ notify: false });
  const args = { scope: 'instances', id: 'a', accountId: null, minutes: 30 };
  const muted = monitor.muteMachine(args);
  assert.equal(muted.notificationState.instances.a.mutedUntil, new Date(start + 1800000).toISOString());
  provider.targets.push({ ...machine('sibling'), machineId: 'a' }, machine('other'));
  const next = open();
  clock.now += 1799999;
  const waiting = await next.check();
  await next.checkMarket();
  assert.deepEqual(sent, [['instances', ['bark'], ['other']], ['market', ['webhook']]]);
  assert.equal(waiting.approvals.length, 3);
  clock.now++;
  const unmuted = await next.check();
  assert.deepEqual(sent[2][2], ['a', 'sibling']);
  const row = unmuted.notificationState.instances.a;
  assert.equal(row.mutedUntil, null);
  assert.equal(row.lastSentAt, new Date(clock.now).toISOString());
  assert.equal(row.nextAt, new Date(clock.now + 60000).toISOString());
  next.muteMachine({ ...args, scope: 'market', minutes: 180 });
  clock.now += 61000;
  await next.checkMarket();
  assert.equal(sent.length, 3);
  next.muteMachine({ ...args, scope: 'market', minutes: 0 });
  await next.checkMarket();
  assert.equal(sent.length, 4);
});

test('invalid form values never replace saved settings, failed sends do not count as successful', async () => {
  const { monitor, notifier, open } = scenario();
  for (const invalid of [{ mode: 'other' }, { intervalMinutes: 0 }, { intervalMinutes: 1.2 },
    { intervalMinutes: 1441 }, { channels: { instances: ['other'] } },
    { quiet: { enabled: true, start: '01:00', end: '01:00' } }, { quiet: { enabled: true, start: '12:00', end: '24:00' } }]) {
    assert.throws(() => monitor.configureNotifications({ ...policy, ...invalid }), { statusCode: 400 });
  }
  assert.deepEqual(open().snapshot().notificationPolicy, policy);
  notifier.sendAvailabilities = async () => ({ attempted: 1, succeeded: 0, errors: ['offline'] });
  const status = (await monitor.check()).notificationState.instances.a;
  assert.equal(status.lastSentAt, null);
  assert.equal(status.lastFailed, true);
  assert.equal((await open().check()).notificationState.instances.a.lastFailed, true);
  assert.equal(status.lastAttemptAt, new Date(start).toISOString());
  assert.equal(status.nextAt, new Date(start + 60000).toISOString());
});

test('listeners see fresh instances and market inventory before a slow notification finishes', async () => {
  const { monitor, notifier } = scenario();
  for (const market of [false, true]) {
    let finish;
    const pending = new Promise(resolve => { finish = () => resolve(success); });
    notifier[market ? 'sendMarketAvailability' : 'sendAvailabilities'] = () => pending;
    const updates = [];
    const unsubscribe = monitor.subscribe(() => updates.push(monitor.snapshot()));
    const checking = market ? monitor.checkMarket() : monitor.check();
    await new Promise(resolve => setImmediate(resolve));
    unsubscribe();
    finish();
    await checking;
    const state = updates.at(-1);
    assert.equal(market ? state.market.machines.length : state.approvals.length, 1);
    assert.equal(state.notificationState[market ? 'market' : 'instances'].a.lastSentAt, null);
  }
});

test('an expired login still failing after quiet hours alerts once when quiet ends', async () => {
  const { monitor, clock, provider, sent } = scenario();
  monitor.configureNotifications({ ...policy, quiet: { ...policy.quiet, enabled: true } });
  provider.listAvailability = async () => { throw Object.assign(new Error(), { code: 'AUTODL_LOGIN_EXPIRED' }); };
  clock.now += 30000;
  await assert.rejects(monitor.check(), /登录已失效/);
  assert.equal(sent.length, 0);
  clock.now += 10 * 3600000;
  await assert.rejects(monitor.check(), /登录已失效/);
  await assert.rejects(monitor.check(), /登录已失效/);
  assert.deepEqual(sent, [['expired', ['bark']]]);
});

test('disabling an expired market subscription releases its alert without claiming login recovery', async () => {
  const { monitor, provider, sent } = scenario();
  const expire = async () => { throw Object.assign(new Error(), { code: 'AUTODL_LOGIN_EXPIRED' }); };
  provider.market.scan = expire;
  await monitor.checkMarket();
  assert.equal(monitor.setMarketPaused(true).loginExpired, true);
  monitor.resetMarket({ enabled: false });
  const state = await monitor.check({ notify: false });
  assert.equal(state.loginExpired, false);
  assert.equal(state.events.some(event => event.message.includes('登录已恢复')), false);
  provider.listAvailability = expire;
  await assert.rejects(monitor.check(), /登录已失效/);
  assert.deepEqual(sent, [['expired', ['webhook']], ['expired', ['bark']]]);
});

test('disabling market does not clear a still-expired instance scope or repeat its alert', async () => {
  const { monitor, provider, sent } = scenario();
  const list = provider.listAvailability;
  provider.listAvailability = provider.market.scan = async () => {
    throw Object.assign(new Error(), { code: 'AUTODL_LOGIN_EXPIRED' });
  };
  await assert.rejects(monitor.check(), /登录已失效/);
  await monitor.checkMarket();
  monitor.resetMarket({ enabled: false });
  assert.equal(monitor.snapshot().loginExpired, true);
  await assert.rejects(monitor.check(), /登录已失效/);
  assert.deepEqual(sent, [['expired', ['bark']]]);
  provider.listAvailability = list;
  assert.equal((await monitor.check({ notify: false })).loginExpired, false);
});

test('login expiry is reported once across scopes until both recover, without sending credentials', async () => {
  const { monitor, sent, provider } = scenario();
  const list = provider.listAvailability;
  const scan = provider.market.scan;
  const expire = async () => { throw Object.assign(new Error('private-fixture'), { code: 'AUTODL_LOGIN_EXPIRED' }); };
  provider.listAvailability = provider.market.scan = expire;
  const check = () => assert.rejects(monitor.check(), /登录已失效/);
  await Promise.all([check(), monitor.checkMarket()]);
  await check();
  assert.equal(monitor.snapshot().loginExpired, true);
  assert.doesNotMatch(JSON.stringify(monitor.snapshot()), /private-fixture/);
  provider.market.scan = async () => ({ machines: [], counts: [] });
  await monitor.checkMarket();
  await check();
  assert.equal(sent.length, 1);
  provider.listAvailability = list;
  assert.equal((await monitor.check({ notify: false })).loginExpired, false);
  provider.market.scan = expire;
  await monitor.checkMarket();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], ['expired', ['webhook']]);
  provider.market.scan = scan;
});
