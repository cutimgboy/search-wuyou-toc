# Electron native automation bridge

The packaged desktop app exposes a token-authenticated HTTP bridge on a random loopback port. Electron starts it before the Express backend and injects these internal variables into the backend child process:

- `TOC_NATIVE_AUTOMATION_BRIDGE_URL`
- `TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN`

They are runtime-only credentials. Do not add them to `.env` templates, logs, or external deployment configuration.

## Clipboard lease

Image follow-up uses Electron's native `clipboard.writeImage` instead of `navigator.clipboard.write`. This avoids the Windows requirement that the BOSS document be focused.

The bridge grants one machine-global clipboard lease at a time. The caller must hold the lease across the complete copy → paste → send verification lifecycle and release it in `finally`. Waiting accounts are serialized. A 60-second expiry releases abandoned leases.

When the Electron bridge is unavailable (for example, plain `npm start` development), the CLI keeps the existing page Clipboard API fallback. A configured bridge failure does not fall back mid-operation because doing so would bypass lease coordination.

## Windows browser-window isolation

Each automation run acquires a lease for its BOSS Account's CDP endpoint. On Windows the bridge resolves the Chrome PID from the listening CDP port, restores/maximizes the top-level window, and calls Win32 `EnableWindow(hwnd, FALSE)`. This prevents user input from crossing into a browser while automation is driving it.

The backend heartbeats the lease every 20 seconds. The bridge automatically unfreezes the main and child windows after 60 seconds without a heartbeat. Runs release the lease only after their loop has settled; timeout/abort handling therefore remains fail-closed.

Login, security verification, paused-account, and other manual flows run outside the automation lease and remain interactive. Manual browser hiding still uses alpha transparency rather than minimization, and hidden windows are removed from the taskbar without triggering Chromium's minimized-window throttling.

On shutdown, Electron waits for bridge cleanup so active windows are unfrozen before the desktop process exits.

## Safety rules

- Never release a window lease while its automation loop may still be active.
- Never write another image to the system clipboard until the previous paste/send verification has released its lease.
- Never bind the bridge beyond `127.0.0.1`.
- Never accept bridge requests without the generated token.
- Do not copy BOSS telemetry interception or anti-detection behavior into this bridge.
