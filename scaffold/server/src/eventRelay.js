import { randomUUID } from 'node:crypto';

export const workspaceEvent = (frame) => ({ id: randomUUID(), frame });

export async function createEventRelay(db, realtime) {
  const collections = [db.collection('messages'), db.collection('conversations'), db.collection('notes')];
  await Promise.all(collections.map((collection) => collection.createIndex(
    { 'pendingEvents.0': 1 }, { partialFilterExpression: { 'pendingEvents.0': { $exists: true } } },
  )));


  async function drain(collection) {
    const pending = await collection.find({ 'pendingEvents.0': { $exists: true } }, {
      projection: { workspaceId: 1, pendingEvents: 1 }, limit: 100,
    }).toArray();
    for (const record of pending) {
      for (const event of record.pendingEvents) {
        await realtime.publish(record.workspaceId, event.frame, event.id);
        await collection.updateOne({ _id: record._id }, { $pull: { pendingEvents: { id: event.id } } });
      }
    }
  }

  function start() {
    let running;
    const timer = setInterval(() => {
      if (running) return;
      running = Promise.allSettled(collections.map(drain)).then((results) => {
        for (const result of results) {
          if (result.status === 'rejected') console.error('Workspace event relay failed', result.reason.message);
        }
      }).finally(() => {
        running = undefined;
      });
    }, 150);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await running;
    };
  }
  return { start };
}
