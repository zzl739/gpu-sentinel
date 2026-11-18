import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

async function waitForServer(url) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return;
    } catch { /* Wait for the child process to listen. */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('test server did not start');
}

test('remote account management requires HTTPS and accepts an HttpOnly admin session', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sentinel-server-auth-'));
  const port = 19000 + (process.pid % 1000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_BASE_URL: baseUrl,
      GPU_PROVIDER: 'managed',
      APP_KEY: 'test-admin-key',
      ADMIN_PASSWORD: 'test-strong-admin-password',
      ADMIN_SESSION_SECRET: 'test-session-secret-that-is-at-least-32-characters',
      LOCAL_ADMIN_BYPASS: 'false',
      ACCOUNT_STORE_PATH: path.join(directory, 'accounts.json'),
      ACCOUNT_KEY_PATH: path.join(directory, 'master.key')
    },
    stdio: 'ignore',
    windowsHide: true
  });
  try {
    await waitForServer(baseUrl);
    const remoteHeaders = { 'x-forwarded-for': '203.0.113.10' };
    const insecure = await fetch(`${baseUrl}/api/autodl/accounts`, { headers: remoteHeaders });
    assert.equal(insecure.status, 426);
    const wrongKey = await fetch(`${baseUrl}/api/autodl/accounts`, { headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', 'x-app-key': 'wrong' } });
    assert.equal(wrongKey.status, 401);
    const dashboardWithoutLogin = await fetch(`${baseUrl}/api/dashboard`, { headers: { ...remoteHeaders, 'x-forwarded-proto': 'https' } });
    assert.equal(dashboardWithoutLogin.status, 401);
    const authorized = await fetch(`${baseUrl}/api/autodl/accounts`, { headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', 'x-app-key': 'test-admin-key' } });
    assert.equal(authorized.status, 200);
    assert.deepEqual((await authorized.json()).accounts, []);

    const insecureLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-strong-admin-password' })
    });
    assert.equal(insecureLogin.status, 426);

    const login = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-strong-admin-password' })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /gpu_admin=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Secure/);

    const sessionAuthorized = await fetch(`${baseUrl}/api/autodl/accounts`, {
      headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', cookie }
    });
    assert.equal(sessionAuthorized.status, 200);
    const dashboardAuthorized = await fetch(`${baseUrl}/api/dashboard`, {
      headers: { ...remoteHeaders, 'x-forwarded-proto': 'https', cookie }
    });
    assert.equal(dashboardAuthorized.status, 200);
  } finally {
    child.kill();
    if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 1000); });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
