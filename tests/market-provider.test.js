import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLStandardProvider } from '../src/providers.js';
import { rentalUrl } from '../src/market.js';

const typesPath = '/api/v1/machine/gpu_type';
const regionsPath = '/api/v1/region/list';
const models = ['RTX 5090', 'RTX 4090', 'H800', 'vGPU-32GB'];
const regions = [
  { region_name: '西北区', region_sign: 'west-A', visible: 'all', used_for: 'all' },
  { region_name: '西北区', region_sign: 'west-B' },
  { region_name: '华东区', region_sign: 'east-A' },
  { region_name: '隐藏区', region_sign: 'hidden', visible: 'internal' },
  { region_name: '专用区', region_sign: 'internal', used_for: 'internal' }
];
const stock = (model, idle) => ({ [model]: { idle_gpu_num: idle, total_gpu_num: 16 } });
const host = (id, fields = {}) => ({
  machine_id: id, gpu_name: 'RTX 5090', region_name: '西北区', region_sign: 'west-A',
  gpu_idle_num: 3, on_line: 2, health_status: 0, heart_status: 0, payg: true, ...fields
});

function fixture({ accountType = 'main', summary = [], pages = [] } = {}) {
  const calls = [];
  const prefix = accountType === 'sub' ? '/api/v1/sub_user' : '/api/v1';
  const provider = new AutoDLStandardProvider({
    accountType, marketOnly: true, authorization: 'fixture-auth',
    cookie: accountType === 'sub' ? 'fixture-cookie' : '', appVersion: 'fixture-version',
    fetchImpl: async (url, { method, headers, body }) => {
      const { pathname } = new URL(url);
      const payload = body && JSON.parse(body);
      calls.push({ pathname, payload });
      let data;
      if (pathname === typesPath || pathname === regionsPath) {
        assert.equal(method, 'GET');
        assert.equal(headers.authorization, undefined);
        assert.equal(headers.cookie, undefined);
        data = pathname === regionsPath ? regions :
          [...models, ' RTX 5090 ', 'CPU-close-HT', 'cpu_only', ' ', null].map(gpu_name => ({ gpu_name }));
      } else {
        assert.equal(method, 'POST');
        assert.equal(headers.authorization, 'fixture-auth');
        assert.equal(headers.cookie, accountType === 'sub' ? 'fixture-cookie' : undefined);
        assert.equal(headers.appversion, 'fixture-version');
        if (pathname === prefix + '/machine/region/gpu_type') {
          data = summary;
        } else {
          assert.equal(pathname, prefix + '/user/machine/list');
          data = pages[payload.page_index - 1];
          assert.ok(data, 'unexpected inventory page');
        }
      }
      return { ok: true, status: 200, json: async () => ({ code: 'Success', data }) };
    }
  });
  const scan = (settings = {}, signal = new AbortController().signal) =>
    provider.market.scan({ enabled: true, all: true, models: [], ...settings }, signal);
  return { provider, calls, scan };
}

test('market catalog caches concurrent public lookups and deduplicates GPU names and visible regions', async () => {
  const { provider, calls } = fixture();
  const directory = { models, regions: ['西北区', '华东区'] };
  const market = provider.market;
  assert.deepEqual(await Promise.all([market.catalog(), market.catalog()]), [directory, directory]);
  assert.deepEqual(await market.catalog(), directory);
  assert.deepEqual(calls.map(call => call.pathname).sort(), [typesPath, regionsPath].sort());
});

for (const accountType of ['main', 'sub']) {
  test(`market ${accountType} routes merge matching subregions and return only safe, orderable hosts`, async () => {
    const { provider, calls, scan } = fixture({
      accountType,
      summary: [stock('RTX 5090', 9), stock('H800', 1), stock('CPU-close-HT', 10)],
      pages: [{ list: [
        host('first', { machine_alias: '甲', gpu_order_num: 2, payg_price: 2780, ssh_password: 'private' }),
        host('second', { machine_name: '乙', region_sign: 'west-B', gpu_order_num: 9, token: 'private' }),
        host('other-zone', { region_sign: 'east-A' }),
        host('other-region', { region_name: '华东区' }),
        host('other-model', { gpu_name: 'H800' }),
        host('cpu', { gpu_name: 'CPU-close-HT' })
      ] }]
    });
    const result = await scan({ region: '西北区', all: false, models: ['RTX 5090'] });
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[2].payload, { region_sign_list: ['west-A', 'west-B'] });
    const inventory = calls[3].payload;
    assert.deepEqual(inventory.region_sign_list, ['west-A', 'west-B']);
    assert.deepEqual(inventory.gpu_type_name, ['RTX 5090']);
    assert.equal(inventory.gpu_idle_num, 1);
    assert.equal(inventory.charge_type, 'payg');
    assert.deepEqual(result, {
      counts: [{ model: 'RTX 5090', idle: 9, total: 16 }],
      machines: [
        { machineId: 'first', name: '甲', model: 'RTX 5090', region: '西北区', idle: 2, price: 2.78,
          regionSign: 'west-A', rentalUrl: 'https://www.autodl.com/create/west-A/first/1/payg' },
        { machineId: 'second', name: '乙', model: 'RTX 5090', region: '西北区', idle: 3, price: null,
          regionSign: 'west-B', rentalUrl: 'https://www.autodl.com/create/west-B/second/1/payg' }
      ]
    });
    await assert.rejects(provider.startInstance('first'), /允许列表/);
    assert.equal(calls.length, 4);
  });
}

