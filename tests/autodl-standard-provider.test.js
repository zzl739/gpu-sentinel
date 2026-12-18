import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLStandardProvider, createProvider, createStandardProvider } from '../src/providers.js';
import { Monitor } from '../src/monitor.js';

function ok(data) { return { ok: true, status: 200, async json() { return data; } }; }

const stopped = (id, fields) => ({
  uuid: id, machine_id: id, status: 'shutdown', region_sign: 'west-B', gpu_type_name: 'RTX 5090', ...fields
});
const page = (list, meta) => ok({ code: 'Success', data: { list, ...meta } });

function inventoryFixture(instances, respond) {
  const queries = [], starts = [];
  const provider = new AutoDLStandardProvider({
    authorization: 'fixture', monitorAll: true,
    fetchImpl: async (url, { body, signal }) => {
      const query = JSON.parse(body);
      if (url.endsWith('/instance')) return page(instances);
      if (url.endsWith('/instance/power_on')) {
        starts.push(query.instance_uuid);
        return ok({ code: 'Success' });
      }
      queries.push(query);
      return respond(query, signal);
    }
  });
  return { provider, queries, starts };
}

test('the very last inventory lookup gates power_on on the approved price, account and expiry', async () => {
  for (const scenario of ['price', 'priceWithFallback', 'account', 'expiry', 'unchanged']) {
    let now = Date.now();
    const instance = stopped('sample', { payg_price: 2000 });
    const { provider, starts } = inventoryFixture([instance], () => page([{ machine_id: 'sample', gpu_idle_num: 1 }]));
    if (scenario === 'priceWithFallback') provider.overrides.sample = { price: 2 };
    const monitor = new Monitor({
      provider, clock: () => new Date(now), publicBaseUrl: 'https://example.test', notifier: { status: () => ({}) }
    });
    const [approval] = (await monitor.check()).approvals;
    const list = provider.listAvailability.bind(provider);
    let calls = 0;
    provider.listAvailability = async () => {
      if (++calls === 2) {
        if (scenario === 'price' || scenario === 'priceWithFallback') instance.payg_price = 3000;
        if (scenario === 'account') monitor.setProvider({ kind: 'managed' });
        if (scenario === 'expiry') now = Date.parse(approval.expiresAt);
      }
      return list();
    };
    const decision = monitor.decide(approval.token, 'approve');
    if (scenario === 'unchanged') {
      assert.equal((await decision).status, 'approved');
      assert.deepEqual(starts, ['sample']);
    } else {
      await assert.rejects(decision, { statusCode: scenario === 'expiry' ? 410 : 409 });
      assert.equal(calls, 2);
      assert.deepEqual(starts, []);
      assert.deepEqual(monitor.snapshot().approvals, []);
    }
  }
});

function providerFixture({ status = 'stopped', idle = 1 } = {}) {
  const calls = [];
  const provider = new AutoDLStandardProvider({
    authorization: 'web-token',
    cookie: 'session=test-session',
    instanceUuids: ['instance-1'],
    overrides: { 'instance-1': { gpuType: 'RTX 5090', regionSigns: ['west-B', 'west-C'], price: 3.2 } },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url, body, options });
      if (url.endsWith('/api/v1/sub_user/instance')) return ok({ code: 'Success', data: { list: [{ uuid: 'instance-1', machine_id: 'machine-22', machine_alias: 'F22机', region_name: '西北B区', status, req_gpu_amount: 1 }] } });
      if (url.endsWith('/api/v1/sub_user/user/machine/list')) return ok({ code: 'Success', data: { list: idle ? [{ machine_id: 'machine-22', gpu_idle_num: idle }] : [] } });
      if (url.endsWith('/api/v1/sub_user/instance/power_on')) return ok({ code: 'Success', request_id: 'request-1', data: null });
      throw new Error(`unexpected ${url}`);
    }
  });
  return { provider, calls };
}

