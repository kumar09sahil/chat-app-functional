# 3. Data Model

## PostgreSQL ER diagram

PostgreSQL is the source of truth for identities, conversation membership/roles, upload metadata, read position, and the event outbox. UUIDs identify users, conversations, assets, and outbox events. Mongo ObjectIds identify message documents.

```mermaid
erDiagram
  USERS ||--o{ CONVERSATIONS : creates
  USERS ||--o{ CONVERSATION_MEMBERS : joins
  CONVERSATIONS ||--o{ CONVERSATION_MEMBERS : has
  USERS ||--o{ MEDIA_ASSETS : uploads
  CONVERSATIONS o|--o{ MEDIA_ASSETS : contains
  USERS o|--o| MEDIA_ASSETS : profile_photo
  CONVERSATIONS ||--o{ OUTBOX_EVENTS : aggregates

  USERS {
    UUID id PK
    TEXT username UK
    TEXT first_name
    TEXT last_name
    TEXT phone_or_email UK
    TEXT password_hash
    TEXT account_status
    INTEGER auth_version
    UUID profile_photo_asset_id FK
    TIMESTAMPTZ created_at
  }
  CONVERSATIONS {
    UUID id PK
    TEXT kind
    TEXT title
    UUID created_by FK
    TEXT last_message_id
    TIMESTAMPTZ created_at
    TIMESTAMPTZ updated_at
  }
  CONVERSATION_MEMBERS {
    UUID conversation_id PK,FK
    UUID user_id PK,FK
    TEXT role
    TIMESTAMPTZ joined_at
    TEXT last_read_message_id
  }
  MEDIA_ASSETS {
    UUID id PK
    UUID owner_id FK
    UUID conversation_id FK
    TEXT original_name
    TEXT content_type
    BIGINT byte_size
    TEXT storage_key UK
    TIMESTAMPTZ created_at
  }
  OUTBOX_EVENTS {
    UUID id PK
    UUID aggregate_id
    TEXT event_type
    JSONB payload
    TIMESTAMPTZ created_at
    TIMESTAMPTZ published_at
  }
```

### Table semantics and constraints

- **users:** globally unique username and contact, hashed password, lifecycle status (`active`, `deactivated`, `deleted`), token revocation counter, and optional profile photo reference. A case-insensitive unique index on `lower(username)` supports username uniqueness independent of case.
- **conversations:** `kind` is constrained to `direct` or `group`; `created_by` refers to a user. For this small implementation, a direct chat's `title` field is also used to store the peer user ID for client lookup. That is a convenience and a modeling compromise; a dedicated direct-conversation participant lookup is clearer at scale.
- **conversation_members:** join table implementing many-to-many users/conversations. Composite primary key prevents duplicate membership. `role` is `admin` or `member` by application convention; no database enum/check currently restricts it. Read cursor is a Mongo message ID stored as text, because messages are in another datastore.
- **media_assets:** stores metadata and a storage key, not bytes. `conversation_id` is null for profile photos and set for chat attachments. `byte_size` uses BIGINT for large file metadata.
- **outbox_events:** stores events in the same PostgreSQL transaction as conversation summary updates. `aggregate_id` is the conversation ID. `payload` is JSONB to allow event fields to evolve.

Foreign-key references from `users.profile_photo_asset_id` to `media_assets` are represented in the data model, but the schema does not declare that FK constraint. Similarly, conversation-member `role` is app-enforced. Explain this distinction if asked about relational integrity.

## MongoDB document model

Messages live in MongoDB collection `chat.messages`. A typical document is:

```json
{
  "_id": "ObjectId",
  "conversationId": "PostgreSQL conversation UUID as string",
  "senderId": "PostgreSQL user UUID as string",
  "clientMessageId": "client-generated retry/idempotency key",
  "body": { "type": "text", "text": "Hello" },
  "attachments": [
    { "id": "PostgreSQL media_assets UUID", "name": "photo.png", "contentType": "image/png", "size": 12345 }
  ],
  "createdAt": "ISO date",
  "editedAt": null,
  "deletedAt": null
}
```

The document embeds attachment metadata references for convenient message rendering, but not file bytes. Attachment bytes are external files on the `chat_uploads` Docker volume; PostgreSQL stores ownership, type, size, original name, and storage key. Deletion is a soft delete: body text is blanked and `deletedAt` set; the record remains for history/event consistency.

### Mongo indexes

- `{ conversationId: 1, createdAt: -1, _id: -1 }` supports fetching recent history by conversation and stable ordering.
- Unique `{ senderId: 1, clientMessageId: 1 }` prevents the same sender's retry ID from producing two persisted messages.

The implementation paginates using Mongo `_id` as a cursor (`_id < before`) and sorts descending, then reverses the selected page for chronological display. ObjectId creation order is used as a practical proxy for message chronology; `_id` is not a globally coordinated sequence across backend instances.

## Data ownership rules

| Data | Canonical owner | Other references |
|---|---|---|
| User account and account status | PostgreSQL `users` | JWT includes user ID and auth version |
| Conversation and membership | PostgreSQL | Socket room name; Mongo message has conversation ID |
| Message body/timestamps | MongoDB | PostgreSQL conversation stores last message ID; outbox stores Mongo message ID |
| Media bytes | Local filesystem/Docker named volume | Postgres storage key and Mongo attachment metadata reference |
| Presence and typing | Redis, ephemeral | Socket.IO events sent to browser |
| Durable domain event pending publication | PostgreSQL outbox | Kafka topic after publication |

This ownership map is essential when reasoning about consistency. For example, Mongo history can exist even if its PostgreSQL outbox write failed; media metadata can exist only after the stream is saved and SQL insert succeeds; Redis state is disposable and can be rebuilt as clients reconnect.
