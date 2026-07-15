const { execFile } = require('child_process');
const { parseWindowsNetstatPids } = require('./chrome-launcher');

const DEFAULT_WINDOWS_COMMAND_TIMEOUT_MS = 10_000;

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

function execFileText(execFileImpl, file, args, options, input = null) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = execFileImpl(file, args, options, (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          return reject(error);
        }
        resolve(String(stdout || ''));
      });
    } catch (error) {
      reject(error);
      return;
    }
    if (input != null && child?.stdin?.end) {
      child.stdin.on?.('error', () => {});
      child.stdin.end(String(input));
    }
  });
}

function createWindowCommandError(code, diagnostics = {}) {
  const error = new Error(code);
  error.code = code;
  const stderr = String(diagnostics.stderr || '')
    .replace(/-EncodedCommand\s+\S+/gi, '-EncodedCommand [redacted]')
    .trim()
    .slice(0, 512);
  if (stderr) error.stderr = stderr;
  if (diagnostics.exitCode != null && String(diagnostics.exitCode).length < 32) {
    error.exitCode = diagnostics.exitCode;
  }
  if (diagnostics.signal) error.signal = String(diagnostics.signal).slice(0, 32);
  return error;
}

function classifyPowerShellError(error) {
  const timedOut = error?.killed === true
    || error?.code === 'ETIMEDOUT'
    || /timed?\s*out/i.test(String(error?.message || ''));
  if (timedOut) {
    return createWindowCommandError('browser_window_powershell_timeout', {
      stderr: error?.stderr,
      exitCode: error?.code,
      signal: error?.signal
    });
  }
  if (error?.code === 'ENOENT') {
    return createWindowCommandError('browser_window_powershell_unavailable', {
      stderr: error?.stderr,
      exitCode: error?.code
    });
  }
  return createWindowCommandError('browser_window_powershell_failed', {
    stderr: error?.stderr,
    exitCode: error?.code,
    signal: error?.signal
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

  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
"@

$targetPid = ${targetPid}
$alpha = ${targetAlpha}
$GWL_EXSTYLE = -20
$WS_EX_LAYERED = 0x00080000
$WS_EX_TOOLWINDOW = 0x00000080
$WS_EX_APPWINDOW = 0x00040000
$LWA_ALPHA = 0x00000002
$SW_RESTORE = 9
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOZORDER = 0x0004
$SWP_FRAMECHANGED = 0x0020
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
  $style = $style -bor $WS_EX_LAYERED
  if ($alpha -eq 0) {
    $style = ($style -band (-bnot $WS_EX_APPWINDOW)) -bor $WS_EX_TOOLWINDOW
  } else {
    $style = ($style -band (-bnot $WS_EX_TOOLWINDOW)) -bor $WS_EX_APPWINDOW
  }
  [void][TocWindowOpacity]::SetWindowLong($hWnd, $GWL_EXSTYLE, $style)
  [void][TocWindowOpacity]::SetWindowPos($hWnd, [IntPtr]::Zero, 0, 0, 0, 0, ($SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOZORDER -bor $SWP_FRAMECHANGED))
  if ([TocWindowOpacity]::SetLayeredWindowAttributes($hWnd, 0, [byte]$alpha, $LWA_ALPHA)) {
    $changed += 1
  }
}

$result = [ordered]@{ ok = ($changed -gt 0); pid = $targetPid; alpha = $alpha; handles = $handles.Count; changed = $changed }
if ($changed -eq 0) { $result.error = 'set_opacity_failed' }
$result | ConvertTo-Json -Compress
`;
}

// 冻结不抓焦点:仅在窗口最小化时无激活恢复(SW_SHOWNOACTIVATE),再以 SWP_NOACTIVATE 确保可见;
// 不用 SW_MAXIMIZE(会激活窗口打断用户输入)。最大化由 CDP 显示守卫以 activate:false 负责。
function buildSetWindowFrozenScript({ pid, frozen }) {
  const targetPid = Number(pid);
  if (!Number.isInteger(targetPid) || targetPid <= 0) {
    throw new Error('browser_window_isolation_invalid_pid');
  }
  const shouldFreeze = frozen === true;
  return `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class TocWindowIsolation {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool EnableWindow(IntPtr hWnd, bool bEnable);

  [DllImport("user32.dll")]
  public static extern bool IsWindowEnabled(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

}
"@

$targetPid = ${targetPid}
$freeze = $${shouldFreeze ? 'true' : 'false'}
$GW_OWNER = 4
$SW_SHOWNOACTIVATE = 4
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010
$SWP_SHOWWINDOW = 0x0040
$handles = New-Object System.Collections.ArrayList
$callback = [TocWindowIsolation+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  [uint32]$procId = 0
  [void][TocWindowIsolation]::GetWindowThreadProcessId($hWnd, [ref]$procId)
  if ($procId -eq $targetPid -and [TocWindowIsolation]::IsWindowVisible($hWnd) -and [TocWindowIsolation]::GetWindow($hWnd, $GW_OWNER) -eq [IntPtr]::Zero) {
    [void]$handles.Add($hWnd)
  }
  return $true
}
[void][TocWindowIsolation]::EnumWindows($callback, [IntPtr]::Zero)

if ($handles.Count -eq 0) {
  [ordered]@{ ok = $false; error = 'window_not_found'; pid = $targetPid; frozen = $freeze; handles = 0; changed = 0 } | ConvertTo-Json -Compress
  exit 0
}

$changed = 0
$attemptsUsed = 0
$maxAttempts = 3
$enableChildren = [TocWindowIsolation+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  [void][TocWindowIsolation]::EnableWindow($hWnd, $true)
  return $true
}
foreach ($hWnd in $handles) {
  $attempt = 0
  $succeeded = $false
  while (-not $succeeded -and $attempt -lt $maxAttempts) {
    $attempt += 1
    if ($freeze) {
      if ([TocWindowIsolation]::IsIconic($hWnd)) {
        [void][TocWindowIsolation]::ShowWindow($hWnd, $SW_SHOWNOACTIVATE)
      }
      [void][TocWindowIsolation]::SetWindowPos($hWnd, [IntPtr]::Zero, 0, 0, 0, 0, ($SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOZORDER -bor $SWP_NOACTIVATE -bor $SWP_SHOWWINDOW))
      Start-Sleep -Milliseconds 50
      [void][TocWindowIsolation]::EnableWindow($hWnd, $false)
      $succeeded = -not [TocWindowIsolation]::IsWindowEnabled($hWnd)
    } else {
      [void][TocWindowIsolation]::EnableWindow($hWnd, $true)
      [void][TocWindowIsolation]::EnumChildWindows($hWnd, $enableChildren, [IntPtr]::Zero)
      $succeeded = [TocWindowIsolation]::IsWindowEnabled($hWnd)
    }
    if (-not $succeeded) { Start-Sleep -Milliseconds 100 }
  }
  $attemptsUsed = [Math]::Max($attemptsUsed, $attempt)
  if ($succeeded) { $changed += 1 }
}

$result = [ordered]@{ ok = ($changed -eq $handles.Count); pid = $targetPid; frozen = $freeze; handles = $handles.Count; changed = $changed; attempts = $attemptsUsed }
if ($changed -eq 0) { $result.error = 'set_frozen_failed' }
elseif ($changed -ne $handles.Count) { $result.error = 'partial_window_state_change' }
$result | ConvertTo-Json -Compress
`;
}

function parsePowerShellJson(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const jsonLine = [...lines].reverse().find((line) => line.startsWith('{') && line.endsWith('}'));
  if (!jsonLine) {
    throw createWindowCommandError('browser_window_powershell_bad_output');
  }
  try {
    return JSON.parse(jsonLine);
  } catch (_) {
    throw createWindowCommandError('browser_window_powershell_bad_output');
  }
}

async function runPowerShell(script, { execFileImpl = execFile, timeoutMs = DEFAULT_WINDOWS_COMMAND_TIMEOUT_MS } = {}) {
  let stdout;
  try {
    // Windows PowerShell 5.1 treats `-Command -` as a line-oriented REPL, not one script:
    // multi-line Add-Type/here-string blocks can be split and parser failures may still exit 0.
    // EncodedCommand parses the complete UTF-16LE script atomically. Any child-process error is
    // converted below to a stable short code so the encoded payload never reaches run records.
    stdout = await execFileText(execFileImpl, 'powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShell(script)
    ], { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  } catch (error) {
    throw classifyPowerShellError(error);
  }
  return parsePowerShellJson(stdout);
}

function createCommandDeadline(timeoutMs, nowProvider) {
  const budgetMs = Number(timeoutMs);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw createWindowCommandError('browser_window_operation_timeout');
  }
  return nowProvider() + budgetMs;
}

function remainingCommandTimeout(deadline, nowProvider) {
  const remainingMs = Math.floor(deadline - nowProvider());
  if (remainingMs <= 0) {
    throw createWindowCommandError('browser_window_operation_timeout');
  }
  return remainingMs;
}

async function setWindowOpacityByPid({ pid, alpha, execFileImpl = execFile, timeoutMs = DEFAULT_WINDOWS_COMMAND_TIMEOUT_MS } = {}) {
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
  timeoutMs = DEFAULT_WINDOWS_COMMAND_TIMEOUT_MS,
  nowProvider = Date.now
} = {}) {
  const normalizedAlpha = normalizeAlpha(alpha);
  if (platform !== 'win32') {
    return { ok: true, mode: 'opacity', alpha: normalizedAlpha, skipped: 'non_windows_opacity_unsupported' };
  }

  const port = parseEndpointPort(endpoint);
  const deadline = createCommandDeadline(timeoutMs, nowProvider);
  const netstat = await execFileText(execFileImpl, 'netstat', ['-ano'], {
    windowsHide: true,
    timeout: remainingCommandTimeout(deadline, nowProvider),
    maxBuffer: 1024 * 1024
  });
  const pids = parseWindowsNetstatPids(netstat, port);
  if (!pids.length) {
    throw new Error('browser_window_opacity_no_listening_pid');
  }

  const results = [];
  for (const pid of pids) {
    try {
      results.push(await setWindowOpacityByPid({
        pid,
        alpha: normalizedAlpha,
        execFileImpl,
        timeoutMs: remainingCommandTimeout(deadline, nowProvider)
      }));
    } catch (error) {
      results.push({
        ok: false,
        mode: 'opacity',
        pid: Number(pid),
        alpha: normalizedAlpha,
        code: error?.code || null,
        error: error?.message || 'set_opacity_failed',
        ...(error?.stderr ? { stderr: error.stderr } : {})
      });
    }
  }

  const successes = results.filter((result) => result.ok);
  if (!successes.length) {
    const lastFailure = [...results].reverse().find((result) => result.error);
    const code = lastFailure?.code || lastFailure?.error || 'browser_window_opacity_window_not_found';
    throw createWindowCommandError(code, { stderr: lastFailure?.stderr });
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

async function setWindowFrozenByPid({ pid, frozen, execFileImpl = execFile, timeoutMs = DEFAULT_WINDOWS_COMMAND_TIMEOUT_MS } = {}) {
  const script = buildSetWindowFrozenScript({ pid, frozen });
  const result = await runPowerShell(script, { execFileImpl, timeoutMs });
  const handles = Number(result?.handles || 0);
  const changed = Number(result?.changed || 0);
  const complete = handles > 0 && changed === handles;
  return {
    ok: Boolean(result?.ok) && complete,
    mode: 'isolation',
    pid: Number(result?.pid || pid),
    frozen: frozen === true,
    handles,
    changed,
    attempts: Number(result?.attempts || 0),
    ...(!complete ? { error: result?.error || 'partial_window_state_change' } : result?.error ? { error: result.error } : {})
  };
}

async function setBrowserWindowFrozenByEndpoint({
  endpoint,
  frozen,
  platform = process.platform,
  execFileImpl = execFile,
  timeoutMs = DEFAULT_WINDOWS_COMMAND_TIMEOUT_MS,
  nowProvider = Date.now
} = {}) {
  const shouldFreeze = frozen === true;
  if (platform !== 'win32') {
    return { ok: true, mode: 'isolation', frozen: shouldFreeze, skipped: 'non_windows_isolation_unsupported' };
  }

  const port = parseEndpointPort(endpoint);
  const deadline = createCommandDeadline(timeoutMs, nowProvider);
  const netstat = await execFileText(execFileImpl, 'netstat', ['-ano'], {
    windowsHide: true,
    timeout: remainingCommandTimeout(deadline, nowProvider),
    maxBuffer: 1024 * 1024
  });
  const pids = parseWindowsNetstatPids(netstat, port);
  if (!pids.length) throw new Error('browser_window_isolation_no_listening_pid');

  const results = [];
  for (const pid of pids) {
    try {
      results.push(await setWindowFrozenByPid({
        pid,
        frozen: shouldFreeze,
        execFileImpl,
        timeoutMs: remainingCommandTimeout(deadline, nowProvider)
      }));
    } catch (error) {
      results.push({
        ok: false,
        mode: 'isolation',
        pid: Number(pid),
        frozen: shouldFreeze,
        code: error?.code || null,
        error: error?.message || 'set_frozen_failed',
        ...(error?.stderr ? { stderr: error.stderr } : {})
      });
    }
  }
  const successes = results.filter((result) => result.ok);
  const failures = results.filter((result) => !result.ok);
  if (failures.length > 0) {
    if (successes.length > 0) {
      const error = createWindowCommandError('browser_window_isolation_partial_pid_change');
      error.results = results;
      throw error;
    }
    const lastFailure = failures.at(-1);
    const code = lastFailure?.code || lastFailure?.error || 'browser_window_isolation_window_not_found';
    const error = createWindowCommandError(code, { stderr: lastFailure?.stderr });
    error.results = results;
    throw error;
  }
  return {
    ok: true,
    mode: 'isolation',
    endpoint,
    port,
    frozen: shouldFreeze,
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
  buildSetWindowFrozenScript,
  parsePowerShellJson,
  setWindowOpacityByPid,
  setBrowserWindowOpacityByEndpoint,
  setWindowFrozenByPid,
  setBrowserWindowFrozenByEndpoint
};
