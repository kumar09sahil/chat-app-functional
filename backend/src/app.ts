import express, { Response } from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import Redis from 'ioredis';
import { createAdapter } from '@socket.io/redis-adapter';
import { ObjectId } from 'mongodb';
import jwt from 'jsonwebtoken';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sql, messageCollection } from './db';
import { AuthRequest, createToken, requireAuth } from './auth';
import { config } from './config';
import { collectHttpMetrics, renderMetrics } from './metrics';
import { runtimeState } from './state';

const app = express();
app.use(cors());
app.use(express.json({ limit: '32kb' }));
app.use(collectHttpMetrics);

/** Send a small, consistent JSON error to clients. */
function fail(res: Response, error: unknown, status = 400): void {
  res.status(status).json({ error: error instanceof Error ? error.message : 'Request failed' });
}

/** Disconnect live sessions after password or account status changes. */
function disconnectUser(userId: string): void {
  const io = httpServer.get('io') as Server | undefined;
  io?.in(`user:${userId}`).disconnectSockets(true);
}

app.get('/health', (_req, res) => res.json({ status: 'ok', ...runtimeState }));
app.get('/metrics', (_req, res) => { res.type('text/plain').send(renderMetrics()); });

/** Build readable lowercase usernames and skip names already in use. */
app.get('/api/v1/auth/username-suggestions', async (req, res) => {
  const normalize = (value: unknown) => typeof value === 'string'
    ? value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
    : '';
  const first = normalize(req.query.firstName);
  const last = normalize(req.query.lastName);
  if (!first || !last) return res.json({ suggestions: [] });
  const base = `${first}.${last}`.slice(0, 24);
  const candidates = [...new Set([base, `${first}${last}`.slice(0, 24), `${first}_${last}`.slice(0, 24), ...Array.from({ length: 20 }, (_, index) => `${base}${index + 2}`)])];
  const used = await sql.query('SELECT lower(username) AS username FROM users WHERE lower(username)=ANY($1::text[])', [candidates.map((name) => name.toLowerCase())]);
  const taken = new Set(used.rows.map((row) => row.username));
  res.json({ suggestions: candidates.filter((name) => !taken.has(name.toLowerCase())).slice(0, 5) });
});

// Auth/User module: owns account creation, password hashes and access tokens.
app.post('/api/v1/auth/register', async (req, res) => {
  try {
    const { username, firstName, lastName, phoneOrEmail, password } = req.body;
    const normalizedUsername = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (!firstName?.trim() || !lastName?.trim() || !phoneOrEmail || !password || password.length < 8) throw new Error('First name, last name, contact and an 8-character password are required');
    if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(normalizedUsername)) throw new Error('Choose a username with 3-30 letters, numbers, dots, underscores or hyphens');
    const id = randomUUID();
    const hash = await bcrypt.hash(password, 12);
    await sql.query('INSERT INTO users(id,username,first_name,last_name,phone_or_email,password_hash) VALUES($1,$2,$3,$4,$5,$6)', [id, normalizedUsername, firstName.trim(), lastName.trim(), phoneOrEmail.trim(), hash]);
    res.status(201).json({ token: createToken(id), user: { id, username: normalizedUsername, firstName: firstName.trim(), lastName: lastName.trim() } });
  } catch (error) {
    if ((error as { code?: string })?.code === '23505') return res.status(409).json({ error: 'That username or contact is already in use' });
    fail(res, error);
  }
});

app.post('/api/v1/auth/login', async (req, res) => {
  try {
    const result = await sql.query('SELECT id,username,first_name,last_name,password_hash,account_status,auth_version FROM users WHERE phone_or_email=$1', [req.body.phoneOrEmail]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(req.body.password ?? '', user.password_hash))) throw new Error('Invalid credentials');
    if (user.account_status === 'deleted') throw new Error('This account has been deleted');
    if (user.account_status !== 'active') throw new Error('This account is deactivated. Reactivate it to sign in.');
    res.json({ token: createToken(user.id, user.auth_version), user: { id: user.id, username: user.username, firstName: user.first_name, lastName: user.last_name } });
  } catch (error) { fail(res, error, 401); }
});

