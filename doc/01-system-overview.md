# 1. System Overview and HLD

## 1.1 Product capabilities

Huddle demonstrates the end-to-end fundamentals of a small chat product:

- Account registration, login, username suggestions, account profile editing, profile photo, password change, deactivation/reactivation, and anonymizing deletion.
- People directory, direct conversations, named groups, invitations by group admins, and leaving a group.
- Paginated message history, message send/delete, read cursor update, typing indicators, online presence, and real-time message delivery.
- Image, video, audio/voice recording, and document attachments.
- Local self-hosted database, queue, cache/realtime adapter, reverse proxy, and monitoring services using open-source software.

## 1.2 High-level component diagram

```mermaid
flowchart LR
  Browser[React + TypeScript browser app]
  Nginx[Nginx static server and reverse proxy]
  API[Express TypeScript API<br/>modular monolith]
  PG[(PostgreSQL<br/>accounts, conversations,<br/>membership, assets, outbox)]
  Mongo[(MongoDB<br/>message documents)]
  Redis[(Redis<br/>Socket.IO adapter,<br/>presence, typing TTL)]
  Kafka[(Kafka<br/>durable chat events)]
  Vol[(Docker volume<br/>uploaded bytes)]
  Prom[Prometheus]
  Graf[Grafana]

  Browser -->|HTTP JSON / upload| Nginx
  Browser <-->|Socket.IO websocket / polling| Nginx
  Nginx --> API
  API --> PG
  API --> Mongo
  API <--> Redis
  API --> Vol
  API -->|outbox publisher| Kafka
  Kafka -->|fanout consumer| API
  Prom -->|scrape /metrics| API
  Graf --> Prom
```

The browser uses one public origin in the Compose deployment. Nginx serves the compiled React files and routes `/api/`, `/socket.io/`, `/health`, and `/metrics` to the backend. This avoids requiring the browser to know internal Compose hostnames.

## 1.3 High-level request and event paths

### REST request

1. The browser calls an `/api/v1/...` endpoint and sends a JWT in `Authorization: Bearer ...` when signed in.
2. Nginx proxies the request to the backend container.
3. Express middleware parses JSON, records a request metric, and protected routes run `requireAuth`.
4. The route checks ownership/membership/role as required and reads/writes PostgreSQL or MongoDB.
5. Express returns JSON, a streamed media response, or a status-only response.

### Message send and live delivery

1. The browser generates a `clientMessageId`, then POSTs the text and optional uploaded asset IDs.
2. The API checks JWT, conversation membership, payload size, and attachment ownership/conversation association.
3. The message document is inserted into MongoDB. A PostgreSQL transaction updates the conversation summary and adds `chat.message.created` to `outbox_events`.
4. The API returns the saved message to the sending browser immediately.
5. The publisher periodically reads unpublished outbox rows and sends them to Kafka. It marks each row published only after Kafka accepts it.
6. The Kafka consumer reads the event, fetches the canonical message document from MongoDB, and emits `message:created` to the Socket.IO room for that conversation.
7. Socket.IO uses the Redis adapter so room events can reach sockets attached to more than one API process (provided those processes share the same Redis and compatible deployment configuration).

The outbox makes the database record of the event durable relative to process restarts. It does not make the Mongo write and PostgreSQL transaction atomic: those are separate databases. The code writes Mongo first, then PostgreSQL; a failure between these operations can leave a message without a corresponding outbox event. This is an important tradeoff and interview topic.

## 1.4 Technology choices and roles

| Technology | Role in this project | Why it fits the learning project |
|---|---|---|
| React + TypeScript | Browser interface and typed client state | Widely used component model; TypeScript makes API/UI data shapes explicit |
| Express + TypeScript | REST API and Socket.IO host | Small, familiar server framework; easy to trace request handling |
| PostgreSQL | Relational account, conversation, membership, media metadata, cursor, outbox data | Transactions, constraints, joins, and relational integrity suit these records |
| MongoDB | Message history documents | Flexible message body/attachment document shape and indexed chronological queries |
| Redis | Socket.IO adapter, active socket/presence keys, typing TTL | Fast ephemeral shared state; TTL naturally expires stale typing/presence data |
| Kafka | Durable message-created/deleted event stream | Decouples message write path from realtime fanout and demonstrates event consumers |
| Docker Compose | Local multi-container environment | Reproducible, no hosted service required, and services use open-source images |
| Nginx | Static frontend hosting and reverse proxy | One browser origin and websocket/API routing |
| Prometheus + Grafana | Scrape and visualize backend HTTP metrics | Familiar open-source monitoring stack suitable for a local demo |

Using multiple storage systems is a deliberate polyglot persistence demonstration, but it adds operational and consistency complexity. A production design might initially keep all data in PostgreSQL until measured needs justify another store.

## 1.5 Deployment shape and architecture classification

This is a **modular monolith**, not a microservice architecture. There is one backend process/container that owns the API, realtime gateway, Kafka publisher, and Kafka consumer. It has internal modules, but they are not independently deployed services with separate ownership/scaling boundaries.

It has **layered responsibilities** (HTTP handling, auth helper, persistence integration, infrastructure/event modules), but it is not strict MVC. Routes and substantial application logic are colocated in `app.ts`; there is no complete controller → service/use-case → repository → model separation. Call it route-centric modular monolith with layered concerns for accuracy.

The frontend is a separate static-serving container, and PostgreSQL/MongoDB/Redis/Kafka/monitoring are separate infrastructure processes. Separate containers do not by themselves mean the application is split into microservices.

## 1.6 Quality attributes and tradeoffs

- **Simplicity:** one backend codebase and one compose file make local onboarding and tracing easier.
- **Consistency:** PostgreSQL enforces uniqueness and membership references; MongoDB is queried for message history.
- **Availability during broker interruption:** outbox rows remain unpublished and the publisher retries on its next interval, assuming the backend remains running and Kafka recovers.
- **Realtime scale-out path:** Socket.IO Redis adapter shares room operations across API processes; Kafka distributes durable domain events to consumers.
- **Media memory use:** upload bytes are streamed to disk and downloads are streamed back rather than stored in message JSON or fully buffered in application memory.
- **Cost:** all included components can run locally as open-source software; no external paid service is needed for the demo.
- **Tradeoff:** more moving parts than a single SQL application; there is no automated cross-database transaction, single-broker Kafka has no high availability, and local-volume media does not scale across hosts.
