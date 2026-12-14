import { Collection, Document, MongoClient } from 'mongodb';
import { Pool } from 'pg';
import { config } from './config';

export const sql = new Pool({ connectionString: config.postgresUrl });
const mongo = new MongoClient(config.mongoUrl);

/** Connect to both stores, create the relational schema and message indexes. */
export async function connectDatabases(): Promise<void> {
  await sql.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '',
      phone_or_email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      account_status TEXT NOT NULL DEFAULT 'active', auth_version INTEGER NOT NULL DEFAULT 0,
      profile_photo_asset_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_version INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_asset_id UUID;
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_case_insensitive_unique ON users (lower(username));
    CREATE TABLE IF NOT EXISTS conversations (
      id UUID PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct','group')),
      title TEXT, created_by UUID NOT NULL REFERENCES users(id), last_message_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS media_assets (
      id UUID PRIMARY KEY, owner_id UUID NOT NULL REFERENCES users(id),
      conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL, content_type TEXT NOT NULL,
      byte_size BIGINT NOT NULL, storage_key TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS media_assets_conversation_idx ON media_assets(conversation_id, created_at);
    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member', joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_read_message_id TEXT, PRIMARY KEY (conversation_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS outbox_events (
      id UUID PRIMARY KEY, aggregate_id UUID NOT NULL, event_type TEXT NOT NULL,
      payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS outbox_events_pending_idx ON outbox_events (created_at) WHERE published_at IS NULL;
  `);
  await mongo.connect();
  const messages = mongo.db('chat').collection('messages');
  await messages.createIndex({ conversationId: 1, createdAt: -1, _id: -1 });
  await messages.createIndex({ senderId: 1, clientMessageId: 1 }, { unique: true });
}

/** Get the MongoDB collection that owns message history. */
export function messageCollection<T extends Document = Document>(): Collection<T> {
  return mongo.db('chat').collection<T>('messages');
}
