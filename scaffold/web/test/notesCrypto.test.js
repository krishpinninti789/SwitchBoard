import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEncryptedNote, generateNotesKey, importNotesKey, readEncryptedNote } from '../src/notesCrypto.js';

test('private notes decrypt with a shared key and authenticate their conversation context', async () => {
  const shared = generateNotesKey();
  const sender = await importNotesKey(shared);
  const reader = await importNotesKey(shared);
  const other = await importNotesKey(generateNotesKey());
  const workspace = 'ws_acme';
  const conversation = 'conversation-1';
  const text = 'Follow up about the café order';
  const note = await createEncryptedNote(text, workspace, conversation, sender);
  const nextNote = await createEncryptedNote(text, workspace, conversation, sender);

  assert.equal(sender.key.extractable, false);
  assert.notEqual(note.nonce, nextNote.nonce);
  assert.deepEqual(Object.keys(note).sort(), ['ciphertext', 'keyId', 'nonce', 'noteId', 'version']);
  assert.equal(await readEncryptedNote(note, workspace, conversation, reader), text);
  await assert.rejects(readEncryptedNote(note, workspace, conversation, other));
  await assert.rejects(readEncryptedNote(note, workspace, 'conversation-2', reader));
  await assert.rejects(readEncryptedNote(note, 'ws_globex', conversation, reader));

  const ciphertext = (note.ciphertext[0] === 'A' ? 'B' : 'A') + note.ciphertext.slice(1);
  await assert.rejects(readEncryptedNote({ ...note, ciphertext }, workspace, conversation, reader));
});
