import express from 'express';
import { registerNotes } from './notes.js';
import { ObjectId } from 'mongodb';
import { workspaceEvent } from '../eventRelay.js';

const route = (action) => (req, res, next) => action(req, res).catch(next);
const sortCursor = (date, id) => date.toISOString() + '~' + id;
function before(value, field) {
  if (value === undefined) return {};
  if (typeof value !== 'string') return null;
  const [dateText, id, extra] = value.split('~');
  const date = new Date(dateText);
  if (extra !== undefined || !/^[a-f0-9]{24}$/.test(id ?? '') || Number.isNaN(date.getTime())) return null;
  return { $or: [{ [field]: { $lt: date } }, { [field]: date, _id: { $lt: new ObjectId(id) } }] };
}

export async function createInboxRouter(db, config, auth, messaging) {
  const router = express.Router();
  const conversations = db.collection('conversations');
  const messages = db.collection('messages');
  await Promise.all([
    conversations.createIndex({ workspaceId: 1, lastActivityAt: -1, _id: -1 }),
    messages.createIndex({ workspaceId: 1, conversationId: 1, occurredAt: -1, _id: -1 }),
  ]);

  router.use(async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      req.agent = await auth.readSession(req.headers.cookie);
      if (!req.agent) return res.sendStatus(401);
      if (req.method !== 'GET' && req.get('origin') && req.get('origin') !== new URL(config.webOrigin).origin) {
        return res.sendStatus(403);
      }
      next();
    } catch (error) {
      next(error);
    }
  });
  router.get('/me', (req, res) => res.json(req.agent));
  router.use('/conversations', (req, res, next) => {
    const { workspace } = req.query;
    if (typeof workspace !== 'string') return res.sendStatus(400);
    if (!req.agent.workspaces.some((membership) => membership.id === workspace)) return res.sendStatus(403);
    req.workspace = workspace;
    next();
  });
  router.use(express.json({ limit: '32kb' }));

  router.get('/conversations', route(async (req, res) => {
    const cursor = before(req.query.cursor, 'lastActivityAt');
    if (!cursor) return res.sendStatus(400);
    const rows = await conversations.find({ workspaceId: req.workspace, ...cursor }, { projection: { pendingEvents: 0 } })
      .sort({ lastActivityAt: -1, _id: -1 }).limit(31).toArray();
    const items = rows.slice(0, 30);
    const last = items.at(-1);
    res.json({ items, nextCursor: rows.length > 30 ? sortCursor(last.lastActivityAt, last._id) : null });
  }));

  router.param('id', async (req, res, next, id) => {
    try {
      if (!/^[a-f0-9]{24}$/.test(id)) return res.sendStatus(404);
      req.chat = await conversations.findOne({ _id: new ObjectId(id), workspaceId: req.workspace });
      if (!req.chat) return res.sendStatus(404);
      next();
    } catch (error) {
      next(error);
    }
  });
  router.get('/conversations/:id/messages', route(async (req, res) => {
    const cursor = before(req.query.before, 'occurredAt');
    if (!cursor) return res.sendStatus(400);
    const rows = await messages.find({ workspaceId: req.workspace, conversationId: req.chat._id, ...cursor }, {
      projection: { direction: 1, text: 1, occurredAt: 1, status: 1 },
    }).sort({ occurredAt: -1, _id: -1 }).limit(51).toArray();
    const items = rows.slice(0, 50);
    const last = items.at(-1);
    res.json({ items: items.reverse(), nextCursor: rows.length > 50 ? sortCursor(last.occurredAt, last._id) : null });
  }));
  router.post('/conversations/:id/replies', route(async (req, res) => {
    const { text, client_ref } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim() || text.length > 4000 ||
        typeof client_ref !== 'string' || !/^[a-f0-9-]{36}$/i.test(client_ref)) return res.sendStatus(400);
    await messaging.reply({ workspace: req.workspace, contact: req.chat.contact, text, client_ref });
    res.sendStatus(202);
  }));
  router.post('/conversations/:id/claim', route(async (req, res) => {
    const claimed = await messaging.claim({ workspace: req.workspace, contact: req.chat.contact, agent: req.agent.sub });
    res.sendStatus(claimed ? 200 : 409);
  }));
  router.patch('/conversations/:id', route(async (req, res) => {
    const { state } = req.body ?? {};
    if (!['open', 'pending', 'closed'].includes(state)) return res.sendStatus(400);
    const key = { _id: req.chat._id, workspaceId: req.workspace };
    const updated = await conversations.updateOne({ ...key, state: { $ne: state } }, {
      $set: { state },
      $push: { pendingEvents: workspaceEvent({ type: 'conversation.state', contact: req.chat.contact, state }) },
    });
    if (!updated.matchedCount && !await conversations.findOne(key, { projection: { _id: 1 } })) {
      return res.sendStatus(404);
    }
    res.sendStatus(204);
  }));

  await registerNotes(router, db, route, before, sortCursor);
  return router;
}
