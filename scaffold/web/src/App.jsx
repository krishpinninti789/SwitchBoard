import { useEffect, useRef, useState } from 'react';
import './inbox.css';
import { PrivateNotes } from './PrivateNotes.jsx';
import { useWorkspaceEvents } from './useWorkspaceEvents.js';

async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) {
    const error = new Error(response.status === 409 ? 'Another agent already claimed this conversation.' :
      response.status === 401 ? 'Your session expired. Sign in again.' : 'The request failed. Try again.');
    error.status = response.status;
    throw error;
  }
  if (response.headers.get('content-type')?.includes('application/json')) return response.json();
}

export function App() {
  const [agent, setAgent] = useState(undefined);
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api('/api/me').then((session) => {
      if (!active) return;
      setAgent(session);
      setWorkspace(session.workspaces[0]?.id ?? '');
    }).catch((failure) => {
      if (!active) return;
      setAgent(null);
      if (failure.status !== 401) setError(failure.message);
    });
    return () => { active = false; };
  }, []);
  if (agent === undefined) return <main className="login">Loading Switchboard…</main>;
  if (!agent) return <main className="login">
    <h1>Switchboard</h1>
    {(error || new URLSearchParams(location.search).has('login')) && <p role="alert">{error || 'Sign-in failed. Try again.'}</p>}
    <a className="primary" href="/auth/login">Sign in</a>
  </main>;
  return <>
    <header className="bar">
      <h1>Switchboard</h1>
      <label>Workspace <select value={workspace} onChange={(event) => setWorkspace(event.target.value)}>
        {agent.workspaces.map(({ id }) => <option key={id} value={id}>{id}</option>)}
      </select></label>
      <button onClick={async () => {
        try {
          await api('/auth/logout', 'POST');
          setAgent(null);
          setError('');
        } catch (failure) {
          setError(failure.message);
        }
      }}>Sign out</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {workspace ? <Inbox key={workspace} workspace={workspace} agent={agent.sub} /> : <p>No workspaces are available.</p>}
  </>;
}

function Inbox({ workspace, agent }) {
  const { revision, connected } = useWorkspaceEvents(workspace);
  const [workspaceKey, setWorkspaceKey] = useState(null);
  const query = '?workspace=' + encodeURIComponent(workspace);
  const [page, setPage] = useState(null);
  const [cursor, setCursor] = useState('');
  const [history, setHistory] = useState([]);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let busy = false;
    async function load() {
      if (busy) return;
      busy = true;
      try {
        const result = await api('/api/conversations' + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
        if (!active) return;
        setPage(result);
        setSelected((current) => result.items.find((item) => item._id === current?._id) ?? current);
        setError('');
      } catch (failure) {
        if (active) setError(failure.message);
      } finally {
        busy = false;
      }
    }
    load();
    const timer = setInterval(load, connected ? 15000 : 2500);
    return () => { active = false; clearInterval(timer); };
  }, [query, cursor, revision, connected]);

  return <main className="layout">
    <aside>
      <h2>Inbox</h2><small role="status">{connected ? 'Live' : 'Connecting to live updates…'}</small>
      {error && <p role="alert">{error}</p>}
      {!page && !error && <p>Loading conversations…</p>}
      {page?.items.length === 0 && <p>No conversations on this page.</p>}
      <ul className="chats">
        {page?.items.map((item) => <li key={item._id}>
          <button aria-pressed={selected?._id === item._id} onClick={() => setSelected(item)}>
            <strong>{item.contact}</strong><span>{item.state} · {item.assigneeSub === agent ? 'Assigned to you' : item.assigneeSub ?? 'Unassigned'}</span>
          </button>
        </li>)}
      </ul>
      <div className="controls">
        {history.length > 0 && <button onClick={() => {
          setCursor(history.at(-1));
          setHistory(history.slice(0, -1));
        }}>Previous</button>}
        {page?.nextCursor && <button onClick={() => {
          setHistory([...history, cursor]);
          setCursor(page.nextCursor);
        }}>Next</button>}
      </div>
    </aside>
    {selected ? <Chat key={selected._id} chat={selected} query={query} agent={agent} update={setSelected} revision={revision} connected={connected} workspace={workspace} workspaceKey={workspaceKey} setWorkspaceKey={setWorkspaceKey} /> :
      <section className="detail"><p>Select a conversation to view its messages.</p></section>}
  </main>;
}