/** Verify credentials and reactivate an account that was deactivated by its owner. */
app.post('/api/v1/auth/reactivate', async (req, res) => {
  try {
    const result = await sql.query('SELECT id,username,first_name,last_name,password_hash,account_status,auth_version FROM users WHERE phone_or_email=$1', [req.body.phoneOrEmail]);
    const user = result.rows[0];
    if (!user || user.account_status === 'deleted' || !(await bcrypt.compare(req.body.password ?? '', user.password_hash))) throw new Error('Invalid credentials or account cannot be reactivated');
    const updated = await sql.query("UPDATE users SET account_status='active',auth_version=auth_version+1 WHERE id=$1 RETURNING auth_version", [user.id]);
    res.json({ token: createToken(user.id, updated.rows[0].auth_version), user: { id: user.id, username: user.username, firstName: user.first_name, lastName: user.last_name } });
  } catch (error) { fail(res, error, 401); }
});

/** Return the signed-in user's profile fields for the account page. */
app.get('/api/v1/account', requireAuth, async (req: AuthRequest, res) => {
  const result = await sql.query('SELECT id,username,first_name AS "firstName",last_name AS "lastName",phone_or_email AS "phoneOrEmail",profile_photo_asset_id AS "profilePhotoAssetId" FROM users WHERE id=$1', [req.userId]);
  res.json(result.rows[0]);
});

app.patch('/api/v1/account', requireAuth, async (req: AuthRequest, res) => {
  const { firstName, lastName } = req.body;
  if (typeof firstName !== 'string' || typeof lastName !== 'string' || !firstName.trim() || !lastName.trim()) return fail(res, new Error('First and last name are required'));
  const result = await sql.query('UPDATE users SET first_name=$1,last_name=$2 WHERE id=$3 RETURNING id,username,first_name AS "firstName",last_name AS "lastName",phone_or_email AS "phoneOrEmail",profile_photo_asset_id AS "profilePhotoAssetId"', [firstName.trim(), lastName.trim(), req.userId]);
  res.json(result.rows[0]);
});

app.put('/api/v1/account/password', requireAuth, async (req: AuthRequest, res) => {
  const { currentPassword, newPassword } = req.body;
  if (typeof newPassword !== 'string' || newPassword.length < 8) return fail(res, new Error('New password must be at least 8 characters'));
  const current = await sql.query('SELECT password_hash FROM users WHERE id=$1', [req.userId]);
  if (!current.rowCount || !(await bcrypt.compare(currentPassword ?? '', current.rows[0].password_hash))) return fail(res, new Error('Current password is incorrect'), 401);
  const updated = await sql.query('UPDATE users SET password_hash=$1,auth_version=auth_version+1 WHERE id=$2 RETURNING auth_version', [await bcrypt.hash(newPassword, 12), req.userId]);
  disconnectUser(req.userId!);
  res.json({ token: createToken(req.userId!, updated.rows[0].auth_version) });
});

/** Store one streamed upload and persist only its metadata in PostgreSQL. */
async function storeUpload(req: express.Request, ownerId: string, conversationId: string | null, maxBytes: number) {
  const contentType = (req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const allowed = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm|quicktime)|audio\/(webm|ogg|wav|mpeg|mp4|aac|3gpp)|application\/(pdf|zip|octet-stream|msword|vnd\.ms-excel|vnd\.openxmlformats-officedocument\.[a-z0-9.-]+)|text\/(plain|csv))$/;
  if (!allowed.test(contentType)) throw new Error('This file type is not supported');
  const length = Number(req.header('content-length') ?? 0);
  if (length > maxBytes) throw new Error(`File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`);
  let originalName = 'attachment';
  try { originalName = decodeURIComponent(req.header('x-file-name') ?? 'attachment'); } catch { throw new Error('File name is invalid'); }
  originalName = basename(originalName).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || 'attachment';
  const id = randomUUID();
  const storageKey = id;
  const target = join(config.uploadDir, storageKey);
  await mkdir(config.uploadDir, { recursive: true });
  let byteSize = 0;
  const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    byteSize += chunk.length;
    if (byteSize > maxBytes) callback(new Error(`File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`));
    else callback(null, chunk);
  } });
  try {
    await pipeline(req, limiter, createWriteStream(target, { flags: 'wx' }));
    if (!byteSize) throw new Error('Empty files cannot be uploaded');
    const saved = await sql.query('INSERT INTO media_assets(id,owner_id,conversation_id,original_name,content_type,byte_size,storage_key) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,original_name AS name,content_type AS "contentType",byte_size AS size', [id, ownerId, conversationId, originalName, contentType, byteSize, storageKey]);
    return saved.rows[0];
  } catch (error) {
    await unlink(target).catch(() => undefined);
    throw error;
  }
}