test('account pages show all instances but only selected ones receive inventory checks, notifications and approvals', async () => {
  const pages = [], notifications = [];
  let inventoryChecks = 0;
  const provider = new AutoDLStandardProvider({
    authorization: 'fixture', instanceUuids: ['selected'],
    fetchImpl: async (url, options) => {
      if (url.endsWith('/instance')) {
        const page = JSON.parse(options.body).page_index;
        pages.push(page);
        const list = page === 1
          ? [{ uuid: 'other', status: 'shutdown', machine_id: 'not-selected', region_sign: 'west-B', password: 'private' }]
          : [{ uuid: 'active', status: 'RUNNING' }, { uuid: 'selected', status: 'shutdown', machine_id: 'own', region_sign: 'west-B' }];
        return ok({ code: 'Success', data: { list, max_page: 2 } });
      }
      assert.ok(url.endsWith('/machine/list'));
      inventoryChecks++;
      return ok({ code: 'Success', data: { list: [{ machine_id: 'own', gpu_idle_num: 1 }] } });
    }
  });
  const monitor = new Monitor({
    provider, publicBaseUrl: 'http://localhost', pollIntervalMs: 10000,
    notifier: {
      status: () => ({ bark: true }),
      async sendAvailabilities(items) {
        notifications.push(...items.map(item => item.target.id));
        return { succeeded: 1 };
      }
    }
  });
  const snapshot = await monitor.check();
  assert.deepEqual(pages, [1, 2]);
  assert.equal(inventoryChecks, 1);
  assert.deepEqual(snapshot.unmonitoredInstances.map(item => [item.id, item.instanceStatus]), [['other', 'shutdown'], ['active', 'running']]);
  assert.deepEqual(snapshot.unmonitoredInstances.map(item => item.instanceOrder), [0, 1]);
  assert.equal(snapshot.targets[0].instanceOrder, 2);
  assert.doesNotMatch(JSON.stringify(snapshot.unmonitoredInstances), /private|not-selected|available/);
  assert.deepEqual(snapshot.approvals.map(item => item.targetId), ['selected']);
  assert.deepEqual(notifications, ['selected']);
  await assert.rejects(provider.startInstance('other'), /允许列表/);
});

for (const accountType of ['main', 'sub']) {
  test(`managed ${accountType} account includes new instances automatically, except excluded UUIDs`, async () => {
    const provider = createStandardProvider({}, {
      id: 'managed', accountType, authorization: 'fixture', monitorAll: true,
      instanceUuids: ['skip'], excludedInstanceUuids: ['skip']
    });
    const rows = [
      { uuid: 'skip', status: 'shutdown', machine_id: 'hidden', region_sign: 'west-B', password: 'private' },
      { uuid: 'existing', status: 'running' }
    ];
    const inventory = [], starts = [];
    provider.fetch = async (url, { body }) => {
      if (url.endsWith('/instance')) return ok({ code: 'Success', data: { list: rows } });
      if (url.endsWith('/machine/list')) {
        inventory.push(JSON.parse(body).region_sign_list);
        return ok({ code: 'Success', data: { list: [{ machine_id: 'available', gpu_idle_num: 1 }] } });
      }
      assert.ok(url.endsWith('/instance/power_on'));
      starts.push(JSON.parse(body).instance_uuid);
      return ok({ code: 'Success' });
    };
    const initial = await provider.listDashboard();
    assert.deepEqual(initial.targets.map(item => [item.id, item.instanceOrder]), [['existing', 1]]);
    assert.equal(initial.unmonitoredInstances[0].instanceOrder, 0);
    assert.doesNotMatch(JSON.stringify(initial.unmonitoredInstances), /private|hidden|machineId|regionSigns|available/);
    assert.deepEqual(inventory, []);
    await assert.rejects(provider.startInstance('skip'), /允许列表/);
    await assert.rejects(provider.startInstance('missing'), /不存在/);
    assert.deepEqual(starts, []);

    rows.push({ uuid: 'new', status: 'shutdown', machine_id: 'available', region_sign: 'east-A' });
    const updated = await provider.listDashboard();
    assert.deepEqual(updated.targets.map(item => [item.id, item.instanceOrder, item.available]), [
      ['existing', 1, false], ['new', 2, true]
    ]);
    assert.deepEqual(inventory, [['east-A']]);
    await provider.startInstance('new');
    assert.deepEqual(starts, ['new']);
    rows.pop();
    await assert.rejects(provider.startInstance('new'), /不存在/);
    assert.deepEqual(starts, ['new']);
  });
}

