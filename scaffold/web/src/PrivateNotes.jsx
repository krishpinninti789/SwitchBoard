import { useEffect, useRef, useState } from 'react';
import { createEncryptedNote, generateNotesKey, importNotesKey, readEncryptedNote } from './notesCrypto.js';

export function PrivateNotes({ api, workspace, conversation, revision, workspaceKey, setWorkspaceKey }) {
  const path = '/api/conversations/' + conversation + '/notes?workspace=' + encodeURIComponent(workspace);
  const [page, setPage] = useState(null);
  const [older, setOlder] = useState([]);
  const [olderCursor, setOlderCursor] = useState(undefined);
  const [keyText, setKeyText] = useState('');
  const [generated, setGenerated] = useState(false);
  const [draft, setDraft] = useState('');
  const [texts, setTexts] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(null);

  useEffect(() => {
    let active = true;
    api(path).then((result) => {
      if (active) { setPage(result); setLoadError(''); }
    }).catch((failure) => { if (active) setLoadError(failure.message); });
    return () => { active = false; };
  }, [api, path, revision, refresh]);

  useEffect(() => {
    let active = true;
    setTexts({});
    if (workspaceKey) {
      const notes = [...(page?.items ?? []), ...older];
      Promise.all(notes.map(async (note) => {
        if (note.keyId !== workspaceKey.keyId) return [note.noteId, 'This note needs a different workspace key.'];
        try {
          return [note.noteId, await readEncryptedNote(note, workspace, conversation, workspaceKey)];
        } catch {
          return [note.noteId, 'Unable to decrypt this note.'];
        }
      })).then((entries) => { if (active) setTexts(Object.fromEntries(entries)); });
    }
    return () => { active = false; };
  }, [workspaceKey, workspace, conversation, older, page]);

  async function run(action) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  const next = olderCursor === undefined ? page?.nextCursor : olderCursor;
  const notes = [...new Map([...(page?.items ?? []), ...older].map((note) => [note.noteId, note])).values()];
  if (!globalThis.crypto?.subtle) return <p>Private notes require HTTPS or localhost.</p>;

  return <details className="notes">
    <summary>Private notes</summary>
    {(error || loadError) && <p role="alert">{error || loadError}</p>}
    {!workspaceKey ? <form onSubmit={(event) => {
      event.preventDefault();
      run(async () => {
        setWorkspaceKey(await importNotesKey(keyText));
        setKeyText('');
        setGenerated(false);
      });
    }}>
      <label htmlFor="workspace-note-key">Workspace notes key</label>
      <input id="workspace-note-key" type={generated ? 'text' : 'password'} autoComplete="off" spellCheck="false"
        value={keyText} onChange={(event) => setKeyText(event.target.value)} />
      {generated && <p>Copy this key and share it with your workspace through a trusted channel before unlocking.</p>}
      <div className="controls">
        <button type="button" disabled={busy} onClick={() => { setKeyText(generateNotesKey()); setGenerated(true); }}>Generate key</button>
        <button disabled={busy || !keyText.trim()}>Unlock notes</button>
      </div>
    </form> : <form onSubmit={(event) => {
      event.preventDefault();
      if (busy || !draft.trim()) return;
      run(async () => {
        if (pending.current?.text !== draft || pending.current.keyId !== workspaceKey.keyId) {
          pending.current = { text: draft, keyId: workspaceKey.keyId, body: await createEncryptedNote(draft, workspace, conversation, workspaceKey) };
        }
        await api(path, 'POST', pending.current.body);
        pending.current = null;
        setDraft('');
        setRefresh((value) => value + 1);
      });
    }}>
      <button type="button" disabled={busy} onClick={() => {
        setWorkspaceKey(null); setTexts({}); setDraft(''); pending.current = null;
      }}>Lock notes</button>
      <label htmlFor="private-note">Add a private note</label>
      <textarea id="private-note" rows={3} maxLength={2000} disabled={busy} value={draft} onChange={(event) => setDraft(event.target.value)} />
      <button disabled={busy || !draft.trim()}>Save note</button>
    </form>}
    {page && notes.length === 0 && <p>No private notes yet.</p>}
    {notes.length > 0 && <ul className="note-list">
      {notes.map((note) => <li key={note.noteId}>
        <p>{workspaceKey ? texts[note.noteId] ?? 'Decrypting…' : 'Encrypted note'}</p>
        <small>{note.authorSub} · {new Date(note.createdAt).toLocaleString()}</small>
      </li>)}
    </ul>}
    {next && <button disabled={busy} onClick={() => run(async () => {
      const result = await api(path + '&before=' + encodeURIComponent(next));
      setOlder((items) => [...items, ...result.items]);
      setOlderCursor(result.nextCursor);
    })}>Load older notes</button>}
  </details>;
}
