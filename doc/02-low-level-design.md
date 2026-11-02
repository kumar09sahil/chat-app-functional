# 2. Low-Level Design and Code Map

## 2.1 Repository layout

```text
backend/src/
  app.ts       Express routes, use-case logic, media streaming, Socket.IO auth/events
  auth.ts      JWT creation and HTTP bearer-token middleware
  config.ts    environment-backed runtime configuration
  db.ts        PostgreSQL pool/schema and MongoDB connection/indexes
  events.ts    Kafka producer, outbox polling, Kafka consumer/realtime fanout
  metrics.ts   bounded in-memory HTTP counters/durations, Prometheus exposition
  server.ts    startup order: DBs → HTTP/Socket.IO → Redis adapter → Kafka loops → listen
  state.ts     runtime health flags
frontend/src/
  App.tsx      React screens, HTTP client helpers, socket lifecycle, chat/account state
  main.tsx     React application bootstrap
  style.css    application styles
infra/
  nginx.conf   static app and API/socket reverse proxy
  observability/prometheus.yml
  grafana/provisioning/datasources/prometheus.yml
scripts/smoke-test.cjs  end-to-end smoke script (not an exhaustive browser test suite)
docker-compose.yml      local services, dependencies, ports, and persistent volumes
```

## 2.2 Backend module responsibilities

### `server.ts`: composition root

`main()` connects the databases first, creates a Node HTTP server around the Express app, attaches Socket.IO, initializes its Redis adapter, starts the outbox publisher and Kafka fanout consumer, then listens on configured port. It exits if startup initialization rejects. This startup order prevents HTTP traffic from being accepted before required database connections are established.

### `app.ts`: route and use-case layer

`app.ts` configures Express middleware and declares routes. It currently contains endpoint validation, authorization checks, SQL/Mongo queries, small domain decisions, response formatting, media streaming, and Socket.IO setup. This is understandable for a compact educational backend, but it will become difficult to change safely as features grow. A natural next step is to extract route/controller modules and services/repositories without changing the overall modular-monolith deployment.

Important route groups:

| Feature area | Routes / behavior |
|---|---|
| Authentication | Username suggestions; register; login; reactivate |
| Account | Read/update profile; upload/read photo; change password; deactivate; anonymizing delete |
| Directory | List active users |
| Conversations | List/create direct or group; admin adds member; current user leaves |
| Messages | Membership-protected history, send, sender deletion, read cursor |
| Media | Upload, authorized download, streamed file storage |
| Operations | `/health` and `/metrics` |

### `auth.ts`: identity and session validity

`createToken()` signs a 12-hour JWT containing user ID and an auth version. `requireAuth()` verifies the signature, loads the account from PostgreSQL, and checks that its status is active and its current `auth_version` matches the token claim. Account password/status changes increment the version, which invalidates earlier tokens on their next HTTP request. This design gives immediate revocation at the cost of one SQL lookup per authenticated HTTP request. Socket connections do an equivalent check during the handshake; a running socket is explicitly disconnected for password/status changes through `disconnectUser()`.

### `db.ts`: storage initialization

The PostgreSQL pool is shared by API code. `connectDatabases()` creates tables and indexes idempotently on startup and connects MongoDB. Mongo indexes support conversation history ordering and retry deduplication. This project uses startup DDL for convenience; a production migration system should version, review, and roll back schema changes separately.

### `events.ts`: asynchronous side effects

The publisher polls up to 50 unpublished outbox events every 1.5 seconds. The Kafka consumer subscribes to message-created/deleted topics, loads the message by ID, and emits it to a conversation room. Events carry identifiers and metadata; the consumer looks up the message document so clients receive current canonical content. The Kafka key is the conversation ID, which keeps records for one conversation on the same partition in a multi-partition topic and helps preserve per-conversation order.

### `metrics.ts`: basic observability

An Express middleware records completed request count and total duration, labelled by method, route, and status. `/metrics` renders Prometheus text. Metrics are in memory, so process restarts reset them; this is acceptable for a demo but not durable analytics. Avoid adding raw user IDs or other unbounded/high-cardinality labels.

## 2.3 Frontend structure

`App.tsx` owns authentication, active user, conversation list, message history, upload queue, search, typing state, presence, and account page state. It calls the REST API with `fetch` and connects a Socket.IO client using the JWT. The frontend updates the local view after a successful send and also listens for server events. Message attachments are fetched with authenticated HTTP, converted to browser object URLs, rendered by media type, and revoked when components unmount.

The single-file UI is intentionally easy to follow but is not a component architecture optimized for a large app. Reasonable future splits include `AuthPage`, `ChatLayout`, `ConversationList`, `MessageList`, `MessageComposer`, `AccountPage`, API client, and typed domain modules.

## 2.4 Authorization rules

- HTTP account and chat operations require an active account and current JWT version.
- Message history/send/delete/read-cursor routes check conversation membership.
- Media download checks conversation membership and that the asset belongs to that conversation.
- An attachment may be included in a message only when it belongs to the same conversation and was uploaded by the sending user.
- Only a group admin can add a group member; only a sender can delete their message.
- Socket.IO checks JWT/account state at handshake. A client can join a conversation room only after a membership query succeeds. Typing events also verify membership.
- The people directory requires authentication and only returns active users.

## 2.5 Error handling and idempotency

Routes generally catch errors and return a JSON `{ error }` response with a 4xx status. The shared `fail()` helper defaults to 400; authentication uses 401, authorization uses 403, missing media/message uses 404, and uniqueness conflict on account creation uses 409.

The browser provides `clientMessageId` for each outgoing message. The API looks up an earlier message from the same sender with that ID and returns it rather than inserting a duplicate. A Mongo unique index on `(senderId, clientMessageId)` is the database-level backstop. This helps retry safety when a client times out after the server persisted a message. The current code first reads and then inserts; concurrent identical retries can still race and hit the unique index, so a robust implementation should handle duplicate-key errors as a successful replay.

## 2.6 Boundaries and coupling

The database is accessed directly from route code via shared SQL pool and Mongo collection helper. There are no dedicated repository interfaces or service classes. This reduces indirection for a small project, but couples HTTP endpoints to storage details and makes unit testing business rules harder. A clean evolution path is:

```text
Express router/controller -> use-case/service -> repository interface -> PostgreSQL/Mongo adapter
```

Keep the deployable backend monolithic until a module needs independent scaling, release cadence, or fault isolation; extract a service only after those boundaries are clear.
