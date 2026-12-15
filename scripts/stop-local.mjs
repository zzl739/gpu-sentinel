import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const checkOnly = process.argv.includes('--check-only');
const address = 'http://127.0.0.1:8787/';

function powershell(command, extraEnv = {}) {
  return execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', command], {
      env: { ...process.env, ...extraEnv }, windowsHide: true, encoding: 'utf8', timeout: 15000
    }).trim();
}

async function stopLocal() {
  // Check the service before considering its PID. Never stop a process by port alone.
  const get = path => fetch(new URL(path, address), { redirect: 'error', signal: AbortSignal.timeout(2500) });
  const health = await get('api/health').catch(error => {
    if (error.cause?.code === 'ECONNREFUSED') return null;
    throw error;
  });
  if (!health) return '本机 GPU 哨兵未运行。';
  const page = await get('/');
  if (!health.ok || !(await health.json()).ok || !page.ok ||
      await page.text() !== readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')) {
    throw new Error('Service mismatch');
  }

  const result = powershell(String.raw`
    $ErrorActionPreference = 'Stop'
    $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8787 -State Listen
    $service = Get-Process -Id $listener.OwningProcess
    $null = $service.Handle
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$($service.Id)"
    $exe = [regex]::Escape($env:GPU_SENTINEL_NODE)
    if ($service.SessionId -ne (Get-Process -Id $PID).SessionId -or
        $service.Path -ne $env:GPU_SENTINEL_NODE -or
        $info.CommandLine -notmatch ('^"?' + $exe + '"?\s+--env-file=\.env\.local\s+src/server\.js$') -or
        $service.HasExited) { throw 'Unexpected listener' }
    if ($env:GPU_SENTINEL_ACTION -eq 'stop') {
      $service.Kill()
      if (-not $service.WaitForExit(5000)) { throw 'Stop timed out' }
    }
    $service.Id
  `, { GPU_SENTINEL_NODE: process.execPath, GPU_SENTINEL_ACTION: checkOnly ? 'check' : 'stop' });
  return checkOnly ? `已匹配本机 GPU 哨兵（PID ${result}），未停止。` : '已停止本机 GPU 哨兵。';
}

if (process.platform !== 'win32') throw new Error('This shortcut is for Windows only.');
const message = await stopLocal().catch(() => {
  process.exitCode = 1;
  return '无法确认或停止本机 GPU 哨兵，请检查 8787 端口和服务状态。';
});
console.log(message);
if (!checkOnly) {
  powershell("(New-Object -ComObject WScript.Shell).Popup($env:GPU_SENTINEL_MESSAGE, 3, 'GPU Sentinel', 0)",
    { GPU_SENTINEL_MESSAGE: message });
}
