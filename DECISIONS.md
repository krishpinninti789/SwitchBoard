# Implementation decisions

- Reused the provided Express and React packages, native MongoDB driver, and Compose services. The new webhook route is ES-module JavaScript and the existing TypeScript entry point mounts it.
- Pigeon signatures are checked against the raw body before parsing. Workspace and contact identify a conversation. MongoDB unique indexes deduplicate inbound events and provider messages, and activity timestamps only move forward.
- Readiness waits for MongoDB and the inbound indexes. The server typecheck and a live simulator smoke check passed. The simulator's message ID matched exactly one MongoDB record.
- Outbound replies, delivery status processing, atomic claims, and grader endpoints are next. The inbound slice does not yet have a durable processing journal. A failure between the conversation and message writes can leave an empty conversation until Pigeon retries.
- Login, the React inbox, WebSocket replay, and multi-instance recovery remain pending. Encrypted notes, search, and billing are deferred until core messaging works. The full grader report and original AI transcript exports are submission deliverables and are pending.