function Chat({ chat, query, agent, update, revision, connected, workspace, workspaceKey, setWorkspaceKey }) {
  const base = '/api/conversations/' + chat._id;
  const [page, setPage] = useState(null);
  const [older, setOlder] = useState([]);
  const [olderCursor, setOlderCursor] = useState(undefined);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const pending = useRef(null);
  useEffect(() => {
    let active = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const result = await api(base + '/messages' + query);
        if (active) {
          setPage(result);
          setLoadError('');
        }
      } catch (failure) {
        if (active) setLoadError(failure.message);
      } finally {
        loading = false;
      }
    }
    load();
    const timer = setInterval(load, connected ? 15000 : 1500);
    return () => { active = false; clearInterval(timer); };
  }, [base, query, revision, connected]);

  async function act(action) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  const next = olderCursor === undefined ? page?.nextCursor : olderCursor;
  const timeline = [...new Map([...older, ...(page?.items ?? [])].map((message) => [message._id, message])).values()]
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a._id.localeCompare(b._id));
  return <section className="detail" aria-label="Conversation">
    <div className="chat-header">
      <div><h2>{chat.contact}</h2><p>{chat.assigneeSub === agent ? 'Assigned to you' : chat.assigneeSub ?? 'Unassigned'}</p></div>
      <div className="controls">
        <button disabled={busy || Boolean(chat.assigneeSub)} onClick={() => act(async () => {
          await api(base + '/claim' + query, 'POST');
          update((current) => current?._id === chat._id ? { ...current, assigneeSub: agent } : current);
        })}>Claim</button>
        <label>Status <select value={chat.state} disabled={busy} onChange={(event) => {
          const state = event.target.value;
          act(async () => {
            await api(base + query, 'PATCH', { state });
            update((current) => current?._id === chat._id ? { ...current, state } : current);
          });
        }}><option value="open">Open</option><option value="pending">Pending</option><option value="closed">Closed</option></select></label>
      </div>
    </div>
    {(error || loadError) && <p role="alert">{error || loadError}</p>}
    {next && <button disabled={busy} onClick={() => act(async () => {
      const result = await api(base + '/messages' + query + '&before=' + encodeURIComponent(next));
      setOlder((items) => [...result.items, ...items]);
      setOlderCursor(result.nextCursor);
    })}>Load older messages</button>}
    <ol className="timeline" aria-label="Messages">
      {timeline.map((message) => <li className={message.direction} key={message._id}>
        <p>{message.text}</p><small>{new Date(message.occurredAt).toLocaleString()}{message.status ? ' · ' + message.status : ''}</small>
      </li>)}
    </ol>
    {page && timeline.length === 0 && <p>No messages yet.</p>}
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!draft.trim() || busy) return;
      if (pending.current?.text !== draft) pending.current = { text: draft, client_ref: crypto.randomUUID() };
      act(async () => {
        await api(base + '/replies' + query, 'POST', pending.current);
        pending.current = null;
        setDraft('');
      });
    }}>
      <label htmlFor="reply">Reply</label>
      <textarea id="reply" value={draft} maxLength={4000} disabled={busy} onChange={(event) => setDraft(event.target.value)} rows={3} />
      <button className="primary" disabled={busy || !draft.trim()}>Send reply</button>
    </form>
    <PrivateNotes api={api} workspace={workspace} conversation={chat._id} revision={revision} workspaceKey={workspaceKey} setWorkspaceKey={setWorkspaceKey} />
  </section>;
}
