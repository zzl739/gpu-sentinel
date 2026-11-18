import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLStandardProvider } from '../src/providers.js';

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
