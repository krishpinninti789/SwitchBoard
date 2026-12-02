# Switchboard

Switchboard is a shared support inbox built with MongoDB, Express, React, and Node.js. The current build stores signed inbound messages, queues outbound replies, applies delivery updates, and supports atomic conversation claims through the grader API. The React scaffold displays backend connectivity.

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

To open the React scaffold, run `npm run scaffold:web` in another terminal and visit http://localhost:5173. Vite proxies health requests to the backend. See [.env.example](.env.example) for configuration and [PIGEON.md](PIGEON.md) for the simulator contract.

See [DECISIONS.md](DECISIONS.md) for the current implementation and known gaps.

## Level 1 check

Stop the app server first and use a disposable database. The check starts its own application instance using `switchboard.json` and resets both the application data in the selected database and the selected Pigeon simulator.

```powershell
$env:MONGO_URL = 'mongodb://localhost:27017/switchboard_level1'
npm run check
Remove-Item Env:MONGO_URL
```

The supplied harness invokes `sh`. On Windows, run from an environment with Git for Windows' `bin` directory on PATH.