test('managed selection switches in place between market only, allowlist and automatic modes', async () => {
  const provider = createStandardProvider({}, { id: 'managed', authorization: 'fixture', instanceUuids: [], monitorAll: false });
  provider.fetch = async (url) => {
    assert.ok(url.endsWith('/instance'));
    return ok({ code: 'Success', data: { list: [{ uuid: 'a', status: 'running' }, { uuid: 'b', status: 'running' }] } });
  };
  const selectedIds = async () => (await provider.listAvailability()).map(item => item.id);
  assert.deepEqual(await selectedIds(), []);
  await assert.rejects(provider.startInstance('a'), /允许列表/);
  provider.setInstanceSelection({ monitorAll: true, excludedInstanceUuids: ['a'] });
  assert.deepEqual(await selectedIds(), ['b']);
  provider.setInstanceSelection({ monitorAll: false, instanceUuids: ['a'], excludedInstanceUuids: ['a'] });
  assert.deepEqual(await selectedIds(), ['a']);
  provider.setInstanceSelection({ monitorAll: true });
  assert.deepEqual(await selectedIds(), ['a', 'b']);
  provider.setInstanceSelection({ monitorAll: false, instanceUuids: [] });
  assert.deepEqual(await selectedIds(), []);
});

test('standard provider without a managed account ID stays on the explicit allowlist', () => {
  assert.throws(() => new AutoDLStandardProvider({ authorization: 'fixture' }), /allowlist/);
  assert.throws(() => createStandardProvider({}, { authorization: 'fixture', monitorAll: true }), /allowlist/);
  const provider = createStandardProvider({}, { authorization: 'fixture', monitorAll: true, instanceUuids: ['a'] });
  assert.equal(provider.isMonitored('a'), true);
  assert.equal(provider.isMonitored('b'), false);
});

test('a selection change after inventory was fetched prevents a stale power-on', async () => {
  const { provider, calls } = providerFixture();
  provider.setInstanceSelection({ monitorAll: true });
  const list = provider.listAvailability.bind(provider);
  provider.listAvailability = async () => {
    const targets = await list();
    assert.equal(targets[0].available, true);
    provider.setInstanceSelection({ monitorAll: true, excludedInstanceUuids: ['instance-1'] });
    return targets;
  };
  await assert.rejects(provider.startInstance('instance-1'), /允许列表/);
  assert.equal(calls.length, 2);
  assert.equal(calls.some(call => call.url.endsWith('/power_on')), false);
});

test('snapshot GPU names appear in selection and dashboard without changing inventory filters', async () => {
  const provider = new AutoDLStandardProvider({
    accountType: 'main', authorization: 'fixture', instanceUuids: ['selected'],
    fetchImpl: async (url, options) => {
      if (url.endsWith('/instance')) return ok({ code: 'Success', data: { list: [
        { uuid: 'selected', status: 'shutdown', machine_id: 'own', region_sign: 'west-B', snapshot_gpu_alias_name: ' RTX 3080 Ti ', req_gpu_amount: 2 },
        { uuid: 'active', status: 'running', snapshot_gpu_alias_name: 'RTX 3080' },
        { uuid: 'other', status: 'running', snapshot_gpu_alias_name: '  ' }
      ] } });
      assert.deepEqual(JSON.parse(options.body).gpu_type_name, []);
      return ok({ code: 'Success', data: { list: [{ machine_id: 'own', gpu_idle_num: 2 }] } });
    }
  });
  const choices = await provider.listSelectableInstances();
  assert.deepEqual(choices.map(item => item.model), ['RTX 3080 Ti', 'RTX 3080', 'GPU']);
  const { targets, unmonitoredInstances } = await provider.listDashboard();
  assert.equal(targets[0].model, 'RTX 3080 Ti');
  assert.equal(targets[0].gpuAmount, 2);
  assert.equal(targets[0].available, true);
  assert.equal(unmonitoredInstances[0].model, 'RTX 3080');
});

