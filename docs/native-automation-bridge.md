# Electron native automation bridge

The packaged desktop app exposes a token-authenticated HTTP bridge on a random loopback port. Electron starts it before the Express backend and injects these internal variables into the backend child process:

- `TOC_NATIVE_AUTOMATION_BRIDGE_URL`
- `TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN`

They are runtime-only credentials. Do not add them to `.env` templates, logs, or external deployment configuration.

## Clipboard lease

Image follow-up uses Electron's native `clipboard.writeImage` instead of `navigator.clipboard.write`. This avoids the Windows requirement that the BOSS document be focused.

The bridge grants one machine-global clipboard lease at a time. The caller must hold the lease across the complete copy → paste → send verification lifecycle and release it in `finally`. Waiting accounts are serialized. A 60-second expiry releases abandoned leases. If a waiting backend request disconnects or times out, the bridge removes it from the queue before it can write an orphaned image.

When the Electron bridge is unavailable (for example, plain `npm start` development), the CLI keeps the existing page Clipboard API fallback. A configured bridge failure does not fall back mid-operation because doing so would bypass lease coordination.

## Windows browser-window isolation

Each automation run acquires a lease for its BOSS Account's CDP endpoint. On Windows the bridge resolves the Chrome PID from the listening CDP port, restores a minimized top-level window without activating it (`SW_SHOWNOACTIVATE` + `SWP_NOACTIVATE`), and calls Win32 `EnableWindow(hwnd, FALSE)`. Freezing never activates the window or steals keyboard focus; maximization stays with the CDP display guard, which uses `activate:false`. This prevents user input from crossing into a browser while automation is driving it.

The backend heartbeats the lease every 20 seconds. The bridge automatically unfreezes the main and child windows after 60 seconds without a heartbeat. Runs release the lease only after their loop has settled; timeout/abort handling therefore remains fail-closed. Release stops the client heartbeat before the HTTP request starts, and the bridge marks the lease as `releasing` before awaiting Win32, so a queued heartbeat cannot renew a zombie lease. A failed release remains retryable, but heartbeats stay stopped and the bridge fail-safe keeps retrying unfreeze after expiry.

Win32 freeze/unfreeze verifies every visible top-level window and every Chrome PID listening on the account CDP port, retries top-level transitions up to three times, and rejects partial success. If freezing fails, partially succeeds, or times out, the bridge immediately best-effort unfreezes that browser before reporting the error, so no window is left disabled without rollback or a hard safety gate. Each endpoint operation has one 10-second budget shared by netstat and every Chrome PID; freeze plus rollback therefore remains below the backend client's 30-second request timeout. Windows PowerShell receives the complete script through UTF-16LE `-EncodedCommand` so PowerShell 5.1 parses multi-line Add-Type blocks atomically. Process timeout, unavailable executable, execution failure, and invalid output use bounded stable error codes and never put the encoded payload into run records.

Acquire, recover, and release operations reserve the normalized CDP port before awaiting Win32 work, so concurrent requests cannot pass the lease check together. On the first browser-readiness pass of each backend lifetime, the backend may request orphan recovery only after SQLite confirms that the browser instance is not busy, has no current run, and has no pending/running sourcing run, and the same account has no in-memory task lock. Orphan run reconciliation always asks the native bridge first; an active native lease, in-flight native operation, unavailable bridge, or unconfirmed result preserves the active run and browser ownership without modifying CDP input state. Only after native recovery is confirmed does it release the CDP guard, and only after both layers are confirmed recovered or absent may it fail the orphan run and release the SQLite browser. Busy responses include at least a 10-second retry delay (or the longer remaining lease lifetime). The run launcher coalesces duplicate target-bound callbacks and applies the same per-account backoff to both active leases and in-flight operations, while inbox/rechat treat the backoff as ordinary task occupancy instead of creating a high-frequency stream of failed runs.

Login, security verification, paused-account, and other manual flows run outside the automation lease and remain interactive. Manual browser hiding still uses alpha transparency rather than minimization, and hidden windows are removed from the taskbar without triggering Chromium's minimized-window throttling.

On shutdown, Electron waits for bridge cleanup so active windows are unfrozen before the desktop process exits.

## Display guard

Before automation, browser readiness maximizes the account window without activating it and records a privacy-safe geometry snapshot when it changes. The snapshot includes native bounds, screen/available/outer/inner dimensions, device pixel ratio, visual viewport scale, visibility state, and duplicate BOSS page count; it excludes page URLs and candidate identifiers.

The guard warns without blocking when Windows device scale differs from the expected factor 1, the visual viewport is scaled, the page is hidden, the viewport is too small, or duplicate BOSS pages exist. A window that becomes non-maximized is repaired even when ordinary maximize calls are inside their cooldown. The best-effort CDP probe has a 2.5-second total deadline, and a still-running timed-out probe suppresses duplicate probes instead of delaying or multiplying work. Page zoom is not forced below 100%, and the guard does not inject layout-changing CSS into BOSS.

## Safety rules

- Never release a window lease while its automation loop may still be active.
- Never write another image to the system clipboard until the previous paste/send verification has released its lease.
- Never bind the bridge beyond `127.0.0.1`.
- Never accept bridge requests without the generated token.
- Do not copy BOSS telemetry interception or anti-detection behavior into this bridge.
