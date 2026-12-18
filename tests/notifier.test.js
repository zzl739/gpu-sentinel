import test from 'node:test';
import assert from 'node:assert/strict';
import { Notifier } from '../src/notifier.js';
import { BarkConnectError } from '../src/bark-transport.js';

function response({ ok = true, status = 200, payload = { code: 0 } } = {}) {
  return { ok, status, async json() { return payload; } };
}

const allChannels = {
  serverChanSendKey: 'fixture-server', barkDeviceKey: 'fixture-device',
  webhookUrl: 'https://hooks.example.test/events'
};

test('requested channels restrict configured routes, including single and grouped notifications', async () => {
  const calls = [];
  const notifier = new Notifier(allChannels, async (url, { body }) => {
    calls.push({ url, body });
    return response({ payload: { code: url.includes('api.day.app') ? 200 : 0 } });
  });
  const item = {
    target: { id: 'fixture', model: 'GPU', name: 'Example', price: 1, notifications: 'private' },
    approvalUrl: 'https://example.test/approve/fixture', channels: ['private'], raw: 'private'
  };
  const host = { machineId: 'host', model: 'GPU', idle: 1, price: 2, channels: ['private'] };
  const empty = { attempted: 0, succeeded: 0, errors: [], succeededChannels: [] };
  assert.deepEqual(await notifier.sendAvailabilities([item], undefined, []), empty);
  assert.deepEqual(await notifier.sendAvailabilities([item, item], undefined, []), empty);
  assert.deepEqual(await notifier.sendMarketAvailability([host], undefined, []), empty);
  assert.deepEqual(await notifier.sendLoginExpired(undefined, []), empty);
  assert.deepEqual(await notifier.sendLoginExpired(AbortSignal.abort(), ['bark']), empty);
  assert.equal(calls.length, 0);
  const result = await notifier.sendAvailabilities([item], undefined, ['serverChan', 'serverChan']);
  assert.deepEqual(result, { attempted: 1, succeeded: 1, errors: [], succeededChannels: ['serverChan'] });
  assert.match(calls[0].url, /sctapi/);
  await notifier.sendAvailabilities([item], undefined, ['webhook']);
  await notifier.sendAvailabilities([item, item], undefined, ['webhook']);
  await notifier.sendMarketAvailability([host], undefined, ['webhook']);
  assert.equal(calls.length, 4);
  for (const { url, body } of calls.slice(1)) {
    assert.equal(url, allChannels.webhookUrl);
    assert.doesNotMatch(body, /private|notifications|channels|raw/);
  }
  assert.equal(JSON.parse(calls[1].body).approvalUrl, item.approvalUrl);
  assert.equal(JSON.parse(calls[2].body).items.length, 2);
  assert.equal(JSON.parse(calls[3].body).event, 'market.available');
  const limited = new Notifier({ ...allChannels, notificationChannels: ['bark'] }, notifier.fetch);
  assert.deepEqual(await limited.sendLoginExpired(undefined, ['webhook', 'serverChan']), empty);
  assert.equal(calls.length, 4);
});

test('login expiry only sends a generic instruction with no account information or links', async () => {
  const calls = [];
  const notifier = new Notifier({ ...allChannels, publicBaseUrl: 'https://private.example.test' }, async (url, { body }) => {
    calls.push({ url, body });
    return response({ payload: { code: url.includes('api.day.app') ? 200 : 0 } });
  });
  assert.deepEqual(await notifier.sendLoginExpired(), { attempted: 3, succeeded: 3, errors: [] });
  const webhook = JSON.parse(calls.find(call => call.url === allChannels.webhookUrl).body);
  const bark = JSON.parse(calls.find(call => call.url.includes('api.day.app')).body);
  const serverChan = calls.find(call => call.url.includes('sctapi')).body;
  assert.deepEqual(Object.keys(webhook).sort(), ['description', 'event', 'title']);
  assert.equal(webhook.event, 'autodl.login_expired');
  assert.match(webhook.title, /登录已过期/);
  assert.match(webhook.description, /更新登录/);
  assert.doesNotMatch(JSON.stringify(webhook), /fixture|private|https?:|approve|cookie|authorization/i);
  assert.equal(bark.url, undefined);
  assert.equal(bark.title, webhook.title);
  assert.equal(bark.body, webhook.description);
  assert.equal(serverChan.get('title'), webhook.title);
  assert.equal(serverChan.get('desp'), webhook.description);
});

