import { randomUUID } from 'node:crypto';
import { workspaceEvent } from '../eventRelay.js';

const finishSend = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return end
if tonumber(ARGV[2]) > 0 then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return redis.call('DEL', KEYS[1])
`;

function statusEvent(contact, clientRef, status) {
  return workspaceEvent({ type: 'message.status', contact, client_ref: clientRef, status });
}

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
    if (await messages.findOne(key, { projection: { _id: 1 } })) return;
    const now = new Date();
    const conversation = await ensureConversation(workspace, contact, now);
    try {
      await messages.insertOne({
        ...key, conversationId: conversation._id, contact, text, occurredAt: now,
        status: 'queued', attempts: 0, nextAttemptAt: now, leaseUntil: new Date(0),
        pendingEvents: [statusEvent(contact, clientRef, 'queued')],
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    await conversations.updateOne({ _id: conversation._id }, { $max: { lastActivityAt: now } });
  }

  async function claim({ workspace, contact, agent }) {
    const conversation = await ensureConversation(workspace, contact, new Date());
    const key = { _id: conversation._id, workspaceId: workspace };
    const result = await conversations.updateOne({ ...key, assigneeSub: null }, {
      $set: { assigneeSub: agent },
      $push: { pendingEvents: workspaceEvent({ type: 'conversation.assigned', contact, assignee: agent }) },
    });
    return result.matchedCount === 1 || Boolean(await conversations.findOne({ ...key, assigneeSub: agent }));
  }

  async function onStatus(event) {
    const { status, client_ref: clientRef, message_id: providerMessageId } = event.data ?? {};
    if (!['sent', 'delivered', 'failed'].includes(status) ||
        typeof clientRef !== 'string' || typeof providerMessageId !== 'string') return;
    const eligible = {
      direction: 'outbound', workspaceId: event.workspace, clientRef,
      attempts: { $gt: 0 }, status: { $in: status === 'sent' ? ['queued'] : ['queued', 'sent'] },
      $or: [{ providerMessageId }, { providerMessageId: { $exists: false } }],
    };
    const message = await messages.findOne(eligible, { projection: { contact: 1 } });
    if (!message) return;
    await messages.updateOne({ _id: message._id, ...eligible }, {
      $set: { status, providerMessageId },
      $push: { pendingEvents: statusEvent(message.contact, clientRef, status) },
    });
  }

  const delayKey = (workspace) => 'switchboard:' + db.databaseName + ':pigeon:' + workspace;

  async function sendOne(workspaceId) {
    const now = new Date();
    const query = { workspaceId, ...ready(now) };
    if (!await messages.findOne(query, { projection: { _id: 1 } })) return;
    // Keep the workspace locked until the provider response sets its cooldown.
    const leaseId = randomUUID();
    const key = delayKey(workspaceId);
    if (!await redis.set(key, leaseId, 'PX', 6000, 'NX')) return;
    const startedAt = Date.now();
    let cooldown = 0;
    try {
      cooldown = await dispatch(workspaceId, query, leaseId);
    } finally {
      await redis.eval(finishSend, 1, key, leaseId, Math.max(cooldown ?? 0, 260 - (Date.now() - startedAt)));
    }
  }

  async function dispatch(workspaceId, query, leaseId) {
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
        if (typeof accepted.id !== 'string' || !accepted.id) throw new Error('Missing Pigeon message id');
        await messages.updateOne({ _id: message._id, leaseId, status: 'queued' }, {
          $set: { status: 'sent', providerMessageId: accepted.id },
          $push: { pendingEvents: statusEvent(message.contact, message.clientRef, 'sent') },
        });
        return;
      }
    } catch (error) {
      console.warn('Pigeon send will retry', workspaceId, message._id.toString(), error.name);
    }

    const filter = { _id: message._id, leaseId, status: 'queued' };
    if (result?.status >= 400 && result.status < 500 && result.status !== 429 && result.status !== 408) {
      await messages.updateOne(filter, {
        $set: { status: 'failed' },
        $push: { pendingEvents: statusEvent(message.contact, message.clientRef, 'failed') },
      });
      return;
    }

    let delay = Math.min(8000, 500 * 2 ** Math.min(message.attempts, 4));
    if (result?.status === 429) {
      const seconds = Number(result.headers.get('retry-after'));
      delay = (Number.isFinite(seconds) && seconds > 0 ? seconds : 2) * 1000 + 100;

    }
    await messages.updateOne(filter, {
      $set: { nextAttemptAt: new Date(Date.now() + delay), leaseUntil: new Date(0) },
      $unset: { leaseId: '' },
    });
    return result?.status === 429 ? delay : 0;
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
    await db.collection('notes').deleteMany({});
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
