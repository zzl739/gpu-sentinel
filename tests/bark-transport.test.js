import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import https from 'node:https';
import { loadConfig } from '../src/config.js';
import { postBarkWithFallback } from '../src/bark-transport.js';
import { Notifier } from '../src/notifier.js';

const proxy = 'http://127.0.0.1:18080/';
let proxySupported = false;
new https.Agent({ proxyEnv: { get HTTPS_PROXY() { proxySupported = true; return proxy; } } }).destroy();

test('Bark fallback is opt-in and only accepts local HTTP proxy endpoints', () => {
  assert.equal(loadConfig({}).barkFallbackProxy, '');
  assert.equal(loadConfig({ BARK_FALLBACK_PROXY: proxy }).barkFallbackProxy, proxy);
  for (const url of ['https://127.0.0.1:18080', 'http://remote.test:18080', 'http://token@127.0.0.1:18080',
    proxy + 'token', proxy + '?token', 'http://127.0.0.1:99999']) {
    assert.throws(() => loadConfig({ BARK_FALLBACK_PROXY: url }),
      error => error.message.includes('BARK_FALLBACK_PROXY') && !error.message.includes('token'));
  }
});

function scenario(...steps) {
  const routes = [], messages = [], waits = [];
  const controller = new AbortController();
  function request(url, options, respond) {
    routes.push(options.agent.options.proxyEnv?.HTTPS_PROXY || 'direct');
    assert.equal(url, 'https://api.day.app/push');
    assert.equal(options.rejectUnauthorized, true);
    const step = steps.shift();
    const req = new EventEmitter();
    req.destroy = error => {
      req.destroyed = true;
      req.emit('error', error);
      req.emit('close');
    };
    req.end = body => {
      messages.push(JSON.parse(body));
      if (step === 'lost') return req.destroy(Object.assign(new Error('secret'), { code: 'ECONNRESET' }));
      const res = Readable.from([JSON.stringify({ code: step === 'denied' ? 400 : 200 })]);
      res.statusCode = typeof step === 'number' ? step : 200;
      respond(res);
      req.emit('close');
    };
    queueMicrotask(() => {
      if (step === 'cancel') controller.abort();
      if (['timeout', 'cancel', 'badCert'].includes(step)) {
        const code = step === 'badCert' ? 'CERT_HAS_EXPIRED' : 'ETIMEDOUT';
        return req.destroy(Object.assign(new Error('secret'), { code }));
      }
      const socket = new EventEmitter();
      req.emit('socket', socket);
      socket.authorized = true;
      socket.emit('secureConnect');
    });
    return req;
  }
  const config = { barkDeviceKey: 'fixture', barkFallbackProxy: proxy };
  const notifier = new Notifier(config,
    (url, options) => postBarkWithFallback(url, options, config.barkFallbackProxy, request),
    async ms => { waits.push(ms); });
  return { routes, messages, notifier, waits, controller, signal: controller.signal };
}

test('Bark direct success never touches the configured proxy', async () => {
  const { notifier, routes, messages } = scenario(200);
  assert.equal((await notifier.sendTest()).succeeded, 1);
  assert.deepEqual(routes, ['direct']);
  assert.equal(messages.length, 1);
});

test('only one market POST after a direct connection timeout, or fail closed on old Node', async () => {
  const { notifier, routes, messages } = scenario('timeout', 200);
  const result = await notifier.sendMarketAvailability([{ model: 'GPU', idle: 1, price: 1 }]);
  if (!proxySupported) {
    assert.match(result.errors[0], /Node/);
    assert.deepEqual(routes, ['direct']);
    return;
  }
  assert.deepEqual(routes, ['direct', proxy]);
  assert.deepEqual(result, { attempted: 1, succeeded: 1, errors: [] });
  assert.equal(messages.length, 1);
  assert.match(messages[0].title, /市场可租/);
});