/** Send a stored asset without loading the file into application memory. */
function streamAsset(res: Response, asset: { storage_key: string; content_type: string; original_name: string }): void {
  const filename = basename(asset.original_name).replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.type(asset.content_type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const inline = asset.content_type.startsWith('image/') || asset.content_type.startsWith('video/') || asset.content_type.startsWith('audio/');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
  const stream = createReadStream(join(config.uploadDir, asset.storage_key));
  stream.on('error', () => { if (!res.headersSent) res.status(404).json({ error: 'File not found' }); else res.destroy(); });
  stream.pipe(res);
}

app.post('/api/v1/account/profile-photo', requireAuth, async (req: AuthRequest, res) => {
  let uploaded: { id: string } | undefined;
  try {
    if (!(req.header('content-type') ?? '').toLowerCase().startsWith('image/')) throw new Error('Profile photo must be an image');
    const prior = await sql.query('SELECT profile_photo_asset_id FROM users WHERE id=$1', [req.userId]);
    const result = await storeUpload(req, req.userId!, null, 5 * 1024 * 1024);
    uploaded = result;
    await sql.query('UPDATE users SET profile_photo_asset_id=$1 WHERE id=$2', [result.id, req.userId]);
    const previousId = prior.rows[0]?.profile_photo_asset_id;
    if (previousId && previousId !== result.id) {
      const previous = await sql.query('DELETE FROM media_assets WHERE id=$1 RETURNING storage_key', [previousId]);
      if (previous.rowCount) await unlink(join(config.uploadDir, previous.rows[0].storage_key)).catch(() => undefined);
    }
    res.status(201).json(result);
  } catch (error) {
    if (uploaded) {
      const removed = await sql.query('DELETE FROM media_assets WHERE id=$1 RETURNING storage_key', [uploaded.id]);
      if (removed.rowCount) await unlink(join(config.uploadDir, removed.rows[0].storage_key)).catch(() => undefined);
    }
    fail(res, error);
  }
});

app.get('/api/v1/account/profile-photo', requireAuth, async (req: AuthRequest, res) => {
  const result = await sql.query('SELECT a.storage_key,a.content_type,a.original_name FROM media_assets a JOIN users u ON u.profile_photo_asset_id=a.id WHERE u.id=$1', [req.userId]);
  if (!result.rowCount) return res.status(404).json({ error: 'No profile photo has been set' });
  streamAsset(res, result.rows[0]);
});

/** Deactivate the account and immediately invalidate all existing sessions. */
app.post('/api/v1/account/deactivate', requireAuth, async (req: AuthRequest, res) => {
  const result = await sql.query('SELECT password_hash FROM users WHERE id=$1', [req.userId]);
  if (!result.rowCount || !(await bcrypt.compare(req.body.password ?? '', result.rows[0].password_hash))) return fail(res, new Error('Password is incorrect'), 401);
  await sql.query("UPDATE users SET account_status='deactivated',auth_version=auth_version+1 WHERE id=$1", [req.userId]);
  disconnectUser(req.userId!);
  res.status(204).end();
});

/** Anonymize account details, remove the profile image and revoke all sessions. */
app.delete('/api/v1/account', requireAuth, async (req: AuthRequest, res) => {
  const result = await sql.query('SELECT password_hash,profile_photo_asset_id FROM users WHERE id=$1', [req.userId]);
  if (!result.rowCount || !(await bcrypt.compare(req.body.password ?? '', result.rows[0].password_hash))) return fail(res, new Error('Password is incorrect'), 401);
  const photo = result.rows[0].profile_photo_asset_id
    ? await sql.query('DELETE FROM media_assets WHERE id=$1 RETURNING storage_key', [result.rows[0].profile_photo_asset_id])
    : null;
  if (photo?.rowCount) await unlink(join(config.uploadDir, photo.rows[0].storage_key)).catch(() => undefined);
  await sql.query("UPDATE users SET account_status='deleted',username='deleted_'||substr(id::text,1,12),phone_or_email='deleted_'||id::text||'@deleted.invalid',first_name='',last_name='',password_hash=$1,profile_photo_asset_id=NULL,auth_version=auth_version+1 WHERE id=$2", [randomUUID(), req.userId]);
  disconnectUser(req.userId!);
  res.status(204).end();
});

app.post('/api/v1/conversations/:id/media', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!(await isMember(req.params.id, req.userId!))) return fail(res, new Error('Conversation membership required'), 403);
    const asset = await storeUpload(req, req.userId!, req.params.id, 25 * 1024 * 1024);
    res.status(201).json(asset);
  } catch (error) { fail(res, error); }
});

