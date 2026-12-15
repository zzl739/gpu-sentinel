import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLStandardProvider, createProvider } from '../src/providers.js';
import { Monitor } from '../src/monitor.js';

function ok(data) { return { ok: true, status: 200, async json() { return data; } }; }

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
  assert.doesNotMatch(JSON.stringify(snapshot.unmonitoredInstances), /private|not-selected|available/);
  assert.deepEqual(snapshot.approvals.map(item => item.targetId), ['selected']);
  assert.deepEqual(notifications, ['selected']);
  await assert.rejects(provider.startInstance('other'), /允许列表/);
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