test('standard instance checks only its original machine when stopped', async () => {
  const { provider, calls } = providerFixture();
  const targets = await provider.listAvailability();
  assert.equal(targets[0].available, true);
  assert.equal(targets[0].availabilityLabel, '原机器空闲 1 卡');
  assert.equal(calls[1].body.gpu_type_name[0], 'RTX 5090');
  assert.deepEqual(calls[1].body.region_sign_list, ['west-B', 'west-C']);
});

test('same-filter instances share pages until all original machines are found, then power-on checks afresh', async () => {
  const west = ['west-B', 'west-C'];
  const instances = [
    stopped('last', { region_sign_list: west }),
    stopped('first', { region_sign_list: [...west].reverse() }),
    stopped('same-machine', { region_sign_list: west, machine_id: 'first' }),
    stopped('excluded', { region_sign_list: west }),
    stopped('running', { region_sign_list: west, status: 'running' })
  ];
  let idle = 2;
  const { provider, queries, starts } = inventoryFixture(instances, ({ page_index }) =>
    page(page_index === 1
      ? [{ machine_id: 'other', gpu_idle_num: 8 }, { machine_id: 'first', gpu_idle_num: 0 }]
      : [{ machine_id: 'last', gpu_idle_num: idle }], { max_page: 50 }));
  provider.setInstanceSelection({ monitorAll: true, excludedInstanceUuids: ['excluded'] });
  const snapshot = await provider.listDashboard();
  assert.deepEqual(queries.map(query => query.page_index), [1, 2]);
  assert.deepEqual(snapshot.targets.map(item => [item.id, item.available, item.instanceOrder]), [
    ['last', true, 0], ['first', false, 1], ['same-machine', false, 2], ['running', false, 4]
  ]);
  assert.equal(snapshot.targets[0].availabilityLabel, '原机器空闲 2 卡');
  assert.equal(snapshot.unmonitoredInstances[0].id, 'excluded');
  idle = 0;
  await assert.rejects(provider.startInstance('last'), /没有足够空闲 GPU/);
  assert.deepEqual(queries.map(query => query.page_index), [1, 2, 1, 2]);
  assert.deepEqual(starts, []);
});

test('inventory honors totals, server page sizes and the no-metadata full-page fallback', async () => {
  for (const meta of [{ result_total: 2 }, { total_count: 2 }, { total: 2 }, { page_size: 1 }, {}]) {
    const { provider, queries } = inventoryFixture([stopped('mine')], ({ page_index, page_size }) => {
      const size = Object.keys(meta).length ? 1 : page_size;
      return page(page_index === 1
        ? Array.from({ length: size }, (_, i) => ({ machine_id: 'other-' + i, gpu_idle_num: 1 }))
        : [{ machine_id: 'mine', gpu_idle_num: '1' }], meta);
    });
    assert.equal((await provider.listAvailability())[0].available, true);
    assert.deepEqual(queries.map(query => query.page_index), [1, 2]);
  }
});

test('single-host capacity checks distinguish exhausted inventory from a matched host with zero free cards', async () => {
  const { provider, queries } = inventoryFixture([], ({ page_index }) =>
    page([{ machine_id: 'host-' + page_index, gpu_idle_num: 0 }], { result_total: 2, page_size: 1 }));
  const inspect = id => provider.machineHasCapacity(provider.details(stopped(id)));
  assert.deepEqual(await inspect('other'), { available: false, idle: 0, found: false });
  assert.deepEqual(await inspect('host-2'), { available: false, idle: 0, found: true });
  assert.deepEqual(queries.map(query => query.page_index), [1, 2, 1, 2]);
});

test('inventory groups separate distinct region, model and GPU amount with at most three concurrent requests', async () => {
  const instances = [
    stopped('base'), stopped('two', { req_gpu_amount: 2 }), stopped('other-model', { gpu_type_name: 'RTX 4090' }),
    stopped('other-region', { region_sign: 'east-A' }), stopped('no-model', { gpu_type_name: '' })
  ];
  let active = 0, peak = 0;
  const { provider, queries } = inventoryFixture(instances, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return page(instances.map(row => ({ machine_id: row.machine_id, gpu_idle_num: 1 })));
  });
  const targets = await provider.listAvailability();
  assert.equal(peak, 3);
  assert.deepEqual(queries.map(query => [query.region_sign_list[0], query.gpu_type_name[0], query.gpu_idle_num]), [
    ['west-B', 'RTX 5090', 1], ['west-B', 'RTX 5090', 2], ['west-B', 'RTX 4090', 1],
    ['east-A', 'RTX 5090', 1], ['west-B', undefined, 1]
  ]);
  assert.deepEqual(targets.map(item => item.available), [true, false, true, true, true]);
});

