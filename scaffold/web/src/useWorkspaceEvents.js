import { useEffect, useState } from 'react';

export function useWorkspaceEvents(workspace) {
  const [revision, setRevision] = useState(0);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let active = true;
    let socket;
    let seq;
    let retry;
    let refresh;
    let backoff = 500;

    function invalidate() {
      if (refresh !== undefined) return;
      refresh = setTimeout(() => {
        refresh = undefined;
        if (active) setRevision((value) => value + 1);
      }, 150);
    }

    function connect() {
      const url = new URL('/ws', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('workspace', workspace);
      if (seq !== undefined) url.searchParams.set('after', String(seq));
      socket = new WebSocket(url);
      socket.onopen = () => {
        if (!active) return;
        setConnected(true);
        backoff = 500;
        invalidate();
      };
      socket.onmessage = ({ data }) => {
        if (!active) return;
        try {
          const frame = JSON.parse(data);
          if (!Number.isSafeInteger(frame.seq) || (seq !== undefined && frame.seq <= seq)) return;
          seq = frame.seq;
          invalidate();
        } catch {
          socket.close();
        }
      };
      socket.onclose = () => {
        if (!active) return;
        setConnected(false);
        retry = setTimeout(connect, backoff);
        backoff = Math.min(8000, backoff * 2);
      };
    }

    connect();
    return () => {
      active = false;
      clearTimeout(retry);
      clearTimeout(refresh);
      if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
      else socket?.close();
    };
  }, [workspace]);

  return { revision, connected };
}