test('Bark retries do not replay other channels, and partial success lists only accepted routes', async () => {
  const calls = [], waits = [];
  const notifier = new Notifier(allChannels, async url => {
    calls.push(url);
    if (url.includes('api.day.app')) {
      if (calls.filter(value => value === url).length === 1) throw new BarkConnectError('fixture');
      return response({ payload: { code: 200 } });
    }
    if (url.includes('sctapi')) throw new Error('private');
    return response();
  }, async ms => { waits.push(ms); });
  const result = await notifier.sendLoginExpired(undefined, ['bark', 'serverChan', 'webhook']);
  assert.equal(calls.length, 4);
  assert.deepEqual(waits, [2000]);
  assert.equal(result.attempted, 3);
  assert.equal(result.succeeded, 2);
  assert.deepEqual(result.succeededChannels.sort(), ['bark', 'webhook']);
  assert.equal(result.errors.length, 1);
  assert.doesNotMatch(result.errors[0], /private/);
});

test('ServerChan test notification validates successful business response', async () => {
  const calls = [];
  const notifier = new Notifier({ serverChanSendKey: 'test-key', webhookUrl: '' }, async (url, options) => {
    calls.push({ url, options });
    return response();
  });
  const result = await notifier.sendTest();
  assert.equal(result.succeeded, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sctapi\.ftqq\.com\/test-key\.send$/);
});

test('ServerChan nonzero response is reported as a failed notification', async () => {
  const notifier = new Notifier({ serverChanSendKey: 'test-key', webhookUrl: '' }, async () => response({ payload: { code: 40001, message: 'invalid key' } }));
  const result = await notifier.sendTest();
  assert.equal(result.succeeded, 0);
  assert.match(result.errors[0], /Server酱未确认/);
  assert.doesNotMatch(result.errors[0], /invalid key/);
});

test('notification failures omit private URLs and reject redirects', async () => {
  const notifier = new Notifier({ serverChanSendKey: 'fixture', webhookUrl: 'https://example.org/fixture' }, async (url, options) => {
    assert.equal(options.redirect, 'error');
    throw new Error(url);
  });
  const result = await notifier.sendTest();
  assert.equal(result.errors.length, 2);
  assert.doesNotMatch(result.errors.join(' '), /fixture/);
});

