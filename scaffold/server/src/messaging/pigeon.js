import { createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';

function hasValidSignature(body, header, secret) {
  const match = /^t=(\d+),v1=([a-f\d]{64})$/i.exec(header ?? '');
  if (!match || !Buffer.isBuffer(body)) return false;

  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) {
    return false;
  }

  const expected = createHmac('sha256', secret).update(match[1] + '.').update(body).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

export async function createPigeonRouter(db, config, onStatus, publish) {
  const conversations = db.collection('conversations');
  const messages = db.collection('messages');
  await Promise.all([
    conversations.createIndex({ workspaceId: 1, contact: 1 }, { unique: true }),
    messages.createIndex(
      { workspaceId: 1, providerMessageId: 1 },
      { unique: true, partialFilterExpression: { direction: 'inbound' } },
    ),
    messages.createIndex(
      { workspaceId: 1, providerEventId: 1 },
      { unique: true, partialFilterExpression: { direction: 'inbound' } },
    ),
  ]);

  const router = express.Router();
  router.post('/', express.raw({ type: () => true, limit: '256kb', inflate: false }), async (req, res, next) => {
    if (!hasValidSignature(req.body, req.get('x-pigeon-signature'), config.webhookSecret)) {
      return res.sendStatus(401);
    }

    let event;
    try {
      event = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.sendStatus(400);
    }

    if (!event || typeof event.type !== 'string' || typeof event.workspace !== 'string') {
      return res.sendStatus(400);
    }
    const { workspace: workspaceId, data } = event;
    if (!Object.hasOwn(config.apiKeys, workspaceId)) return res.sendStatus(204);
    if (event.type === 'message.status') {
      try {
        await onStatus(event);
        return res.sendStatus(204);
      } catch (error) {
        return next(error);
      }
    }
    if (event.type !== 'message.inbound') return res.sendStatus(204);

    const occurredAt = new Date(event.occurred_at);
    if (typeof event.id !== 'string' || !event.id ||
        typeof data?.message_id !== 'string' || !data.message_id ||
        typeof data?.from !== 'string' || !/^\+[1-9]\d{1,14}$/.test(data.from) ||
        typeof data?.text !== 'string' || typeof event.occurred_at !== 'string' ||
        Number.isNaN(occurredAt.getTime())) {
      return res.sendStatus(400);
    }

    try {
      const existing = await messages.findOne({
        workspaceId,
        direction: 'inbound',
        $or: [{ providerEventId: event.id }, { providerMessageId: data.message_id }],
      });
      const announce = (messageId) => publish(workspaceId, {
        type: 'message.inbound', contact: data.from, message_id: messageId,
      }, 'inbound:' + messageId);
      if (existing) {
        await announce(existing.providerMessageId);
        return res.sendStatus(204);
      }

      const key = { workspaceId, contact: data.from };
      const update = {
        $setOnInsert: { state: 'open', assigneeSub: null, createdAt: new Date() },
        $max: { lastActivityAt: occurredAt },
      };
      let conversation;
      try {
        conversation = await conversations.findOneAndUpdate(key, update, { upsert: true, returnDocument: 'after' });
      } catch (error) {
        if (error.code !== 11000) throw error;
        conversation = await conversations.findOneAndUpdate(key, update, { returnDocument: 'after' });
      }

      try {
        await messages.insertOne({
          workspaceId,
          conversationId: conversation._id,
          direction: 'inbound',
          providerEventId: event.id,
          providerMessageId: data.message_id,
          text: data.text,
          occurredAt,
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
      await announce(data.message_id);
      return res.sendStatus(204);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
