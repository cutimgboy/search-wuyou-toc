# Repository Guidelines

## Project Structure & Module Organization
`src/` contains the Node/Express app: `app.js` routes requests, `server.js` starts the service, `services/` holds orchestration logic, and `db/` holds schema and pool code. `public/` serves the admin UI directly. `scripts/` contains operational tools such as DB setup and `boss-cli.js`. `tests/` mirrors runtime modules with `*.test.js` files. `docs/` stores deployment notes, runtime contracts, and architecture plans.

## Architecture & Call Flow
This repo is the backend control plane; browser automation runs through the deterministic BOSS CLI / Chrome DevTools helpers, not through Nanobot. Typical flow:
1. UI or API triggers `JobService` / `SchedulerService`, which creates a `sourcing_runs` record.
2. `AgentService` / loop services select the bound HR browser instance and run deterministic BOSS CLI commands.
3. `BossCliRunner` starts repo-local browser automation through `scripts/boss-cli.js` and Chrome DevTools.
4. The CLI drives logged-in Chrome and returns structured JSON to the service layer.
5. The service layer writes run events, candidates, messages, actions, attachments, and terminal status through backend services.
6. SQLite is the local source of truth; local JSON under `tmp/` is runtime context/session aid only.

## Build, Test, and Development Commands
Use `npm install` to install dependencies. Run `npm start` to launch the server on `PORT` (default `3000`). Run `npm test` for the full suite. Use `npm run db:setup` only when manually initializing the local SQLite schema outside Electron. There is no frontend build step.

## Coding Style & Naming Conventions
Follow the existing CommonJS style: 2-space indentation, semicolons, single quotes, and small focused modules. Keep filenames lowercase and kebab-cased, especially in `src/services/` (for example, `scheduler-service.js`). Use `camelCase` for functions, `PascalCase` for classes, and stable route/resource names such as `/api/jobs/:jobKey`. No formatter or linter is configured, so match surrounding files exactly.

## Testing Guidelines
Tests use `node:test`, `node:assert/strict`, and `supertest`. Add new tests under `tests/` with names ending in `.test.js`, usually matching the module or route, such as `scheduler-service.test.js` or `boss-cli.test.js`. Cover both happy paths and failure modes, especially run-event idempotency and BOSS CLI orchestration. Run `npm test` before opening a PR.

## Commit & Pull Request Guidelines
Recent commits use short, single-purpose messages, often in Chinese, such as `修复执行问题` or `增加部署文档`. Keep that pattern: one change per commit, imperative tone, and no mixed concerns. PRs should include a short summary, note any env or schema changes, list commands run for verification, and attach screenshots when `public/` UI behavior changes.

## Agent Integration Notes
Nanobot is no longer part of the active runtime path. Keep `DATABASE_URL` env-driven; do not reintroduce `NANOBOT_CONFIG_PATH` into active templates or startup code. When changing the agent/browser contract, update backend routes, `scripts/boss-cli.js`, related tests, and deployment docs together. Browser input isolation must be acquired only after the run target is bound, and partial acquire/release failures must roll back rather than leaving Chrome disabled; graceful shutdown must drain active leases, and startup orphan reconciliation must recover both CDP and native input before releasing stale run ownership. Before every resume/contact protocol or consent click, revalidate both the exact HTTPS BOSS chat URL and the active candidate UID. Recovery flows that open a candidate chat must synchronize newly auto-read messages before leaving; read-only resume/contact compensation must not send messages, images, or repeat protocol exchange clicks.
