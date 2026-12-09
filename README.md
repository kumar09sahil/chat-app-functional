# Huddle — open source chat app

A small end-to-end chat project based on the target design in the parent repository's `ARCHITECTURE.md`. It uses React + TypeScript, Express, PostgreSQL, MongoDB, Redis, Socket.IO, Kafka, Docker Compose, Nginx and Prometheus. Runtime dependencies are self-hosted and open source.

## Run locally

Requirements: Docker Compose. To use the frontend dev server, install Node.js 20+.

```sh
cp .env.example .env
docker compose up --build
```

Open <http://localhost:8080>. PostgreSQL, MongoDB, Redis and Kafka remain on the private Compose network. Prometheus is at <http://localhost:9090>; Grafana is at <http://localhost:3000> (default local login `admin` / `admin`). For frontend development, run `npm install` then `npm run dev:frontend`; Vite proxies API and Socket.IO traffic through the backend at `localhost:5001`.

## Implemented

- Registration and login with bcrypt password hashes and JWT access tokens. Accounts store first and last names, and usernames are unique without case sensitivity.
- Account profile editing and photo upload, password changes with session revocation, account deactivation/reactivation, and anonymizing account deletion.
- Image, video, voice recording, and file attachments. Uploads stream to the persistent `chat_uploads` Docker volume; PostgreSQL stores metadata and MongoDB messages store attachment references. Limits are 5 MB for profile photos and 25 MB per chat attachment.
- Name-based username suggestions, a people directory with display names, named groups, and group invitations during creation or from an existing group.
- PostgreSQL users, conversations, membership, read cursors and transactional outbox.
- MongoDB message documents, retry deduplication and indexed history pagination.
- Direct and group conversation creation, listing, and leave operation.
- Membership-checked history/send endpoints and idempotent message IDs.
- Authenticated Socket.IO connections, authorized conversation joins, typing events, Redis adapter and presence keys.
- Kafka outbox publisher for durable `chat.message.created` events.
- Nginx frontend/API/socket proxy and a local Prometheus instance.
- A Prometheus `/metrics` endpoint and a preconfigured Grafana data source.

The backend is one modular deployment to keep the code approachable. A Kafka consumer fans message events into authorized Socket.IO rooms. A separate notification consumer, complete read-cursor validation, application metrics and service extraction are good next steps.

## API