test('incomplete, repeated or malformed inventory cannot approve a partial match or paginate forever', async () => {
  for (const [response, expected] of [
    [() => page([], { max_page: 3 }), /分页异常/],
    [() => page([{ machine_id: 'first', gpu_idle_num: 2 }], { max_page: 3 }), /分页异常/],
    [() => page(null), /库存格式异常/],
    [() => page([{ machine_id: 'second', gpu_idle_num: 1.5 }]), /空闲卡数异常/],
    [() => page([{ machine_id: 'second', gpu_idle_num: true }]), /空闲卡数异常/],
    [index => page([{ machine_id: 'other-' + index }], { max_page: 99999 }), /超出上限/]
  ]) {
    const { provider, queries, starts } = inventoryFixture([stopped('first'), stopped('second')], ({ page_index }) =>
      page_index === 1 ? page([{ machine_id: 'first', gpu_idle_num: 2 }], { max_page: 3 }) : response(page_index));
    await assert.rejects(provider.startInstance('first'), expected);
    assert.ok(queries.length <= 100);
    assert.deepEqual(starts, []);
  }
});

test('an aborted inventory ignores late successful results and stops pagination and queued work', async () => {
  const abort = new AbortController();
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const signals = [];
  const instances = ['a', 'b', 'c', 'd'].map(id => stopped(id, { region_sign: id }));
  const { provider, queries } = inventoryFixture(instances, async (_, signal) => {
    signals.push(signal);
    if (signals.length === 3) {
      abort.abort();
      release();
    }
    await waiting;
    return page([{ machine_id: 'a', gpu_idle_num: 2 }], { max_page: 5 });
  });
  await assert.rejects(provider.listAvailability(abort.signal), { name: 'AbortError' });
  assert.equal(queries.length, 3);
  assert.ok(signals.every(signal => signal.aborted));
});

test('expired login aborts other inventory requests without returning a partial dashboard', async () => {
  const signals = [];
  const { provider } = inventoryFixture([stopped('a'), stopped('b', { region_sign: 'east-A' })], (_, signal) => {
    signals.push(signal);
    if (signals.length === 1) return ok({ code: 'LoginTimeout', msg: 'private' });
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(page([])), { once: true }));
  });
  await assert.rejects(provider.listDashboard(), { code: 'AUTODL_LOGIN_EXPIRED' });
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
});

test('only explicit AutoDL login failures are marked expired; errors never echo private text', async () => {
  const { provider } = providerFixture();
  for (const [fetch, expired] of [
    [async () => ({ ok: false, status: 401, json: async () => { throw new Error('private'); } }), true],
    [async () => ok({ code: 'TOKEN_EXPIRED', msg: 'private' }), true],
    [async () => ok({ code: 'Error', msg: '登录超时，请重新登录 private' }), true],
    [async () => ok({ code: 'Error', message: '登录状态已失效 private' }), true],
    [async () => ok({ code: 'Error', msg: 'session has expired private' }), true],
    [async () => ok({ code: 'Forbidden', msg: '无当前资源访问权限 private' }), false],
    [async () => ({ ...ok({ code: 'Error', msg: 'private' }), ok: false, status: 403 }), false],
    [async () => ok({ code: 'Error', msg: '网络超时 private' }), false],
    [async () => { throw new Error('Network failed: private'); }, false]
  ]) {
    provider.fetch = fetch;
    await assert.rejects(provider.listDashboard(), error => {
      assert.equal(error.code === 'AUTODL_LOGIN_EXPIRED', expired);
      assert.doesNotMatch(error.message, /private|web-token|test-session/);
      return true;
    });
  }
});

