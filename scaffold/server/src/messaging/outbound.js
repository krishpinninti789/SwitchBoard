import { randomUUID } from 'node:crypto';

const ready = (now) => ({
  direction: 'outbound',
  status: 'queued',
  nextAttemptAt: { $lte: now },
  leaseUntil: { $lte: now },
});

export async function createMessaging(db, redis, config, realtime) {
  const conversations = db.collection('conversations');
  const messages = db.collection('messages');
  const workspaces = Object.keys(config.apiKeys);
  await Promise.all([
    messages.createIndex({ workspaceId: 1, clientRef: 1 }, {
      unique: true, partialFilterExpression: { direction: 'outbound' },
    }),
    messages.createIndex({ workspaceId: 1, direction: 1, status: 1, nextAttemptAt: 1, leaseUntil: 1 }),
  ]);

  async function ensureConversation(workspaceId, contact, now) {
    const key = { workspaceId, contact };
    const update = {
      $setOnInsert: { state: 'open', assigneeSub: null, createdAt: now, lastActivityAt: now },
    };
    try {
      return await conversations.findOneAndUpdate(key, update, { upsert: true, returnDocument: 'after' });
    } catch (error) {
      if (error.code !== 11000) throw error;
      return conversations.findOne(key);
    }
  }

  async function reply({ workspace, contact, text, client_ref: clientRef }) {
    const key = { workspaceId: workspace, direction: 'outbound', clientRef };
    const prior = await messages.findOne(key);
    if (prior) {
      await announceStatus(prior, 'queued');
      return;
    }
    const now = new Date();
    const conversation = await ensureConversation(workspace, contact, now);
    try {
      await messages.insertOne({
        ...key, conversationId: conversation._id, contact, text, occurredAt: now,
        status: 'queued', attempts: 0, nextAttemptAt: now, leaseUntil: new Date(0),
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    await conversations.updateOne({ _id: conversation._id }, { $max: { lastActivityAt: now } });
    const stored = await messages.findOne(key);
    if (stored) await announceStatus(stored, 'queued');
  }

  async function claim({ workspace, contact, agent }) {
    const conversation = await ensureConversation(workspace, contact, new Date());
    const result = await conversations.updateOne({
      _id: conversation._id, assigneeSub: { $in: [null, agent] },
    }, { $set: { assigneeSub: agent } });
    if (!result.matchedCount) return false;
    await realtime.publish(workspace, {
      type: 'conversation.assigned', contact, assignee: agent,
    }, 'assigned:' + conversation._id);
    return true;
  }

  function announceStatus(message, status) {
    return realtime.publish(message.workspaceId, {
      type: 'message.status', contact: message.contact, client_ref: message.clientRef, status,
    }, 'status:' + message._id + ':' + status);
  }

  async function onStatus(event) {
    const { status, client_ref: clientRef, message_id: providerMessageId } = event.data ?? {};
    if (!['sent', 'delivered', 'failed'].includes(status) ||
        typeof clientRef !== 'string' || typeof providerMessageId !== 'string') return;
    const message = await messages.findOneAndUpdate({
      direction: 'outbound', workspaceId: event.workspace, clientRef,
      attempts: { $gt: 0 }, status: { $in: ['queued', 'sent', status] },
      $or: [{ providerMessageId }, { providerMessageId: { $exists: false } }],
    }, { $set: { status, providerMessageId } }, { returnDocument: 'after' });
    if (message) await announceStatus(message, status);
  }

  const delayKey = (workspace) => 'switchboard:' + db.databaseName + ':pigeon:' + workspace;

  async function sendOne(workspaceId) {
    const now = new Date();
    const query = { workspaceId, ...ready(now) };
    if (!await messages.findOne(query, { projection: { _id: 1 } })) return;
    // A workspace shares its pacing and Retry-After window across workers.
    if (!await redis.set(delayKey(workspaceId), '1', 'PX', 260, 'NX')) return;
    const leaseId = randomUUID();
    const message = await messages.findOneAndUpdate(query, {
      $set: { leaseId, leaseUntil: new Date(Date.now() + 8000) },
      $inc: { attempts: 1 },
    }, { sort: { nextAttemptAt: 1, _id: 1 }, returnDocument: 'after' });
    if (!message) return;

    let result;
    try {
      result = await fetch(new URL('/v1/messages', config.url), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + config.apiKeys[workspaceId],
          'content-type': 'application/json',
          'idempotency-key': message._id.toString(),
        },
        body: JSON.stringify({ to: message.contact, text: message.text, client_ref: message.clientRef }),
        signal: AbortSignal.timeout(2500),
      });
      if (result.ok) {
        const accepted = await result.json();
        await messages.updateOne({ _id: message._id, leaseId, status: 'queued' }, {
          $set: { status: 'sent', providerMessageId: accepted.id },
        });
        return;
      }
    } catch (error) {
      console.warn('Pigeon send will retry', workspaceId, message._id.toString(), error.name);
    }

    const filter = { _id: message._id, leaseId, status: 'queued' };
    if (result?.status >= 400 && result.status < 500 && result.status !== 429 && result.status !== 408) {
      const failed = await messages.updateOne(filter, { $set: { status: 'failed' } });
      if (failed.modifiedCount) await announceStatus(message, 'failed');
      return;
    }

    let delay = Math.min(8000, 500 * 2 ** Math.min(message.attempts, 4));
    if (result?.status === 429) {
      const seconds = Number(result.headers.get('retry-after'));
      delay = (Number.isFinite(seconds) && seconds > 0 ? seconds : 2) * 1000 + 100;
      await redis.set(delayKey(workspaceId), '1', 'PX', delay);
    }
    await messages.updateOne(filter, {
      $set: { nextAttemptAt: new Date(Date.now() + delay), leaseUntil: new Date(0) },
      $unset: { leaseId: '' },
    });
  }

  function start() {
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const outcomes = await Promise.allSettled(workspaces.map(sendOne));
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') console.error('Reply worker error', outcome.reason);
        }
      } finally {
        busy = false;
      }
    }, 100).unref();
  }

  async function reset() {
    await messages.deleteMany({});
    await conversations.deleteMany({});
    await redis.del(...workspaces.map(delayKey));
    await realtime.reset(workspaces);
  }

  async function snapshot() {
    const data = Object.fromEntries(workspaces.map((id) => [id, { contacts: {}, outbound: Object.create(null) }]));
    const contacts = new Map();
    for await (const conversation of conversations.find()) {
      const workspace = data[conversation.workspaceId];
      if (!workspace) continue;
      const contact = { inbound: [], assignee: conversation.assigneeSub };
      workspace.contacts[conversation.contact] = contact;
      contacts.set(conversation._id.toString(), contact);
    }
    for await (const message of messages.find().sort({ occurredAt: 1, providerMessageId: 1 })) {
      const workspace = data[message.workspaceId];
      if (!workspace) continue;
      if (message.direction === 'outbound') {
        workspace.outbound[message.clientRef] = message.status;
      } else {
        contacts.get(message.conversationId.toString())?.inbound.push(message.providerMessageId);
      }
    }
    return { workspaces: data };
  }

  return { reply, claim, onStatus, reset, snapshot, start };
}
