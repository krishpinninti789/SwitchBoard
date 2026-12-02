# Switchboard

Switchboard is a shared support inbox built with MongoDB, Express, React, and Node.js. The current build stores signed inbound messages, queues outbound replies, applies delivery updates, and supports atomic conversation claims through the grader API. Agents can sign in through the mock identity provider and use the React inbox to open, claim, track, and reply to conversations.

## Run locally

Use Node.js 22.12 or later in the Node 22 line, npm, and Docker with Compose. From the repository root, run:

```powershell
npm run scaffold:install
npm run up
npm run start:server
```

The backend listens on port 4000 by default. In a second terminal, run:

```powershell
npm run doctor
npm --prefix scaffold/server run typecheck
Invoke-RestMethod http://localhost:4000/healthz
npm run inbound
```

To open the inbox, run `npm run scaffold:web` in another terminal and visit http://localhost:5173. Click **Sign in** and select a mock user such as Ben Ortiz for Acme or Eli Novak for both workspaces. Run `npm run inbound` to create a sample Acme conversation, then open it, claim it, change its status, or send a reply. Vite proxies HTTP and WebSocket requests to Express on the same browser origin. The inbox shows Live when connected and catches up after a disconnect. If the backend uses a different port, point the Vite process at it with `SWITCHBOARD_API_URL` and keep the registered `OIDC_REDIRECT_URI` and `WEB_ORIGIN` aligned with the URLs serving the callback and frontend. See [.env.example](.env.example) for configuration and [PIGEON.md](PIGEON.md) for the simulator contract.

See [DECISIONS.md](DECISIONS.md) for the current implementation and known gaps.

## Level 1 check

Stop the app server first and use a disposable database. The check starts its own application instance using `switchboard.json` and resets both the application data in the selected database and the selected Pigeon simulator.

```powershell
$env:MONGO_URL = 'mongodb://localhost:27017/switchboard_level1'
npm run check
Remove-Item Env:MONGO_URL
```

The supplied harness invokes `sh`. On Windows, run from an environment with Git for Windows' `bin` directory on PATH.

To run only Level 5, use `node harness/check.js --levels 5` with the same disposable database setup. The direct command also works in PowerShell if npm consumes the level option.

## Crash and failover checks

Run these commands on Linux or in the provided dev container so the harness can kill the server process groups. Use a disposable database and simulator.

```sh
node harness/check.js --levels 2,3
npm run check:full
```

The full run covers Levels 1, 2, 3, and 5 and writes `CHECK_REPORT.json`. The evaluation team's Level 4 cases are not included in the local harness.

## Focused integration tests

With MongoDB and Redis running, run:

```powershell
npm --prefix scaffold/server test
```

The tests create a temporary MongoDB database and Redis namespace, exercise webhook signing and duplicate handling, and verify recovery from interrupted event publication. They use `MONGO_URL` and `REDIS_URL` when provided, or the local Compose addresses by default.

## Private notes

Open a conversation and expand **Private notes**. Generate a workspace key once and share it with the intended agents through a trusted channel outside the app. Each agent unlocks notes with that key. The browser handles encryption and decryption under HTTPS or localhost. See [PROTOCOL.md](PROTOCOL.md) for key handling and limitations.

Run the cryptographic round-trip and tamper test with `node --test scaffold/web/test/notesCrypto.test.js`.
