import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import express from 'express';
import { Redis } from 'ioredis';
import { MongoClient } from 'mongodb';
import { createEventRelay, workspaceEvent } from '../src/eventRelay.js';
import { createMessaging } from '../src/messaging/outbound.js';
import { createPigeonRouter } from '../src/messaging/pigeon.js';
import { createRealtime } from '../src/realtime.js';

const workspace = 'ws_acme';
const contact = '+14155550101';
const secret = 'local-webhook-test-secret';

async function fixtures(t) {
  const name = 'switchboard_test_' + randomUUID().replaceAll('-', '');
  const mongo = new MongoClient(process.env.MONGO_URL ?? 'mongodb://localhost:27017', {
    serverSelectionTimeoutMS: 3000,
  });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
    lazyConnect: true,
    retryStrategy: () => null,
  });
  const db = mongo.db(name);
  const realtime = createRealtime(redis, name, 'http://localhost:5173');
  t.after(async () => {
    try {
      await Promise.all([
        db.dropDatabase(),
        redis.status === 'ready' && realtime.reset([workspace]),
      ]);
    } finally {
      redis.disconnect();
      await mongo.close();
    }
  });
  await Promise.all([mongo.connect(), redis.connect()]);
  return { db, name, redis, realtime };
}

function signed(raw, { age = 0, key = secret } = {}) {
  const timestamp = Math.floor(Date.now() / 1000) - age;
  const signature = createHmac('sha256', key).update(timestamp + '.' + raw).digest('hex');
  return 't=' + timestamp + ',v1=' + signature;
}

test('Pigeon webhook verifies the raw body and acknowledges duplicates and ignored events', async (t) => {
  const { db, redis, realtime } = await fixtures(t);
  const config = { apiKeys: { [workspace]: 'unused-local-key' }, webhookSecret: secret };
  const messaging = await createMessaging(db, redis, config, realtime);
  const app = express();
  app.use('/webhooks/pigeon', await createPigeonRouter(db, config, messaging.onStatus));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/webhooks/pigeon';
  const payload = {
    id: 'evt_first', type: 'message.inbound', workspace, occurred_at: '2026-11-18T09:30:00.123Z',
    data: { message_id: 'pmsg_first', from: contact, text: 'Can you help?' },
  };
  const raw = JSON.stringify(payload);
  async function post(body, signature) {
    const headers = { 'content-type': 'application/json' };
    if (signature !== undefined) headers['x-pigeon-signature'] = signature;
    const response = await fetch(endpoint, { method: 'POST', body, headers });
    return response.status;
  }

  assert.equal(await post(raw), 401);
  assert.equal(await post(raw, 't=bad,v1=invalid'), 401);
  assert.equal(await post(raw + ' ', signed(raw)), 401);
  assert.equal(await post(raw, signed(raw, { key: 'other-key' })), 401);
  assert.equal(await post(raw, signed(raw, { age: 301 })), 401);
  assert.equal(await post('{', signed('{')), 400);

  for (const ignored of [
    { ...payload, type: 'new.provider.event' },
    { ...payload, workspace: 'ws_unknown' },
    { ...payload, type: 'message.status', data: { message_id: 'unknown', client_ref: 'unknown', status: 'delivered' } },
  ]) {
    const body = JSON.stringify(ignored);
    assert.equal(await post(body, signed(body)), 204);
  }

  const responses = await Promise.all([post(raw, signed(raw, { age: 295 })), post(raw, signed(raw))]);
  assert.deepEqual(responses, [204, 204]);
  assert.equal(await db.collection('messages').countDocuments(), 1);
  assert.equal(await db.collection('conversations').countDocuments(), 1);
  const message = await db.collection('messages').findOne({ providerMessageId: 'pmsg_first' });
  assert.equal(message.pendingEvents.length, 1);
  assert.equal(message.pendingEvents[0].frame.message_id, 'pmsg_first');
});

test('concurrent relays recover pending frames without replaying one already published', async (t) => {
  const { db, name, redis, realtime } = await fixtures(t);
  const first = workspaceEvent({ type: 'message.status', status: 'sent' });
  const second = workspaceEvent({ type: 'message.status', status: 'delivered' });
  const messages = db.collection('messages');
  const { insertedId } = await messages.insertOne({ workspaceId: workspace, pendingEvents: [first, second] });

  await realtime.publish(workspace, first.frame, first.id);
  const relays = await Promise.all([createEventRelay(db, realtime), createEventRelay(db, realtime)]);
  const stop = relays.map((relay) => relay.start());
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      if ((await messages.findOne({ _id: insertedId })).pendingEvents.length === 0) break;
      await wait(150);
    }
    assert.deepEqual((await messages.findOne({ _id: insertedId })).pendingEvents, []);
    const frames = await redis.xrange('switchboard:' + name + ':events:' + workspace, '-', '+');
    assert.deepEqual(frames.map(([id, [, json]]) => [id, JSON.parse(json).status]), [
      ['1-0', 'sent'],
      ['2-0', 'delivered'],
    ]);
  } finally {
    await Promise.all(stop.map((dispose) => dispose()));
  }
});