```text
GET  /api/v1/auth/username-suggestions?firstName=...&lastName=...
POST /api/v1/auth/register       { firstName, lastName, username, phoneOrEmail, password }
POST /api/v1/auth/login          { phoneOrEmail, password }
POST /api/v1/auth/reactivate     { phoneOrEmail, password }
GET  /api/v1/account             Authorization: Bearer <token>
PATCH /api/v1/account            { firstName, lastName }
PUT  /api/v1/account/password    { currentPassword, newPassword }
POST /api/v1/account/profile-photo (raw image body; `Content-Type: image/*`)
GET  /api/v1/account/profile-photo
POST /api/v1/account/deactivate  { password }
DELETE /api/v1/account           { password } (anonymizes personal details)
GET  /api/v1/users               Authorization: Bearer <token> (includes names and usernames)
POST /api/v1/conversations       { kind: "direct"|"group", title, memberIds? }
GET  /api/v1/conversations       Authorization: Bearer <token>
POST /api/v1/conversations/:id/members { userId } (group admin)
DELETE /api/v1/conversations/:id/members/me
GET  /api/v1/conversations/:id/messages?before=<mongo-id>&limit=50
POST /api/v1/conversations/:id/messages { clientMessageId, text }
POST /api/v1/conversations/:id/media (raw file body; up to 25 MB)
GET  /api/v1/conversations/:id/media/:mediaId
DELETE /api/v1/conversations/:id/messages/:messageId (sender only)
PUT  /api/v1/conversations/:id/read-cursor { messageId }
```

Socket client events: `conversation:join`, `typing:start`, `typing:stop`. Server events include `message:created` and `typing:changed`.

Run the end-to-end HTTP/Socket.IO smoke checks against the running Compose stack with `npm install` followed by `npm run smoke`. The script creates uniquely named temporary accounts and exercises account lifecycle, profile photos, binary media upload/download, permissions, message history, Redis presence, Kafka fanout and Prometheus metrics.

## Code map

- `backend/src/auth.ts`: JWT middleware and token creation.
- `backend/src/app.ts`: REST modules and realtime authorization.
- `backend/src/db.ts`: PostgreSQL schema creation and Mongo indexes.
- `backend/src/events.ts`: outbox-to-Kafka publisher.
- `frontend/src/App.tsx`: chat interface and API/socket client.
- `docker-compose.yml`: local infrastructure.

Set a unique `JWT_SECRET` in `.env` outside local development. Local database credentials are for a developer machine only.

## Architecture diagrams

### High-level architecture

```mermaid
flowchart LR
  Browser[Browser: React + TypeScript]
  Proxy[Nginx: static app, API and Socket.IO proxy]
  API[Express + Socket.IO backend]
  PG[(PostgreSQL: users, conversations, memberships, media metadata, outbox)]
  Mongo[(MongoDB: messages)]
  Redis[(Redis: presence and Socket.IO adapter)]
  Kafka[(Kafka: durable chat events)]
  Files[(Persistent upload volume)]
  Prom[Prometheus]
  Graf[Grafana]

  Browser -->|HTTPS / REST / WebSocket| Proxy
  Proxy -->|/api, /socket.io| API
  API --> PG
  API --> Mongo
  API --> Redis
  API --> Files
  API -->|outbox publisher| Kafka
  Kafka -->|message fanout consumer| API
  Prom -->|scrapes /metrics| API
  Graf --> Prom
```

### High-level message sequence

```mermaid
sequenceDiagram
  autonumber
  actor A as Sender browser
  actor B as Recipient browser
  participant N as Nginx
  participant API as Express + Socket.IO
  participant PG as PostgreSQL
  participant M as MongoDB
  participant K as Kafka
  participant R as Redis adapter

  A->>N: POST message (JWT, clientMessageId, text)
  N->>API: Forward REST request
  API->>PG: Verify membership; begin transaction
  API->>M: Insert message (deduplicate retry)
  API->>PG: Update conversation and insert outbox event; commit
  API-->>A: Return saved message
  API->>K: Publisher sends pending outbox event
  K->>API: Fanout consumer receives event
  API->>M: Load saved message
  API->>R: Emit message:created to conversation room
  R-->>B: Deliver to connected authorized recipients
```

### Low-level data and event flow

```mermaid
flowchart TB
  subgraph Frontend[frontend/src]
    App[App.tsx: auth, conversations, messages, uploads]
    Client[REST fetch + socket.io-client]
    App --> Client
  end

  subgraph Backend[backend/src]
    Server[server.ts: startup and dependency wiring]
    Routes[app.ts: REST handlers, auth checks, socket handlers]
    Auth[auth.ts: JWT verification and creation]
    Events[events.ts: outbox publisher and Kafka fanout]
    DB[db.ts: schema setup, indexes, DB clients]
    Metrics[metrics.ts: Prometheus registry]
    Server --> Routes
    Server --> Events
    Server --> DB
    Routes --> Auth
    Routes --> DB
    Routes --> Metrics
    Events --> DB
  end

  Client -->|HTTPS REST + WebSocket| Routes
  Routes -->|users, conversations, members, media metadata, outbox| PG[(PostgreSQL)]
  Routes -->|message documents and history| Mongo[(MongoDB)]
  Routes -->|uploads| Uploads[(chat_uploads volume)]
  Routes -->|presence and socket rooms| Redis[(Redis)]
  Events -->|chat.message.created / deleted| Kafka[(Kafka)]
  Kafka --> Events
  Routes -->|authorized room events| Client
  Prometheus[Prometheus] -->|scrape /metrics| Metrics
```

### Low-level message write sequence

```mermaid
sequenceDiagram
  autonumber
  actor C as React client
  participant E as Express route (app.ts)
  participant J as JWT middleware (auth.ts)
  participant P as PostgreSQL
  participant M as MongoDB
  participant O as Outbox publisher (events.ts)
  participant K as Kafka
  participant F as Fanout consumer (events.ts)
  participant S as Socket.IO / Redis adapter

  C->>E: POST /api/v1/conversations/:id/messages
  E->>J: Validate Bearer token
  J-->>E: Authenticated user ID
  E->>P: Confirm conversation membership
  E->>M: Insert by clientMessageId (retry safe)
  M-->>E: Saved message ID
  E->>P: In transaction: update last_message_id; insert outbox event
  P-->>E: Commit
  E-->>C: HTTP 201 with saved message
  O->>P: Read unpublished outbox rows
  O->>K: Publish chat.message.created keyed by conversation
  O->>P: Mark event published after Kafka acknowledgement
  K->>F: Deliver event
  F->>M: Load canonical message by ID
  F->>S: Emit message:created to conversation room
  S-->>C: Deliver event to connected room members
```

