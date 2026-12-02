import { workspaceEvent } from '../eventRelay.js';

function encoded(value, bytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value;
}

export async function registerNotes(router, db, route, before, sortCursor) {
  const notes = db.collection('notes');
  await Promise.all([
    notes.createIndex({ workspaceId: 1, conversationId: 1, noteId: 1 }, { unique: true }),
    notes.createIndex({ workspaceId: 1, conversationId: 1, createdAt: -1, _id: -1 }),
  ]);
  router.get('/conversations/:id/notes', route(async (req, res) => {
    const cursor = before(req.query.before, 'createdAt');
    if (!cursor) return res.sendStatus(400);
    const rows = await notes.find({ workspaceId: req.workspace, conversationId: req.chat._id, ...cursor }, {
      projection: { pendingEvents: 0, workspaceId: 0, conversationId: 0 },
    }).sort({ createdAt: -1, _id: -1 }).limit(31).toArray();
    const items = rows.slice(0, 30);
    const last = items.at(-1);
    res.json({ items, nextCursor: rows.length > 30 ? sortCursor(last.createdAt, last._id) : null });
  }));
  router.post('/conversations/:id/notes', route(async (req, res) => {
    const { noteId, nonce, ciphertext, keyId, version } = req.body ?? {};
    if (version !== 1 || !encoded(noteId, 16) || !encoded(nonce, 12) || !encoded(keyId, 32) ||
        typeof ciphertext !== 'string' || ciphertext.length > 11000 || !/^[A-Za-z0-9_-]+$/.test(ciphertext)) {
      return res.sendStatus(400);
    }
    const bytes = Buffer.from(ciphertext, 'base64url');
    if (bytes.length < 17 || bytes.length > 8016 || bytes.toString('base64url') !== ciphertext) {
      return res.sendStatus(400);
    }
    const key = { workspaceId: req.workspace, conversationId: req.chat._id, noteId };
    try {
      await notes.insertOne({
        ...key, nonce, ciphertext, keyId, version, authorSub: req.agent.sub, createdAt: new Date(),
        pendingEvents: [workspaceEvent({ type: 'conversation.note', contact: req.chat.contact })],
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const existing = await notes.findOne({ ...key, nonce, ciphertext, keyId, version, authorSub: req.agent.sub });
      if (!existing) return res.sendStatus(409);
    }
    res.status(201).json({ noteId });
  }));
}
