import test from 'node:test';
import assert from 'node:assert/strict';
import { AdminAuth } from '../src/admin-auth.js';

test('admin session is signed, expires, and rejects tampering', () => {
  let now = 1_000;
  const auth = new AdminAuth({
    password: 'a-strong-test-password',
    sessionSecret: 'a-session-secret-that-is-at-least-32-characters',
    ttlMs: 5_000,
    clock: () => now
  });
  const session = auth.login('a-strong-test-password', '127.0.0.1');
  assert.equal(auth.verify(session.token), true);
  assert.equal(auth.verify(`${session.token}x`), false);
  now = 6_001;
  assert.equal(auth.verify(session.token), false);
});

test('admin login rate limits repeated password failures', () => {
  const auth = new AdminAuth({
    password: 'a-strong-test-password',
    sessionSecret: 'a-session-secret-that-is-at-least-32-characters',
    maxFailures: 2
  });
  assert.throws(() => auth.login('wrong', '198.51.100.2'), { statusCode: 401 });
  assert.throws(() => auth.login('wrong', '198.51.100.2'), { statusCode: 401 });
  assert.throws(() => auth.login('a-strong-test-password', '198.51.100.2'), { statusCode: 429 });
});

test('admin auth reports incomplete production configuration', () => {
  const auth = new AdminAuth({ password: 'short', sessionSecret: 'short' });
  assert.equal(auth.configured, false);
  assert.throws(() => auth.login('short'), { statusCode: 503 });
});
