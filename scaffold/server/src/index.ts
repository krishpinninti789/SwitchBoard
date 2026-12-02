import express from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { getDb } from './db.js';
import { createPigeonRouter } from './messaging/pigeon.js';

const app = express();
const db = await getDb();
const pigeon = await createPigeonRouter(db, config.pigeon);

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.use('/webhooks/pigeon', pigeon);

const server = createServer(app);
server.listen(config.port, () => {
  console.log(`server on http://localhost:${config.port}`);
});
