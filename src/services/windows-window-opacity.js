const { execFile } = require('child_process');
const { parseWindowsNetstatPids } = require('./chrome-launcher');

function normalizeAlpha(alpha) {
  const n = Number(alpha);
  if (!Number.isInteger(n) || n < 0 || n > 255) {
    throw new Error('browser_window_opacity_invalid_alpha');
  }
  return n;
}

function parseEndpointPort(endpoint) {
  const raw = String(endpoint || '').trim();
  if (!raw) throw new Error('browser_window_opacity_invalid_endpoint');
  let url;
  try {
    url = new URL(raw.includes('://') ? raw : `http://${raw}`);
  } catch (_) {
    throw new Error('browser_window_opacity_invalid_endpoint');
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error('browser_window_opacity_invalid_endpoint');
  }
  return port;
}

function execFileText(execFileImpl, file, args, options) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        return reject(error);
      }
      resolve(String(stdout || ''));
    });
  });
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function buildSetWindowOpacityScript({ pid, alpha }) {
  const targetPid = Number(pid);
  const targetAlpha = normalizeAlpha(alpha);
  if (!Number.isInteger(targetPid) || targetPid <= 0) {
    throw new Error('browser_window_opacity_invalid_pid');
  }
  return `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class TocWindowOpacity {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll", SetLastError=true)]
  public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", SetLastError=true)]
  public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
}
"@

$targetPid = ${targetPid}
$alpha = ${targetAlpha}
$GWL_EXSTYLE = -20
$WS_EX_LAYERED = 0x00080000
$LWA_ALPHA = 0x00000002
$SW_RESTORE = 9
$handles = New-Object System.Collections.ArrayList

$callback = [TocWindowOpacity+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  [uint32]$procId = 0
  [void][TocWindowOpacity]::GetWindowThreadProcessId($hWnd, [ref]$procId)
  if ($procId -eq $targetPid -and [TocWindowOpacity]::IsWindowVisible($hWnd)) {
    [void]$handles.Add($hWnd)
  }
  return $true
}

[void][TocWindowOpacity]::EnumWindows($callback, [IntPtr]::Zero)

if ($handles.Count -eq 0) {
  [ordered]@{ ok = $false; error = 'window_not_found'; pid = $targetPid; alpha = $alpha; handles = 0; changed = 0 } | ConvertTo-Json -Compress
  exit 0
}

$changed = 0
foreach ($hWnd in $handles) {
  if ([TocWindowOpacity]::IsIconic($hWnd)) {
    [void][TocWindowOpacity]::ShowWindow($hWnd, $SW_RESTORE)
    Start-Sleep -Milliseconds 80
  }
  $style = [TocWindowOpacity]::GetWindowLong($hWnd, $GWL_EXSTYLE)
  if (($style -band $WS_EX_LAYERED) -eq 0) {
    [void][TocWindowOpacity]::SetWindowLong($hWnd, $GWL_EXSTYLE, ($style -bor $WS_EX_LAYERED))
  }
  if ([TocWindowOpacity]::SetLayeredWindowAttributes($hWnd, 0, [byte]$alpha, $LWA_ALPHA)) {
    $changed += 1
  }
}

$result = [ordered]@{ ok = ($changed -gt 0); pid = $targetPid; alpha = $alpha; handles = $handles.Count; changed = $changed }
if ($changed -eq 0) { $result.error = 'set_opacity_failed' }
$result | ConvertTo-Json -Compress
`;
}

function parsePowerShellJson(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const jsonLine = [...lines].reverse().find((line) => line.startsWith('{') && line.endsWith('}'));
  if (!jsonLine) {
    throw new Error('browser_window_opacity_bad_output');
  }
  return JSON.parse(jsonLine);
}

async function runPowerShell(script, { execFileImpl = execFile, timeoutMs = 4000 } = {}) {
  const stdout = await execFileText(execFileImpl, 'powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encodePowerShell(script)
  ], { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  return parsePowerShellJson(stdout);
}

async function setWindowOpacityByPid({ pid, alpha, execFileImpl = execFile, timeoutMs = 4000 } = {}) {
  const normalizedAlpha = normalizeAlpha(alpha);
  const script = buildSetWindowOpacityScript({ pid, alpha: normalizedAlpha });
  const result = await runPowerShell(script, { execFileImpl, timeoutMs });
  return {
    ok: Boolean(result?.ok),
    mode: 'opacity',
    pid: Number(result?.pid || pid),
    alpha: normalizedAlpha,
    handles: Number(result?.handles || 0),
    changed: Number(result?.changed || 0),
    ...(result?.error ? { error: result.error } : {})
  };
}

async function setBrowserWindowOpacityByEndpoint({
  endpoint,
  alpha,
  platform = process.platform,
  execFileImpl = execFile,
  timeoutMs = 4000
} = {}) {
  const normalizedAlpha = normalizeAlpha(alpha);
  if (platform !== 'win32') {
    return { ok: true, mode: 'opacity', alpha: normalizedAlpha, skipped: 'non_windows_opacity_unsupported' };
  }

  const port = parseEndpointPort(endpoint);
  const netstat = await execFileText(execFileImpl, 'netstat', ['-ano'], {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024
  });
  const pids = parseWindowsNetstatPids(netstat, port);
  if (!pids.length) {
    throw new Error('browser_window_opacity_no_listening_pid');
  }

  const results = [];
  for (const pid of pids) {
    try {
      results.push(await setWindowOpacityByPid({ pid, alpha: normalizedAlpha, execFileImpl, timeoutMs }));
    } catch (error) {
      results.push({ ok: false, mode: 'opacity', pid: Number(pid), alpha: normalizedAlpha, error: error?.message || 'set_opacity_failed' });
    }
  }

  const successes = results.filter((result) => result.ok);
  if (!successes.length) {
    const lastError = [...results].reverse().find((result) => result.error)?.error || 'browser_window_opacity_window_not_found';
    throw new Error(lastError);
  }

  return {
    ok: true,
    mode: 'opacity',
    endpoint,
    port,
    alpha: normalizedAlpha,
    pids: successes.map((result) => result.pid),
    handles: successes.reduce((sum, result) => sum + Number(result.handles || 0), 0),
    results
  };
}

module.exports = {
  normalizeAlpha,
  parseEndpointPort,
  encodePowerShell,
  buildSetWindowOpacityScript,
  parsePowerShellJson,
  setWindowOpacityByPid,
  setBrowserWindowOpacityByEndpoint
};
