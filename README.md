# Switchboard

Switchboard is a shared support inbox built with MongoDB, Express, React, and Node.js. The current build receives signed inbound messages from the local Pigeon simulator and stores them in MongoDB. The React scaffold displays backend connectivity.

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
