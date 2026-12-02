import { WebSocket, WebSocketServer } from 'ws';

const append = `
if ARGV[1] ~= '' and redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return end
local tail = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
local seq = 1
if #tail > 0 then seq = tonumber(string.match(tail[1][1], '^%d+')) + 1 end
redis.call('XADD', KEYS[1], tostring(seq) .. '-0', 'event', ARGV[2])
if ARGV[1] ~= '' then redis.call('HSET', KEYS[2], ARGV[1], seq) end
return seq
`;

export function createRealtime(redis, namespace, webOrigin) {
  const key = (workspace) => 'switchboard:' + namespace + ':events:' + workspace;
  const dedup = (workspace) => key(workspace) + ':dedup';

  async function publish(workspace, event, id = '') {
    await redis.eval(append, 2, key(workspace), dedup(workspace), id, JSON.stringify(event));
  }

  async function reset(workspaces) {
    if (workspaces.length) await redis.del(...workspaces.flatMap((id) => [key(id), dedup(id)]));
  }

  function attach(server, auth) {
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
    async function upgrade(req, socket, head) {
      const reject = (status) => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws') return reject('404 Not Found');
      if (req.headers.origin && req.headers.origin !== new URL(webOrigin).origin) return reject('403 Forbidden');
      const workspace = url.searchParams.get('workspace');
      const after = url.searchParams.get('after');
      if (!workspace || (after !== null && (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))))) {
        return reject('400 Bad Request');
      }
      const session = await auth.readSession(req.headers.cookie);
      if (!session) return reject('401 Unauthorized');
      if (!session.workspaces.some(({ id }) => id === workspace)) return reject('403 Forbidden');
      const stream = key(workspace);
      const tail = after === null ? await redis.xrevrange(stream, '+', '-', 'COUNT', 1) : null;
      let cursor = after === null ? tail[0]?.[0] ?? '0-0' : Number(after) + '-0';
      if (socket.destroyed) return;
      sockets.handleUpgrade(req, socket, head, (ws) => {
        let polling = false;
        let checkSessionAt = Date.now() + 15000;
        let alive = true;
        ws.on('pong', () => { alive = true; });
        ws.on('error', () => ws.terminate());
        const timer = setInterval(async () => {
          if (polling || ws.readyState !== WebSocket.OPEN) return;
          polling = true;
          try {
            if (Date.now() >= checkSessionAt) {
              if (!alive || !await auth.readSession(req.headers.cookie)) return ws.terminate();
              alive = false;
              ws.ping();
              checkSessionAt = Date.now() + 15000;
            }
            if (ws.bufferedAmount > 256 * 1024) return ws.terminate();
            const rows = await redis.xrange(stream, '(' + cursor, '+', 'COUNT', 100);
            if (ws.readyState !== WebSocket.OPEN) return;
            for (const [id, [, json]] of rows) {
              ws.send(JSON.stringify({ ...JSON.parse(json), seq: Number(id.split('-')[0]) }));
              cursor = id;
            }
          } catch (error) {
            console.error('Workspace stream failed', error.message);
            ws.close(1011);
          } finally {
            polling = false;
          }
        }, 150);
        timer.unref();
        ws.once('close', () => clearInterval(timer));
      });
    }

    server.on('upgrade', (req, socket, head) => {
      const fail = () => socket.destroy();
      socket.on('error', fail);
      upgrade(req, socket, head).catch((error) => {
        console.error('WebSocket upgrade failed', error.message);
        socket.destroy();
      }).finally(() => socket.off('error', fail));
    });
  }

  return { publish, reset, attach };
}