test('rental links require unambiguous region and machine ids and ignore upstream URLs', async () => {
  const machine = { machineId: 'host_42', regionSign: 'west-B', idle: 8 };
  assert.equal(rentalUrl(machine), 'https://www.autodl.com/create/west-B/host_42/1/payg');
  for (const part of [null, undefined, '', '..', '../host', 'a?b', 'a#b', 'a%2fb', 'a/b', '西北区']) {
    assert.equal(rentalUrl({ ...machine, machineId: part }), '');
    assert.equal(rentalUrl({ ...machine, regionSign: part }), '');
  }
  const { scan } = fixture({
    summary: [stock('RTX 5090', 3)],
    pages: [{ list: [host('missing', { region_sign: undefined, rentalUrl: 'https://other.example/' })] }]
  });
  const { machines } = await scan();
  assert.equal(machines[0].rentalUrl, '');
});

test('zero selected stock skips host requests even when other models are available', async () => {
  const { calls, scan } = fixture({ summary: [stock('RTX 5090', 0), stock('H800', 5)] });
  assert.deepEqual(await scan({ all: false, models: ['RTX 5090'] }), {
    counts: [{ model: 'RTX 5090', idle: 0, total: 16 }], machines: []
  });
  assert.equal(calls.length, 3);
});

test('all-model market scan pages through distinct machines and omits CPU and empty models from inventory', async () => {
  const { calls, scan } = fixture({
    summary: [stock('RTX 5090', 8), stock('CPU-close-HT', 5), stock('RTX 4090', 0), stock('H800', 1)],
    pages: [
      { list: [host('west'), host('repeat')], result_total: 4, page_size: 2 },
      { list: [host('repeat'), host('east', {
        gpu_name: null, gpu_type_name: 'H800', region_name: '华东区', region_sign: 'east-A', gpu_idle_num: 1
      })], result_total: 4, page_size: 2 }
    ]
  });
  const { counts, machines } = await scan();
  assert.deepEqual(counts.map(item => item.model), ['RTX 5090', 'RTX 4090', 'H800']);
  assert.deepEqual(calls.slice(3).map(call => call.payload.page_index), [1, 2]);
  for (const { payload } of calls.slice(3)) {
    assert.deepEqual(payload.gpu_type_name, ['RTX 5090', 'H800']);
    assert.deepEqual(payload.region_sign_list, ['west-A', 'west-B', 'east-A']);
  }
  assert.deepEqual(machines.map(row => [row.machineId, row.model, row.region, row.idle]), [
    ['west', 'RTX 5090', '西北区', 3], ['repeat', 'RTX 5090', '西北区', 3], ['east', 'H800', '华东区', 1]
  ]);
});

test('market filters unavailable hosts even when aggregate inventory is positive', async () => {
  const unavailable = [
    { on_line: 1 }, { health_status: 1 }, { heart_status: 1 }, { payg: false }, { payg: 0 },
    { binding_instance_num: 4, max_instance_num: 4 }, { gpu_order_num: 0 }, { gpu_idle_num: 0 },
    { gpu_idle_num: 1.5 }, { gpu_order_num: 'invalid' }, { machine_id: '' }
  ];
  const { scan } = fixture({
    summary: [stock('RTX 5090', 12)],
    pages: [{ list: unavailable.map((fields, index) => host(String(index), fields)) }]
  });
  assert.deepEqual((await scan()).machines, []);
});

test('unknown regions and cancelled scans do not broaden the market search', async () => {
  const { scan, calls } = fixture();
  await assert.rejects(scan({ region: '未开放区' }), /地区/);
  await assert.rejects(scan({}, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls.length, 2);
});
