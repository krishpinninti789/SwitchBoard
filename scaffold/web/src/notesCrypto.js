const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0));

function associatedData(workspace, conversation, noteId, keyId) {
  return new TextEncoder().encode(JSON.stringify([1, workspace, conversation, noteId, keyId]));
}

export function generateNotesKey() {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function importNotesKey(value) {
  const cleaned = value.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(cleaned)) throw new Error('Enter a valid workspace key.');
  const raw = decode(cleaned);
  try {
    if (raw.length !== 32 || encode(raw) !== cleaned) throw new Error('Enter a valid workspace key.');
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const keyId = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));
    return { key, keyId };
  } finally {
    raw.fill(0);
  }
}

export async function createEncryptedNote(text, workspace, conversation, { key, keyId }) {
  const noteId = encode(crypto.getRandomValues(new Uint8Array(16)));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv: nonce, additionalData: associatedData(workspace, conversation, noteId, keyId),
  }, key, new TextEncoder().encode(text));
  return { version: 1, noteId, keyId, nonce: encode(nonce), ciphertext: encode(new Uint8Array(ciphertext)) };
}

export async function readEncryptedNote(note, workspace, conversation, { key, keyId }) {
  if (note.version !== 1 || note.keyId !== keyId) throw new Error('A different workspace key is required.');
  const plain = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: decode(note.nonce), additionalData: associatedData(workspace, conversation, note.noteId, keyId),
  }, key, decode(note.ciphertext));
  return new TextDecoder('utf-8', { fatal: true }).decode(plain);
}