test('running standard instance does not query market inventory', async () => {
  const { provider, calls } = providerFixture({ status: 'running' });
  const targets = await provider.listAvailability();
  assert.equal(targets[0].available, false);
  assert.equal(targets[0].availabilityLabel, '运行中');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.authorization, 'web-token');
  assert.equal(calls[0].options.headers.cookie, 'session=test-session');
  assert.equal(calls[0].options.headers.origin, 'https://www.autodl.com');
});

test('shutdown standard instance checks inventory like stopped', async () => {
  const { provider, calls } = providerFixture({ status: 'shutdown', idle: 1 });
  const targets = await provider.listAvailability();
  assert.equal(targets[0].available, true);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/api\/v1\/sub_user\/user\/machine\/list$/);
  assert.equal(calls[1].body.charge_type, 'payg');
  assert.deepEqual(calls[1].body.machine_tag_name, []);
});

test('shutdown inventory lookup can match the original machine without a GPU model field', async () => {
  const { provider, calls } = providerFixture({ status: 'shutdown', idle: 1 });
  provider.overrides['instance-1'] = { regionSigns: ['west-B'], price: 3.2 };
  const targets = await provider.listAvailability();
  assert.equal(targets[0].available, true);
  assert.deepEqual(calls[1].body.gpu_type_name, []);
  assert.equal(targets[0].machineId, 'machine-22');
});

test('sub-user instance endpoint is the standard compatibility default', () => {
  const provider = new AutoDLStandardProvider({
    authorization: 'web-token',
    instanceUuids: ['instance-1'],
    fetchImpl: async () => ok({ code: 'Success', data: { list: [] } })
  });
  assert.equal(provider.instanceListPath, '/api/v1/sub_user/instance');
});

test('account inspection returns only safe instance selection fields', async () => {
  const { provider } = providerFixture({ status: 'running' });
  const instances = await provider.listSelectableInstances();
  assert.deepEqual(Object.keys(instances[0]).sort(), ['id', 'model', 'name', 'region', 'status']);
  assert.equal(instances[0].id, 'instance-1');
});

test('standard power-on rechecks capacity and uses GPU payload', async () => {
  const { provider, calls } = providerFixture();
  const result = await provider.startInstance('instance-1');
  assert.equal(result.requestId, 'request-1');
  assert.match(calls[2].url, /\/api\/v1\/sub_user\/instance\/power_on$/);
  assert.deepEqual(calls[2].body, { instance_uuid: 'instance-1', payload: 'gpu' });
});

test('main account uses its own routes, forwards AppVersion, and never falls back to a sub-account', async () => {
  const provider = createProvider({
    provider: 'autodl-standard',
    autoDlStandardAccountType: 'main',
    autoDlWebAuthorization: 'fixture-main-auth',
    autoDlWebAppVersion: 'v0.0.1',
    autoDlStandardInstanceUuids: ['main-1'],
    autoDlStandardInstanceListPath: '/legacy-sub-list',
    autoDlStandardPowerOnPath: '/legacy-sub-power-on'
  });
  const calls = [];
  provider.fetch = async (url, options) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    assert.equal(options.headers.appversion, 'v0.0.1');
    assert.equal(options.headers.cookie, undefined);
    if (pathname === '/api/v1/instance') {
      return ok({ code: 'Success', data: { list: [{ uuid: 'main-1', status: 'shutdown', machine_id: 'own', region_sign: 'west-B', req_gpu_amount: 2 }] } });
    }
    if (pathname === '/api/v1/user/machine/list') {
      return ok({ code: 'Success', data: { list: [{ machine_id: 'other', gpu_idle_num: 10 }, { machine_id: 'own', gpu_idle_num: 2 }] } });
    }
    if (pathname === '/api/v1/instance/power_on') {
      assert.deepEqual(JSON.parse(options.body), { instance_uuid: 'main-1' });
      return ok({ code: 'Success', request_id: 'mock-main-start' });
    }
    assert.fail(`unexpected route: ${pathname}`);
  };
  await assert.rejects(provider.startInstance('other-instance'), /允许列表/);
  assert.equal(calls.length, 0);
  assert.equal((await provider.startInstance('main-1')).requestId, 'mock-main-start');
  assert.deepEqual(calls, ['/api/v1/instance', '/api/v1/user/machine/list', '/api/v1/instance/power_on']);
});
