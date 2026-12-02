import express, { type ErrorRequestHandler } from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { getDb } from './db.js';
import { createAuth } from './auth.js';
import { createInboxRouter } from './messaging/inbox.js';
import { createEventRelay } from './eventRelay.js';
import { createRealtime } from './realtime.js';
import { getRedis } from './redis.js';
import { createGraderRouter } from './messaging/grader.js';
import { createMessaging } from './messaging/outbound.js';
import { createPigeonRouter } from './messaging/pigeon.js';

const app = express();
const db = await getDb();
const redis = getRedis();
await redis.ping();
const realtime = createRealtime(redis, db.databaseName, config.webOrigin);
const events = await createEventRelay(db, realtime);
const messaging = await createMessaging(db, redis, config.pigeon, realtime);
const pigeon = await createPigeonRouter(db, config.pigeon, messaging.onStatus);

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});
const auth = createAuth(redis, config);
app.use('/auth', auth.router);
app.use('/api', await createInboxRouter(db, config, auth, messaging));
app.use('/webhooks/pigeon', pigeon);
app.use('/__grader', createGraderRouter(messaging, config));

const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = Number(error.status);
  if (status >= 400 && status < 500) {
    res.status(status).json({ error: 'Invalid request' });
    return;
  }
  console.error('Request failed', error);
  res.status(500).json({ error: 'Request could not be completed' });
};
app.use(handleError);

const server = createServer(app);
realtime.attach(server, auth);
server.listen(config.port, () => {
  messaging.start();
  events.start();
  console.log(`server on http://localhost:${config.port}`);
});
