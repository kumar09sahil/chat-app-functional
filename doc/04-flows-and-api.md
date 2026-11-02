# 4. Feature Logic, API, and Realtime Flows

## 4.1 Account registration and login

Registration flow:

1. The UI asks for first/last name and contact; the username suggestion endpoint proposes unused normalized names.
2. The browser submits `POST /api/v1/auth/register` with username and password.
3. The API normalizes username to lowercase, checks required fields and password length (at least eight characters), hashes the password with bcrypt cost 12, and inserts a PostgreSQL row.
4. PostgreSQL unique constraints/indexes are the final arbiter for username/contact conflicts. The API returns 409 for conflict.
5. The API signs a 12-hour JWT and returns it with the public user object. The frontend stores these in localStorage.

Login verifies bcrypt against the stored hash. Deactivated users must use the reactivation action; deleted accounts cannot reactivate. Do not claim password hashing encrypts a password: bcrypt is a one-way password hashing function designed to make offline guessing more expensive.

## 4.2 Account lifecycle and token revocation

- Profile updates change first and last name only; username/contact are read-only in the UI.
- Password change verifies the old password, stores a new bcrypt hash, increments `auth_version`, disconnects current sockets, and returns a replacement JWT.
- Deactivation checks the password, sets status to `deactivated`, increments auth version, and disconnects sockets. Reactivation requires valid contact/password and creates a new versioned token.
- Deletion is an anonymization operation, not a physical row delete: it replaces username/contact, clears name/photo, overwrites password hash with a random value, sets status to deleted, and increments auth version. This preserves foreign-key history while removing direct identifiers.
- Profile photos are capped at 5 MiB and accepted as image media; prior photo metadata/file is removed after replacement.

## 4.3 Conversation creation and membership

For a direct conversation, the client sends exactly one other member ID. For a group, it sends a title and optional member IDs. The server includes the creator, deduplicates IDs, inserts the conversation and membership rows in a PostgreSQL transaction, then emits `conversation:added` to each member's user room. The creator is assigned admin; other initial members are regular members.

Only a group admin can add members. Leaving removes the current user's membership and removes their sockets from the conversation room. Membership is checked on each message/media API call and before a socket joins a room. This keeps authorization tied to PostgreSQL rather than trusting client-provided conversation IDs.

## 4.4 Message send and read history

Message body text is capped at 4,000 characters. At least text or one attachment must be present; at most 10 attachment IDs can be linked. The route verifies membership and, for attachments, verifies each asset belongs to both this conversation and this sender. Mongo stores the message. The route then transactionally updates `conversations.last_message_id`/`updated_at` and inserts an outbox record.

History uses a cursor rather than a page number. The API clamps page size to 1–100, fetches one extra document to determine whether more exists, and returns `nextCursor`. The frontend loads older pages and merges without duplicate IDs. This is more stable and efficient than offset pagination as conversations grow.

Read cursor route checks membership and ensures the message exists in the same conversation, then stores its ID on the membership row. It is a single last-read position, not per-message delivery receipts or a complete read-receipt subsystem.

Message deletion is sender-only and soft. It creates a `chat.message.deleted` outbox event; the consumer fetches the updated Mongo document and broadcasts `message:deleted`.

## 4.5 Media upload and retrieval

Uploads use raw request bodies, not base64 in JSON. The server validates an allowlist of image/video/audio/document MIME types, sanitizes the supplied filename, enforces a byte limit while streaming, writes a generated UUID key using exclusive file creation, then inserts metadata into PostgreSQL. The streaming transform enforces actual bytes even if `Content-Length` is absent or dishonest. If the write or metadata insert fails, the target file is removed.

Chat uploads have a 25 MiB limit and profile photos 5 MiB. Message documents contain only small metadata references. Downloads require authentication and conversation membership, then stream the file from disk; images/video/audio are served inline, other files as attachment. `X-Content-Type-Options: nosniff` is set.

The frontend fetches bytes with the auth header and creates a Blob URL. This is why a normal `<img src="...">` alone is insufficient for these protected assets: the image element cannot conveniently attach the bearer header.

For a production object-storage evolution, keep the API authorization and metadata model, but replace local disk adapter with an open-source S3-compatible service such as MinIO. In Compose, a named volume survives container replacement but is not a distributed file system or backup strategy.

## 4.6 Socket.IO authentication, presence, typing

The browser connects with a JWT in the Socket.IO handshake. The backend validates it and joins a per-user room. On connection, it records socket IDs in a Redis set with a TTL and updates a sorted set of online user IDs with expiration timestamps. A 25-second heartbeat refreshes the 60-second lease. Multiple tabs are supported: a user becomes offline only after the final socket ID is removed.

Typing events check membership. `typing:start` stores a Redis key expiring after five seconds and emits `typing:changed` to peers in the conversation room; `typing:stop` deletes it and emits stop. TTL cleanup prevents abandoned typing state from lingering when a client disappears.

The Redis Socket.IO adapter propagates room operations and broadcasts between backend instances. Presence emits in this app use the global `authenticated` room, which is simple for the demo. At scale, sending every presence change to every authenticated socket is costly; subscriptions, presence snapshots, or partitioned fanout would be considered.

## 4.7 Endpoint reference

All paths are under `/api/v1`. Protected routes require `Authorization: Bearer <JWT>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/auth/username-suggestions?firstName=&lastName=` | Suggest available username candidates |
| POST | `/auth/register` | Create account |
| POST | `/auth/login` | Sign in |
| POST | `/auth/reactivate` | Reactivate deactivated account |
| GET/PATCH | `/account` | Read/update names and profile fields |
| PUT | `/account/password` | Verify and replace password; revoke old tokens |
| POST/GET | `/account/profile-photo` | Upload or stream own profile photo |
| POST | `/account/deactivate` | Deactivate after password confirmation |
| DELETE | `/account` | Anonymize after password confirmation |
| GET | `/users` | List active users for people/invite picker |
| GET/POST | `/conversations` | List or create direct/group conversation |
| POST | `/conversations/:id/members` | Group admin adds a user |
| DELETE | `/conversations/:id/members/me` | Leave a conversation |
| GET/POST | `/conversations/:id/messages` | Page history or create message |
| DELETE | `/conversations/:id/messages/:messageId` | Sender soft-deletes own message |
| PUT | `/conversations/:id/read-cursor` | Set the member's last-read message ID |
| POST | `/conversations/:id/media` | Upload media to a conversation |
| GET | `/conversations/:id/media/:mediaId` | Authorized streamed media download |

Operational paths: `/health` and `/metrics`.

Socket client events: `conversation:join`, `conversation:leave`, `typing:start`, `typing:stop`. Server events include `presence:snapshot`, `presence:changed`, `conversation:added`, `typing:changed`, `message:created`, and `message:deleted`.

## 4.8 Realtime delivery semantics

The REST response is the acknowledgement to the sender. Kafka/Socket.IO delivery is asynchronous and may arrive later or be duplicated after retry/restart scenarios. Clients should identify messages by stable Mongo `_id` and merge idempotently. Kafka gives durable ordered records per partition; it does not automatically make application side effects exactly once. The consumer shown here has no explicit idempotency table because emitting the same saved message more than once is tolerated by message-ID deduplication in the UI.
