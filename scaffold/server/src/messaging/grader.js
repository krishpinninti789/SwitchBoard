import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';

const hash = (value) => createHash('sha256').update(value).digest();
const validString = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const handle = (action) => (req, res, next) => Promise.resolve(action(req, res)).catch(next);

export function createGraderRouter(messaging, config) {
  const router = express.Router();
  const expected = hash(config.graderToken);
  router.use((req, res, next) => {
    const token = req.get('x-grader-token');
    if (!token || !timingSafeEqual(hash(token), expected)) return res.sendStatus(401);
    next();
  });
  router.use(express.json({ limit: '32kb' }));

  function validContact(body) {
    return typeof body?.workspace === 'string' && Object.hasOwn(config.pigeon.apiKeys, body.workspace) &&
      typeof body.contact === 'string' && /^\+[1-9]\d{1,14}$/.test(body.contact);
  }

  router.get('/snapshot', handle(async (_req, res) => {
    res.json(await messaging.snapshot());
  }));
  router.post('/reset', handle(async (_req, res) => {
    await messaging.reset();
    res.sendStatus(200);
  }));
  router.post('/reply', handle(async (req, res) => {
    const body = req.body;
    if (!validContact(body) || !validString(body.text, 4000) || !validString(body.client_ref, 200)) {
      return res.status(400).json({ error: 'Invalid reply payload' });
    }
    await messaging.reply(body);
    res.sendStatus(202);
  }));
  router.post('/claim', handle(async (req, res) => {
    const body = req.body;
    if (!validContact(body) || !validString(body.agent, 200)) {
      return res.status(400).json({ error: 'Invalid claim payload' });
    }
    res.sendStatus(await messaging.claim(body) ? 200 : 409);
  }));
  return router;
}