app.get('/api/v1/conversations/:id/media/:mediaId', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!(await isMember(req.params.id, req.userId!))) return fail(res, new Error('Conversation membership required'), 403);
    const result = await sql.query('SELECT storage_key,content_type,original_name FROM media_assets WHERE id=$1 AND conversation_id=$2', [req.params.mediaId, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'File not found' });
    streamAsset(res, result.rows[0]);
  } catch (error) { fail(res, error); }
});

app.get('/api/v1/users', requireAuth, async (_req, res) => {
  const result = await sql.query("SELECT id,username,first_name AS \"firstName\",last_name AS \"lastName\" FROM users WHERE account_status='active' ORDER BY first_name,last_name,username");
  res.json(result.rows);
});

// Conversation module: PostgreSQL is authoritative for membership and read cursors.
app.get('/api/v1/conversations', requireAuth, async (req: AuthRequest, res) => {
  const result = await sql.query(`SELECT c.id,c.kind,
      CASE WHEN c.kind='direct' THEN (SELECT user_id::text FROM conversation_members WHERE conversation_id=c.id AND user_id<>$1 LIMIT 1) ELSE c.title END AS title,
      c.created_by,c.last_message_id,c.created_at,c.updated_at,cm.role,
      ARRAY(SELECT user_id::text FROM conversation_members WHERE conversation_id=c.id) AS "memberIds"
    FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
    WHERE cm.user_id=$1 ORDER BY c.updated_at DESC`, [req.userId]);
  res.json(result.rows);
});

app.post('/api/v1/conversations', requireAuth, async (req: AuthRequest, res) => {
  const { kind, title, memberIds = [] } = req.body;
  if (!['direct', 'group'].includes(kind)) return fail(res, new Error('kind must be direct or group'));
  if (!Array.isArray(memberIds) || (kind === 'direct' && memberIds.length !== 1)) return fail(res, new Error('A direct conversation requires exactly one other member'));
  const client = await sql.connect();
  const id = randomUUID();
  try {
    await client.query('BEGIN');
    // For direct chats, title stores the peer's ID so this simple client can reopen it.
    await client.query('INSERT INTO conversations(id,kind,title,created_by) VALUES($1,$2,$3,$4)', [id, kind, title ?? (kind === 'group' ? 'New group' : null), req.userId]);
    const members = [...new Set([req.userId, ...memberIds])];
    for (const memberId of members) await client.query('INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,$3)', [id, memberId, memberId === req.userId ? 'admin' : 'member']);
    await client.query('COMMIT');
    const io = req.app.get('io') as Server | undefined;
    for (const memberId of members) io?.to(`user:${memberId}`).emit('conversation:added', { conversationId: id });
    res.status(201).json({ id, kind, title: title ?? null, created_by: req.userId, role: 'admin', memberIds: members });
  } catch (error) { await client.query('ROLLBACK'); fail(res, error); }
  finally { client.release(); }
});