test('Bark-only selection sends a test without also using the saved ServerChan key', async () => {
  const calls = [];
  const notifier = new Notifier({
    barkDeviceKey: 'fake-device-key',
    serverChanSendKey: 'fake-serverchan-key',
    notificationChannels: ['bark']
  }, async (url, options) => {
    calls.push({ url, options });
    return response({ payload: { code: 200 } });
  });
  const result = await notifier.sendTest();
  assert.deepEqual(notifier.status(), { bark: true, serverChan: false, webhook: false });
  assert.deepEqual(result, { attempted: 1, succeeded: 1, errors: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.day.app/push');
  assert.equal(calls[0].options.redirect, 'error');
  const { device_key, title, body, url } = JSON.parse(calls[0].options.body);
  assert.equal(device_key, 'fake-device-key');
  assert.equal(title, 'GPU 哨兵测试通知');
  assert.match(body, /不会启动实例/);
  assert.equal(url, undefined);
});

test('Bark click action carries the HTTPS approval URL, but not a loopback URL', async () => {
  const sent = [];
  const notifier = new Notifier({ barkDeviceKey: 'fake-device-key', barkBaseUrl: 'https://bark.example.test/gateway/' }, async (url, options) => {
    assert.equal(url, 'https://bark.example.test/gateway/push');
    sent.push(JSON.parse(options.body));
    return response({ payload: { code: 200 } });
  });
  const target = { name: 'example', model: 'RTX 5090', region: 'test', price: 2.8 };
  await notifier.sendAvailability(target, 'http://127.0.0.1:8787/approve/demo');
  await notifier.sendAvailability(target, 'https://gpu.example.test/approve/demo');
  assert.equal(sent[0].url, undefined);
  assert.match(sent[0].body, /请在电脑上确认/);
  assert.doesNotMatch(sent[0].body, /127\.0\.0\.1|approve\/demo/);
  assert.equal(sent[1].url, 'https://gpu.example.test/approve/demo');
});

test('Bark rejects unsuccessful JSON responses without exposing the secret or response text', async () => {
  const notifier = new Notifier({ barkDeviceKey: 'fake-private-device-key' }, async () => {
    return response({ payload: { code: 400, message: 'fake-private-device-key' } });
  });
  const result = await notifier.sendTest();
  assert.equal(result.succeeded, 0);
  assert.match(result.errors[0], /Bark 未确认/);
  assert.doesNotMatch(result.errors[0], /fake-private-device-key/);
});

test('Bark does not send credentials to an insecure configured endpoint', async () => {
  let calls = 0;
  const notifier = new Notifier({ barkDeviceKey: 'fake-device-key', barkBaseUrl: 'http://bark.example.test' }, async () => { calls += 1; });
  const result = await notifier.sendTest();
  assert.equal(calls, 0);
  assert.equal(result.succeeded, 0);
  assert.match(result.errors[0], /HTTPS/);
});

test('a multi-target Bark summary sends only one request and opens the dashboard', async () => {
  const sent = [];
  const notifier = new Notifier({ barkDeviceKey: 'fixture' }, async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return response({ payload: { code: 200 } });
  });
  const items = ['one', 'two'].map((name) => ({
    target: { id: name, name, model: 'GPU', price: 2.8 },
    approvalUrl: `https://gpu.example.test/approve/${name}`
  }));
  assert.equal((await notifier.sendAvailabilities(items)).attempted, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /one.*\ntwo/);
  assert.equal(sent[0].url, 'https://gpu.example.test/');
});

test('market notifications merge hosts per channel with no instance approvals or raw upstream data', async () => {
  const calls = [];
  const notifier = new Notifier({
    barkDeviceKey: 'fixture', serverChanSendKey: 'fixture', webhookUrl: 'https://hooks.example.test/market'
  }, async (url, { body }) => {
    calls.push({ url, body });
    return response({ payload: { code: url.includes('api.day.app') ? 200 : 0 } });
  });
  const hosts = [
    { machineId: 'a', name: 'A机', region: '西北B区', model: 'RTX 5090', idle: 3, price: 2.8 },
    { machineId: 'b', name: 'B机', region: '北京A区', model: 'RTX 4090', idle: 1, price: null }
  ];
  const result = await notifier.sendMarketAvailability(hosts.map((host, index) => ({
    ...host, regionSign: index ? 'beijing-A' : 'west-B', rentalUrl: 'https://example.test/sensitive',
    password: 'sensitive', approvalUrl: 'https://example.test/approve/fixture', raw: { secret: 'sensitive' }
  })).reverse());
  assert.deepEqual(result, { attempted: 3, succeeded: 3, errors: [] });
  assert.equal(calls.length, 3);
  const bark = JSON.parse(calls.find(call => call.url.includes('api.day.app')).body);
  const serverChan = calls.find(call => call.url.includes('sctapi.ftqq.com')).body;
  const webhook = JSON.parse(calls.find(call => call.url.includes('hooks.example.test')).body);
  assert.match(bark.title, /市场可租.*2 台主机.*单机最多空闲 3 卡/);
  assert.equal(serverChan.get('title'), bark.title);
  assert.equal(webhook.title, bark.title);
  assert.equal(bark.url, 'https://www.autodl.com/create/west-B/a/1/payg');
  assert.ok(serverChan.get('desp').includes(`[打开首台主机的租用页](${bark.url})`));
  for (const text of [bark.body, serverChan.get('desp'), webhook.description]) {
    assert.match(text, /^点击直达 A机 的租用页（默认 1 卡）\s+RTX 5090/);
    assert.match(text, /RTX 5090.*西北B区\s+空闲 3 卡.*A机.*¥2\.80\/卡时/);
    assert.match(text, /RTX 4090.*北京A区\s+空闲 1 卡.*B机/);
    assert.match(text, /市场可租/);
    assert.match(text, /不可跨机相加/);
    assert.doesNotMatch(text, /开机|approve|sensitive|¥0\.00|null/);
  }
  assert.deepEqual(webhook, {
    event: 'market.available', title: bark.title, description: bark.body, marketUrl: bark.url,
    totalMachines: 2, totalIdle: 4, machines: [
      { ...hosts[0], rentalUrl: bark.url },
      { ...hosts[1], rentalUrl: 'https://www.autodl.com/create/beijing-A/b/1/payg' }
    ]
  });
});

test('market opens the first linkable host and keeps the maximum within the preview limit', async () => {
  const sent = [];
  const notifier = new Notifier({ barkDeviceKey: 'fixture' }, async (_url, { body }) => {
    sent.push(JSON.parse(body));
    return response({ payload: { code: 200 } });
  });
  const hosts = Array.from({ length: 10 }, (_, index) => ({
    machineId: String(index), name: `主机${index}`, region: `地区${index}`, model: 'RTX 5090', idle: 1, price: null
  }));
  hosts[0].idle = 8;
  hosts[1].region = hosts[0].region;
  hosts[1].regionSign = 'west-B';
  await notifier.sendMarketAvailability(hosts);
  assert.equal(sent[0].url, 'https://www.autodl.com/create/west-B/1/1/payg');
  assert.match(sent[0].body, /^点击直达 主机1 .*\nRTX 5090 · 地区0\n空闲 1 卡 · 主机1\n空闲 8 卡 · 主机0/);
  assert.equal(sent[0].body.match(/空闲 \d+ 卡/g).length, 8);
  assert.match(sent[0].body, /另有 2 台主机/);

  await notifier.sendMarketAvailability([{ ...hosts[1], regionSign: '../wrong', rentalUrl: 'https://example.test/sensitive' }]);
  assert.equal(sent[1].url, 'https://www.autodl.com/market/list');
  assert.doesNotMatch(sent[1].body, /直达|sensitive/);
});

test('market preview bounds large groups, retains another region and respects the channel selection', async () => {
  const sent = [];
  const notifier = new Notifier({
    barkDeviceKey: 'fixture', serverChanSendKey: 'fixture', notificationChannels: ['bark']
  }, async (url, { body }) => {
    assert.equal(url, 'https://api.day.app/push');
    sent.push(JSON.parse(body));
    return response({ payload: { code: 200 } });
  });
  const hosts = Array.from({ length: 50 }, (_, i) => ({
    machineId: String(i), name: 'A'.repeat(500), region: '北京A区', model: 'RTX 5090', idle: 3, price: 3.2
  }));
  hosts[49].name = 'A机';
  hosts[49].idle = 8;
  hosts.push({ machineId: 'last', name: 'B机', region: '西北B区', model: 'RTX 5090', idle: 2, price: null });
  assert.equal((await notifier.sendMarketAvailability([])).attempted, 0);
  assert.equal((await notifier.sendMarketAvailability(hosts)).succeeded, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://www.autodl.com/market/list');
  assert.match(sent[0].title, /51 台主机.*单机最多空闲 8 卡/);
  assert.match(sent[0].body, /空闲 8 卡.*A机/);
  assert.match(sent[0].body, /西北B区\s+空闲 2 卡.*B机/);
  assert.match(sent[0].body, /另有 43 台主机/);
  assert.equal(sent[0].body.match(/北京A区/g).length, 1);
  assert.ok(sent[0].body.length < 1000);
});
