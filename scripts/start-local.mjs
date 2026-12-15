import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { access, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const project = fileURLToPath(new URL('../', import.meta.url));
const address = 'http://127.0.0.1:8787/';
const launchPipe = String.raw`\\.\pipe\gpu-sentinel-launch-8787`;
const noBrowser = process.argv.includes('--no-browser');

async function isGpuSentinel() {
  try {
    const health = await fetch(new URL('api/health', address), { signal: AbortSignal.timeout(1000) });
    if (!health.ok || (await health.json()).ok !== true) return false;
    const page = await fetch(address, { signal: AbortSignal.timeout(1000) });
    return page.ok && (await page.text()).includes('id="accountBinding"');
  } catch {
    return false;
  }
}

async function waitForServer() {
  const end = Date.now() + 12_000;
  do {
    if (await isGpuSentinel()) return;
    await delay(300);
  } while (Date.now() < end);
  throw new Error('GPU Sentinel did not respond at 127.0.0.1:8787. Check .env.local or whether the port is occupied.');
}

function lockLaunch() {
  return new Promise((resolve, reject) => {
    const lock = createServer((socket) => { socket.destroy(); });
    lock.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(null);
      else reject(error);
    });
    lock.listen(launchPipe, () => resolve(lock));
  });
}

function startDetached(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, windowsHide: true, stdio: 'ignore', ...options });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function startLocal() {
  if (process.platform !== 'win32') throw new Error('This desktop launcher is for Windows.');
  if (await isGpuSentinel()) return;
  const lock = await lockLaunch();
  if (!lock) return waitForServer();
  try {
    if (await isGpuSentinel()) return;
    try { await access(join(project, '.env.local')); }
    catch { throw new Error('Missing .env.local in the GPU Sentinel project.'); }
    await startDetached(process.execPath, ['--env-file=.env.local', 'src/server.js'], {
      cwd: project,
      env: { ...process.env, HOST: '127.0.0.1', PORT: '8787' }
    });
    await waitForServer();
  } finally {
    lock.close();
  }
}

try {
  await startLocal();
  if (noBrowser) console.log(`GPU Sentinel ready at ${address}`);
  else await startDetached(join(process.env.SystemRoot, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', address]);
} catch (error) {
  const message = error.message;
  console.error(message);
  await appendFile(join(project, 'gpu-sentinel-start.log'), `${new Date().toISOString()} ${message}\n`).catch(() => {});
  process.exitCode = 1;
}
