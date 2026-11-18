import test from 'node:test';
import assert from 'node:assert/strict';
import { Notifier } from '../src/notifier.js';

function response({ ok = true, status = 200, payload = { code: 0 } } = {}) {
  return { ok, status, async json() { return payload; } };
}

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
  assert.match(result.errors[0], /invalid key/);
});
