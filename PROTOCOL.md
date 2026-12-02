# Private notes protocol

## Keys and data

An agent generates a random 256-bit workspace key in the browser. They copy it to an approved channel outside Switchboard and share it with the agents who should read the notes. Each agent pastes the key into the browser to unlock notes. After import, Switchboard holds a nonextractable Web Crypto key in memory. It clears its reference when the agent locks notes, switches workspaces, signs out, or reloads. Use a different generated key for each workspace.

The browser encrypts UTF-8 note text with AES-256-GCM and a fresh random 96-bit nonce. The authenticated data is the UTF-8 JSON encoding of `[1, workspaceId, conversationId, noteId, keyId]`. The note ID is a random 128-bit value and the key ID is the SHA-256 digest of the random key. IDs, nonce, and ciphertext use unpadded base64url. The ciphertext includes the authentication tag. The server receives those fields, verifies workspace membership, and attaches the author subject and timestamp. It stores workspace and conversation IDs, author, timestamps, and the encrypted packet. It has no key recovery service. The note and its event are never sent to Pigeon.

Use a fresh key for future notes when membership changes. Old notes require the original key. Key distribution, rotation, and secure storage outside the app are manual.

## Threats outside the protocol

1. A compromised browser, extension, or server that serves altered frontend JavaScript can capture a key or note while an agent uses it. Use a trusted deployment over HTTPS.
2. An agent with the shared key can copy plaintext, share the key, and continue to read ciphertext they previously obtained. Rotation covers future notes. Shared keys also provide no cryptographic proof that a specific agent wrote a note.
3. Storage operators can see routing metadata, authors, times, sizes, and note counts. They can suppress or delete notes, or replay a previously valid packet in its original context. AES-GCM verifies the note and its context, while availability and freshness depend on the application.