app.delete('/api/v1/conversations/:id/members/me', requireAuth, async (req: AuthRequest, res) => {
  await sql.query('DELETE FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [req.params.id, req.userId]);
  const io = req.app.get('io') as Server | undefined;
  if (io) await io.in(`user:${req.userId}`).socketsLeave(`conversation:${req.params.id}`);
  res.status(204).end();
});

app.post('/api/v1/conversations/:id/members', requireAuth, async (req: AuthRequest, res) => {
  try {
    const { userId } = req.body;
    if (typeof userId !== 'string') throw new Error('userId is required');
    const result = await sql.query(`SELECT c.kind,cm.role FROM conversations c
      JOIN conversation_members cm ON cm.conversation_id=c.id
      WHERE c.id=$1 AND cm.user_id=$2`, [req.params.id, req.userId]);
    if (!result.rowCount) return fail(res, new Error('Conversation membership required'), 403);
    if (result.rows[0].kind !== 'group' || result.rows[0].role !== 'admin') return fail(res, new Error('Only group admins can add members'), 403);
    await sql.query('INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.id, userId]);
    const io = req.app.get('io') as Server | undefined;
    io?.to(`user:${userId}`).emit('conversation:added', { conversationId: req.params.id });
    res.status(201).json({ conversationId: req.params.id, userId });
  } catch (error) { fail(res, error); }
});

/** Check membership before every message read or write. */
async function isMember(conversationId: string, userId: string): Promise<boolean> {
  const result = await sql.query('SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [conversationId, userId]);
  return result.rowCount === 1;
}

// Messaging module: Mongo stores message history; PostgreSQL stores summaries/outbox.
app.get('/api/v1/conversations/:id/messages', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!(await isMember(req.params.id, req.userId!))) return fail(res, new Error('Conversation membership required'), 403);
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50), 1), 100);
    const filter: Record<string, unknown> = { conversationId: req.params.id };
    if (typeof req.query.before === 'string' && ObjectId.isValid(req.query.before)) filter._id = { $lt: new ObjectId(req.query.before) };
    const page = await messageCollection().find(filter).sort({ _id: -1 }).limit(limit + 1).toArray();
    const hasMore = page.length > limit;
    const messages = page.slice(0, limit).reverse();
    res.json({ messages, nextCursor: hasMore ? messages[0]?._id : null });
  } catch (error) { fail(res, error); }
});

app.post('/api/v1/conversations/:id/messages', requireAuth, async (req: AuthRequest, res) => {
  const { clientMessageId, text, attachmentIds = [] } = req.body;
  try {
    if (!(await isMember(req.params.id, req.userId!))) return fail(res, new Error('Conversation membership required'), 403);
    if (!clientMessageId || typeof text !== 'string' || text.length > 4000 || !Array.isArray(attachmentIds) || attachmentIds.length > 10 || (!text.trim() && attachmentIds.length === 0)) throw new Error('Provide a clientMessageId, a message up to 4000 characters, or up to 10 attachments');
    let attachments: Array<{ id: string; name: string; contentType: string; size: number }> = [];
    if (attachmentIds.length) {
      if (attachmentIds.some((id: unknown) => typeof id !== 'string') || new Set(attachmentIds).size !== attachmentIds.length) throw new Error('Attachment IDs are invalid');
      const assets = await sql.query('SELECT id,original_name AS name,content_type AS "contentType",byte_size AS size FROM media_assets WHERE id=ANY($1::uuid[]) AND conversation_id=$2 AND owner_id=$3', [attachmentIds, req.params.id, req.userId]);
      if (assets.rowCount !== attachmentIds.length) throw new Error('One or more attachments are unavailable');
      attachments = assets.rows;
    }
    const messages = messageCollection<any>();
    const prior = await messages.findOne({ senderId: req.userId, clientMessageId });
    if (prior) return res.status(200).json(prior);
    const message = { _id: new ObjectId(), conversationId: req.params.id, senderId: req.userId, clientMessageId, body: { type: 'text', text: text.trim() }, attachments, createdAt: new Date(), editedAt: null, deletedAt: null };
    await messages.insertOne(message);
    const eventId = randomUUID();
    const client = await sql.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE conversations SET last_message_id=$1,updated_at=now() WHERE id=$2', [message._id.toString(), req.params.id]);
      await client.query('INSERT INTO outbox_events(id,aggregate_id,event_type,payload) VALUES($1,$2,$3,$4)', [eventId, req.params.id, 'chat.message.created', JSON.stringify({ messageId: message._id.toString(), conversationId: req.params.id, senderId: req.userId, createdAt: message.createdAt })]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    res.status(201).json(message);
  } catch (error) { fail(res, error); }
});

app.delete('/api/v1/conversations/:id/messages/:messageId', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!(await isMember(req.params.id, req.userId!))) return fail(res, new Error('Conversation membership required'), 403);
    if (!ObjectId.isValid(req.params.messageId)) throw new Error('A valid message ID is required');
    const messages = messageCollection<any>();
    const messageId = new ObjectId(req.params.messageId);
    const message = await messages.findOne({ _id: messageId, conversationId: req.params.id });
    if (!message) return fail(res, new Error('Message not found'), 404);
    if (message.senderId !== req.userId) return fail(res, new Error('Only the sender can delete this message'), 403);
    await messages.updateOne({ _id: messageId }, { $set: { body: { type: 'text', text: '' }, deletedAt: new Date() } });
    const eventId = randomUUID();
    await sql.query('INSERT INTO outbox_events(id,aggregate_id,event_type,payload) VALUES($1,$2,$3,$4)', [
      eventId, req.params.id, 'chat.message.deleted', JSON.stringify({ messageId: messageId.toString(), conversationId: req.params.id })
    ]);
    res.json(await messages.findOne({ _id: messageId }));
  } catch (error) { fail(res, error); }
});

