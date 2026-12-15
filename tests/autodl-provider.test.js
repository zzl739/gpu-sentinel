import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLProProvider, ManagedProvider } from '../src/providers.js';

function response(data) {
  return { ok: true, status: 200, async json() { return data; } };
}

test('managed provider starts empty until a saved account is activated', async () => {
  const provider = new ManagedProvider();
  assert.deepEqual(await provider.listAvailability(), []);
  await assert.rejects(() => provider.startInstance(), /AutoDL/);
});

test('AutoDL Pro maps stopped instances to manually startable targets', async () => {
  const calls = [];
  const provider = new AutoDLProProvider({
    token: 'test-token',
    instanceUuids: ['pro-test'],
    overrides: { 'pro-test': { price: 1.88, model: 'RTX 4090D' } },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ code: 'Success', data: { list: [{ uuid: 'pro-test', name: 'train', region_name: '重庆A区', status: 'stopped', gpu_spec_uuid: '4090D' }], max_page: 1 } });
    }
  });
  const targets = await provider.listAvailability();
  assert.equal(targets.length, 1);
  assert.equal(targets[0].available, true);
  assert.equal(targets[0].availabilityLabel, '可确认开机');
  assert.equal(targets[0].price, 1.88);
  assert.equal(calls[0].options.headers.authorization, 'test-token');
});

test('AutoDL Pro keeps unselected instances visible but not startable', async () => {
  const provider = new AutoDLProProvider({
    token: 'test-token', instanceUuids: ['selected'],
    fetchImpl: async () => response({ code: 'Success', data: { list: [
      { uuid: 'selected', status: 'running' }, { uuid: 'other', status: 'stopped' }
    ], max_page: 1 } })
  });
  const { targets, unmonitoredInstances } = await provider.listDashboard();
  assert.deepEqual(targets.map(item => item.id), ['selected']);
  assert.deepEqual(unmonitoredInstances.map(item => [item.id, item.instanceStatus]), [['other', 'stopped']]);
  assert.equal(unmonitoredInstances[0].available, undefined);
});

test('AutoDL Pro power-on rechecks state and calls official endpoint', async () => {
  const calls = [];
  const provider = new AutoDLProProvider({
    token: 'test-token',
    instanceUuids: ['pro-test'],
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      if (url.endsWith('/list')) return response({ code: 'Success', data: { list: [{ uuid: 'pro-test', status: 'stopped', gpu_spec_uuid: '4090D' }], max_page: 1 } });
      return response({ code: 'Success', data: null, request_id: 'req-1' });
    }
  });
  const result = await provider.startInstance('pro-test');
  assert.equal(result.requestId, 'req-1');
  assert.equal(calls[1].url.endsWith('/api/v1/dev/instance/pro/power_on'), true);
  assert.deepEqual(calls[1].body, { instance_uuid: 'pro-test', payload: 'gpu' });
});