test('dual connection failure is bounded and private', async () => {
  const { notifier, routes, messages, waits } = scenario('timeout', 'timeout', 'timeout', 'timeout');
  const result = await notifier.sendTest();
  assert.equal(result.succeeded, 0);
  assert.doesNotMatch(result.errors[0], /secret|fixture/);
  assert.deepEqual(routes, proxySupported ? ['direct', proxy, 'direct', proxy] : ['direct']);
  assert.deepEqual(waits, proxySupported ? [2000] : []);
  assert.equal(messages.length, 0);
});

test('a direct-only connect failure gets exactly one delayed retry before submission', async () => {
  for (const second of [200, 'timeout']) {
    const { notifier, routes, messages, waits } = scenario('timeout', second);
    notifier.config.barkFallbackProxy = '';
    const result = await notifier.sendLoginExpired(undefined, ['bark']);
    assert.deepEqual(routes, ['direct', 'direct']);
    assert.deepEqual(waits, [2000]);
    assert.equal(result.attempted, 1);
    assert.deepEqual(result.succeededChannels, second === 200 ? ['bark'] : []);
    assert.equal(messages.length, second === 200 ? 1 : 0);
  }
});

test('direct and proxy both fail to connect, then one new round submits only once', { skip: !proxySupported }, async () => {
  const { notifier, routes, messages, waits } = scenario('timeout', 'timeout', 'timeout', 200);
  const result = await notifier.sendMarketAvailability([{ model: 'GPU', idle: 1, price: 1 }], undefined, ['bark']);
  assert.deepEqual(routes, ['direct', proxy, 'direct', proxy]);
  assert.deepEqual(waits, [2000]);
  assert.equal(messages.length, 1);
  assert.equal(result.attempted, 1);
  assert.deepEqual(result.succeededChannels, ['bark']);
});

test('pausing during the retry delay suppresses the second connection', async () => {
  const { notifier, routes, messages, controller, signal } = scenario('timeout', 200);
  notifier.config.barkFallbackProxy = '';
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  notifier.waitForRetry = (_ms, _value, options) => {
    release(options.signal);
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  };
  const pending = notifier.sendLoginExpired(signal, ['bark']);
  assert.equal(await waiting, signal);
  controller.abort(new Error('secret'));
  const result = await pending;
  assert.equal(result.succeeded, 0);
  assert.doesNotMatch(result.errors[0], /secret/);
  assert.deepEqual(routes, ['direct']);
  assert.equal(messages.length, 0);
});

test('a failed proxy response is never replayed, even after a retryable direct failure', { skip: !proxySupported }, async () => {
  for (const step of ['badCert', 'lost', 429, 500, 'denied']) {
    const { notifier, routes, messages, waits } = scenario('timeout', step);
    const result = await notifier.sendTest();
    assert.deepEqual(routes, ['direct', proxy]);
    assert.deepEqual(waits, []);
    assert.equal(result.succeeded, 0);
    assert.equal(messages.length, step === 'badCert' ? 0 : 1);
  }
});

test('a stalled proxy CONNECT cannot block later checks', { skip: !proxySupported }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const routes = [];
  const pending = postBarkWithFallback('https://api.day.app/push', {
    body: '{}', signal: new AbortController().signal
  }, proxy, (_url, options) => {
    const req = new EventEmitter();
    // No socket, no error event on destroy, even after the timeout.
    req.destroy = () => routes.push(options.agent.options.proxyEnv?.HTTPS_PROXY || 'direct');
    return req;
  });
  t.mock.timers.tick(4000);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(8000);
  await assert.rejects(pending, /本机代理/);
  assert.deepEqual(routes, ['direct', proxy]);
});

test('no retries for pause, certificate rejection, HTTP errors, lost responses or Bark rejection', async () => {
  for (const scenarioName of ['cancel', 'badCert', 302, 429, 500, 'lost', 'denied']) {
    const { notifier, routes, messages, signal } = scenario(scenarioName);
    const result = await notifier.sendAvailabilities([{ target: { price: 1 }, approvalUrl: 'https://example.test/' }], signal);
    assert.equal(result.succeeded, 0);
    assert.deepEqual(routes, ['direct']);
    assert.equal(messages.length, ['cancel', 'badCert'].includes(scenarioName) ? 0 : 1);
    assert.doesNotMatch(result.errors[0], /secret|fixture/);
  }
});