app.put('/api/v1/conversations/:id/read-cursor', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!(await isMember(req.params.id, req.userId!))) return fail(res, new Error('Conversation membership required'), 403);
    const messageId = req.body.messageId;
    if (typeof messageId !== 'string' || !ObjectId.isValid(messageId)) throw new Error('A valid messageId is required');
    const message = await messageCollection().findOne({ _id: new ObjectId(messageId), conversationId: req.params.id });
    if (!message) throw new Error('Message does not belong to this conversation');
    await sql.query('UPDATE conversation_members SET last_read_message_id=$1 WHERE conversation_id=$2 AND user_id=$3', [messageId, req.params.id, req.userId]);
    res.status(204).end();
  } catch (error) { fail(res, error); }
});

export const httpServer = app;

/** Configure JWT-authenticated sockets, cross-instance fanout and typing TTLs. */
export async function attachRealtime(io: Server): Promise<void> {
  const redis = new Redis(config.redisUrl);
  redis.on('error', (error) => console.warn('Redis connection issue:', error.message));
  const pub = redis.duplicate();
  const sub = redis.duplicate();
  pub.on('error', (error) => console.warn('Redis adapter issue:', error.message));
  sub.on('error', (error) => console.warn('Redis adapter issue:', error.message));
  io.adapter(createAdapter(pub, sub));
  io.use(async (socket, next) => {
    try {
      const claims = jwt.verify(socket.handshake.auth.token, config.jwtSecret) as { userId: string; version?: number };
      const account = await sql.query("SELECT account_status,auth_version FROM users WHERE id=$1", [claims.userId]);
      if (!account.rowCount || account.rows[0].account_status !== 'active' || Number(account.rows[0].auth_version) !== (claims.version ?? 0)) throw new Error('Inactive account');
      socket.data.userId = claims.userId;
      next();
    } catch { next(new Error('Unauthorized')); }
  });
  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    socket.join(`user:${userId}`);
    socket.join('authenticated');
    const refreshPresence = () => void redis.sadd(`presence:user:${userId}`, socket.id)
      .then(() => Promise.all([redis.expire(`presence:user:${userId}`, 60), redis.zadd('presence:online', Date.now() + 60000, userId)]))
      .catch(() => undefined);
    refreshPresence();
    const heartbeat = setInterval(refreshPresence, 25000);
    void redis.zrangebyscore('presence:online', Date.now(), '+inf')
      .then((users) => socket.emit('presence:snapshot', users))
      .catch(() => undefined);
    io.to('authenticated').emit('presence:changed', { userId, online: true });
    socket.on('conversation:join', async (conversationId: string) => {
      if (await isMember(conversationId, userId)) socket.join(`conversation:${conversationId}`);
    });
    socket.on('conversation:leave', (conversationId: string) => socket.leave(`conversation:${conversationId}`));
    socket.on('typing:start', async (conversationId: string) => {
      if (!(await isMember(conversationId, userId))) return;
      await redis.set(`typing:${conversationId}:${userId}`, '1', 'EX', 5).catch(() => undefined);
      socket.to(`conversation:${conversationId}`).emit('typing:changed', { conversationId, userId, typing: true });
    });
    socket.on('typing:stop', async (conversationId: string) => {
      if (!(await isMember(conversationId, userId))) return;
      await redis.del(`typing:${conversationId}:${userId}`).catch(() => undefined);
      socket.to(`conversation:${conversationId}`).emit('typing:changed', { conversationId, userId, typing: false });
    });
    socket.on('disconnect', () => {
      clearInterval(heartbeat);
      void redis.srem(`presence:user:${userId}`, socket.id).then(async () => {
        if ((await redis.scard(`presence:user:${userId}`)) === 0) {
          await redis.zrem('presence:online', userId);
          io.to('authenticated').emit('presence:changed', { userId, online: false });
        }
      }).catch(() => undefined);
    });
  });
}
