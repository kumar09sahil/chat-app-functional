const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { io } = require('socket.io-client');

const baseUrl = process.env.BASE_URL || 'http://127.0.0.1:8080';
const runId = randomUUID().slice(0, 8);
const password = 'smoke-test-password';

/** Make an API request and return its status and parsed response body. */
async function request(path, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

/** Upload a small binary fixture without encoding it as JSON or base64. */
async function upload(path, { token, type, name, bytes }) {
  const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type, 'x-file-name': encodeURIComponent(name) }, body: bytes });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

/** Fail unless the HTTP response has the expected status. */
async function expect(path, options, status) {
  const result = await request(path, options);
  assert.equal(result.status, status, `${options?.method || 'GET'} ${path}: ${JSON.stringify(result.data)}`);
  return result.data;
}

/** Open an authenticated Socket.IO connection and wait for its handshake. */
function connectSocket(token, beforeConnect) {
  return new Promise((resolve, reject) => {
    const socket = io(baseUrl, { auth: { token }, transports: ['websocket'], reconnection: false });
    beforeConnect?.(socket);
    const timeout = setTimeout(() => { socket.close(); reject(new Error('Socket connection timed out')); }, 8000);
    socket.once('connect', () => { clearTimeout(timeout); resolve(socket); });
    socket.once('connect_error', (error) => { clearTimeout(timeout); socket.close(); reject(error); });
  });
}

/** Wait for a named socket event and reject if it does not arrive in time. */
function nextEvent(socket, name, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(name, listener); reject(new Error(`Timed out waiting for ${name}`)); }, timeoutMs);
    const listener = (data) => { clearTimeout(timer); resolve(data); };
    socket.once(name, listener);
  });
}

/** Confirm a socket event is not delivered to an unauthorized connection. */
function assertNoEvent(socket, name, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(name, listener); resolve(); }, timeoutMs);
    const listener = () => { clearTimeout(timer); reject(new Error(`Unauthorized ${name} event was delivered`)); };
    socket.once(name, listener);
  });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const accounts = [];
  const conversationIds = [];
  const mediaIds = [];
  const sockets = [];
  try {
    let health = await request('/health');
    assert.equal(health.status, 200, 'API health endpoint');
    for (let attempt = 0; attempt < 90 && !health.data.kafkaFanoutReady; attempt += 1) {
      await pause(1000);
      health = await request('/health');
    }
    assert.equal(health.data.kafkaFanoutReady, true, 'Kafka consumer is ready before realtime assertions');
    assert.equal((await request('/api/v1/conversations')).status, 401, 'private API rejects unauthenticated calls');

    const suggestionResult = await expect(`/api/v1/auth/username-suggestions?firstName=Taylor&lastName=${runId}`, {}, 200);
    assert(suggestionResult.suggestions.includes(`taylor.${runId}`), 'username suggestions use first and last name');

    for (const label of ['alice', 'bob', 'carol']) {
      const account = await expect('/api/v1/auth/register', {
        method: 'POST', body: { username: `${label}_${runId}`, firstName: label[0].toUpperCase() + label.slice(1), lastName: 'Tester', phoneOrEmail: `${label}_${runId}@example.test`, password }
      }, 201);
      accounts.push(account);
    }
    const [alice, bob, carol] = accounts;
    await expect('/api/v1/auth/register', {
      method: 'POST', body: { username: alice.user.username.toUpperCase(), firstName: 'Duplicate', lastName: 'Name', phoneOrEmail: `duplicate_${runId}@example.test`, password }
    }, 409);
    const login = await expect('/api/v1/auth/login', { method: 'POST', body: { phoneOrEmail: `alice_${runId}@example.test`, password } }, 200);
    assert.equal(login.user.id, alice.user.id, 'login returns the registered user');
    await expect('/api/v1/auth/login', { method: 'POST', body: { phoneOrEmail: `alice_${runId}@example.test`, password: 'incorrect-password' } }, 401);

    const accountProfile = await expect('/api/v1/account', { token: alice.token }, 200);
    assert.equal(accountProfile.firstName, 'Alice', 'account page profile endpoint returns the account name');
    await expect('/api/v1/account', { token: alice.token, method: 'PATCH', body: { firstName: 'Alice Updated', lastName: 'Tester' } }, 200);
    await expect('/api/v1/account/password', { token: alice.token, method: 'PUT', body: { currentPassword: 'wrong-password', newPassword: 'updated-password' } }, 401);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const profilePhoto = await upload('/api/v1/account/profile-photo', { token: alice.token, type: 'image/png', name: 'profile.png', bytes: png });
    assert.equal(profilePhoto.status, 201, 'profile photo accepts an image upload');
    mediaIds.push(profilePhoto.data.id);
    const storedPhoto = await fetch(`${baseUrl}/api/v1/account/profile-photo`, { headers: { authorization: `Bearer ${alice.token}` } });
    assert.equal(storedPhoto.status, 200, 'profile photo can be read by its owner');
    assert.deepEqual(Buffer.from(await storedPhoto.arrayBuffer()), png, 'profile photo bytes are stored and served unchanged');
    assert.equal((await upload('/api/v1/account/profile-photo', { token: alice.token, type: 'text/plain', name: 'not-image.txt', bytes: Buffer.from('no') })).status, 400, 'profile photo rejects non-image uploads');

    const visibleUsers = await expect('/api/v1/users', { token: alice.token }, 200);
    assert(visibleUsers.some((item) => item.id === bob.user.id), 'user directory includes another account');
    assert.equal(visibleUsers.find((item) => item.id === bob.user.id).firstName, 'Bob', 'user directory includes a user’s real name');

    const direct = await expect('/api/v1/conversations', {
      token: alice.token, method: 'POST', body: { kind: 'direct', title: bob.user.id, memberIds: [bob.user.id] }
    }, 201);
    conversationIds.push(direct.id);
    const bobDirect = (await expect('/api/v1/conversations', { token: bob.token }, 200)).find((item) => item.id === direct.id);
    assert.equal(bobDirect.title, alice.user.id, 'direct conversation resolves the peer for both members');
    await expect(`/api/v1/conversations/${direct.id}/messages`, { token: carol.token }, 403);

    const bobSocket = await connectSocket(bob.token);
    let aliceSocket = await connectSocket(alice.token);
    const carolSocket = await connectSocket(carol.token);
    sockets.push(bobSocket, aliceSocket, carolSocket);
    await assert.rejects(connectSocket('not-a-valid-token'), /Unauthorized/, 'socket handshake rejects invalid tokens');
    let snapshotPromise;
    const snapshotSocket = await connectSocket(bob.token, (socket) => { snapshotPromise = nextEvent(socket, 'presence:snapshot'); });
    sockets.push(snapshotSocket);
    const snapshot = await snapshotPromise;
    assert(snapshot.includes(alice.user.id) && snapshot.includes(bob.user.id), 'new sockets receive the online user snapshot');
    const offlinePresence = nextEvent(bobSocket, 'presence:changed');
    aliceSocket.disconnect();
    const offline = await offlinePresence;
    assert.equal(offline.userId, alice.user.id);
    assert.equal(offline.online, false, 'last socket disconnect broadcasts offline presence');
    const onlinePresence = nextEvent(bobSocket, 'presence:changed');
    aliceSocket = await connectSocket(alice.token);
    sockets.push(aliceSocket);
    const online = await onlinePresence;
    assert.equal(online.userId, alice.user.id);
    assert.equal(online.online, true, 'reconnect broadcasts online presence');
    bobSocket.emit('conversation:join', direct.id);
    aliceSocket.emit('conversation:join', direct.id);
    carolSocket.emit('conversation:join', direct.id);
    await pause(250);
    const presence = execFileSync('docker', ['compose', 'exec', '-T', 'redis', 'redis-cli', 'EXISTS', `presence:user:${bob.user.id}`], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
    assert.equal(presence.trim(), '1', 'active socket is registered in Redis presence');

    const fixtures = [
      { type: 'image/png', name: 'pixel.png', bytes: png },
      { type: 'video/webm', name: 'clip.webm', bytes: Buffer.from('video fixture') },
      { type: 'audio/wav', name: 'voice.wav', bytes: Buffer.from('RIFF voice fixture') },
      { type: 'application/pdf', name: 'notes.pdf', bytes: Buffer.from('%PDF test fixture') }
    ];
    const assets = [];
    for (const fixture of fixtures) {
      const asset = await upload(`/api/v1/conversations/${direct.id}/media`, { token: alice.token, ...fixture });
      assert.equal(asset.status, 201, `${fixture.type} upload succeeds`);
      assets.push(asset.data); mediaIds.push(asset.data.id);
    }
    const attachmentEvent = nextEvent(bobSocket, 'message:created');
    const attachmentMessage = await expect(`/api/v1/conversations/${direct.id}/messages`, { token: alice.token, method: 'POST', body: { clientMessageId: randomUUID(), text: 'media fixture', attachmentIds: assets.map((asset) => asset.id) } }, 201);
    assert.equal(attachmentMessage.attachments.length, fixtures.length, 'message stores attachment references');
    await attachmentEvent;
    for (let index = 0; index < assets.length; index += 1) {
      const download = await fetch(`${baseUrl}/api/v1/conversations/${direct.id}/media/${assets[index].id}`, { headers: { authorization: `Bearer ${bob.token}` } });
      assert.equal(download.status, 200, `${fixtures[index].type} is available to conversation members`);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), fixtures[index].bytes, `${fixtures[index].type} bytes round-trip from disk storage`);
    }
    await expect(`/api/v1/conversations/${direct.id}/media/${assets[0].id}`, { token: carol.token }, 403);
    const typingEvent = nextEvent(bobSocket, 'typing:changed');
    aliceSocket.emit('typing:start', direct.id);
    assert.equal((await typingEvent).typing, true, 'typing event reaches the authorized conversation');
    const typingStopped = nextEvent(bobSocket, 'typing:changed');
    aliceSocket.emit('typing:stop', direct.id);
    assert.equal((await typingStopped).typing, false, 'typing stop event reaches the authorized conversation');

    const liveMessageEvent = nextEvent(bobSocket, 'message:created');
    const blockedMessageEvent = assertNoEvent(carolSocket, 'message:created');
    const clientMessageId = randomUUID();
    const sent = await expect(`/api/v1/conversations/${direct.id}/messages`, {
      token: alice.token, method: 'POST', body: { clientMessageId, text: 'hello from smoke test' }
    }, 201);
    assert.equal((await liveMessageEvent)._id, sent._id, 'Kafka event is delivered to the other socket');
    await blockedMessageEvent;
    const duplicate = await expect(`/api/v1/conversations/${direct.id}/messages`, {
      token: alice.token, method: 'POST', body: { clientMessageId, text: 'hello from smoke test' }
    }, 200);
    assert.equal(duplicate._id, sent._id, 'retry ID prevents duplicate messages');
    const history = await expect(`/api/v1/conversations/${direct.id}/messages?limit=10`, { token: bob.token }, 200);
    assert(history.messages.some((item) => item._id === sent._id), 'MongoDB history is available to conversation members');
    await expect(`/api/v1/conversations/${direct.id}/messages`, {
      token: alice.token, method: 'POST', body: { clientMessageId: randomUUID(), text: 'a second page item' }
    }, 201);
    const firstPage = await expect(`/api/v1/conversations/${direct.id}/messages?limit=1`, { token: bob.token }, 200);
    assert.equal(firstPage.messages.length, 1, 'history respects the requested page size');
    assert(firstPage.nextCursor, 'history includes a cursor when older messages exist');
    const olderPage = await expect(`/api/v1/conversations/${direct.id}/messages?limit=1&before=${firstPage.nextCursor}`, { token: bob.token }, 200);
    assert.equal(olderPage.messages.length, 1, 'cursor loads an older message page');
    await expect(`/api/v1/conversations/${direct.id}/read-cursor`, { token: bob.token, method: 'PUT', body: { messageId: sent._id } }, 204);
    await expect(`/api/v1/conversations/${direct.id}/read-cursor`, { token: bob.token, method: 'PUT', body: { messageId: 'not-an-id' } }, 400);
    await expect(`/api/v1/conversations/${direct.id}/messages/${sent._id}`, { token: bob.token, method: 'DELETE' }, 403);

    const deletedEvent = nextEvent(bobSocket, 'message:deleted');
    const deleted = await expect(`/api/v1/conversations/${direct.id}/messages/${sent._id}`, { token: alice.token, method: 'DELETE' }, 200);
    assert(deleted.deletedAt, 'sender deletion is recorded as a soft delete');
    assert((await deletedEvent).deletedAt, 'delete event is fanned out through Kafka and Socket.IO');

    const group = await expect('/api/v1/conversations', {
      token: alice.token, method: 'POST', body: { kind: 'group', title: `smoke_${runId}`, memberIds: [bob.user.id] }
    }, 201);
    assert.equal(group.title, `smoke_${runId}`, 'group keeps its chosen name');
    assert(group.memberIds.includes(bob.user.id) && !group.memberIds.includes(carol.user.id), 'group includes invited users only');
    conversationIds.push(group.id);
    await expect(`/api/v1/conversations/${group.id}/messages`, { token: bob.token }, 200);
    await expect(`/api/v1/conversations/${group.id}/messages`, { token: carol.token }, 403);
    await expect(`/api/v1/conversations/${group.id}/members`, { token: bob.token, method: 'POST', body: { userId: carol.user.id } }, 403);
    bobSocket.emit('conversation:join', group.id);
    aliceSocket.emit('conversation:join', group.id);
    await pause(250);
    const groupMessageEvent = nextEvent(bobSocket, 'message:created');
    const blockedGroupEvent = assertNoEvent(carolSocket, 'message:created');
    await expect(`/api/v1/conversations/${group.id}/messages`, {
      token: alice.token, method: 'POST', body: { clientMessageId: randomUUID(), text: 'group message' }
    }, 201);
    await groupMessageEvent;
    await blockedGroupEvent;
    const addedConversationEvent = nextEvent(carolSocket, 'conversation:added');
    await expect(`/api/v1/conversations/${group.id}/members`, { token: alice.token, method: 'POST', body: { userId: carol.user.id } }, 201);
    assert.equal((await addedConversationEvent).conversationId, group.id, 'new members receive a conversation notification');
    await expect(`/api/v1/conversations/${group.id}/messages`, { token: carol.token }, 200);
    carolSocket.emit('conversation:join', group.id);
    await expect(`/api/v1/conversations/${group.id}/members/me`, { token: bob.token, method: 'DELETE' }, 204);
    await expect(`/api/v1/conversations/${group.id}/messages`, { token: bob.token }, 403);
    const notAfterLeave = assertNoEvent(bobSocket, 'message:created');
    await expect(`/api/v1/conversations/${group.id}/messages`, {
      token: alice.token, method: 'POST', body: { clientMessageId: randomUUID(), text: 'after leave' }
    }, 201);
    await notAfterLeave;

    for (const socket of sockets) socket.disconnect();
    sockets.length = 0;
    await pause(250);
    const remainingSockets = execFileSync('docker', ['compose', 'exec', '-T', 'redis', 'redis-cli', 'SCARD', `presence:user:${bob.user.id}`], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
    assert.equal(remainingSockets.trim(), '0', 'disconnect removes the socket from Redis presence');

    const metrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(metrics.status, 200, 'Prometheus metrics endpoint');
    assert((await metrics.text()).includes('chat_http_requests_total'), 'metrics include request counters');
    const passwordChange = await expect('/api/v1/account/password', { token: alice.token, method: 'PUT', body: { currentPassword: password, newPassword: 'updated-password' } }, 200);
    await expect('/api/v1/account', { token: alice.token }, 401);
    alice.token = passwordChange.token;
    await expect('/api/v1/account', { token: alice.token }, 200);
    await expect('/api/v1/auth/login', { method: 'POST', body: { phoneOrEmail: `alice_${runId}@example.test`, password } }, 401);
    await expect('/api/v1/auth/login', { method: 'POST', body: { phoneOrEmail: `alice_${runId}@example.test`, password: 'updated-password' } }, 200);
    await expect('/api/v1/account/deactivate', { token: carol.token, method: 'POST', body: { password: 'wrong-password' } }, 401);
    await expect('/api/v1/account/deactivate', { token: carol.token, method: 'POST', body: { password } }, 204);
    await expect('/api/v1/users', { token: carol.token }, 401);
    await expect('/api/v1/auth/login', { method: 'POST', body: { phoneOrEmail: `carol_${runId}@example.test`, password } }, 401);
    const reactivated = await expect('/api/v1/auth/reactivate', { method: 'POST', body: { phoneOrEmail: `carol_${runId}@example.test`, password } }, 200);
    carol.token = reactivated.token;
    await expect('/api/v1/account', { token: carol.token }, 200);
    await expect('/api/v1/account', { token: carol.token, method: 'DELETE', body: { password: 'wrong-password' } }, 401);
    await expect('/api/v1/account', { token: carol.token, method: 'DELETE', body: { password } }, 204);
    await expect('/api/v1/users', { token: carol.token }, 401);
    await expect('/api/v1/auth/login', { method: 'POST', body: { phoneOrEmail: `carol_${runId}@example.test`, password } }, 401);
    console.log('Smoke checks passed: account profile/photo/password/deactivation/deletion, image/video/audio/file upload and download, auth, socket authentication, authorization, Redis presence, direct/group chats, Kafka realtime, typing, pagination, read cursor, deletion, membership removal, metrics.');
  } finally {
    for (const socket of sockets) socket.disconnect();
    if (accounts.length) {
      try {
        const quoted = (ids) => ids.map((id) => `'${id}'`).join(',');
        if (conversationIds.length) {
          const mongoFilter = `db.messages.deleteMany({conversationId:{$in:${JSON.stringify(conversationIds)}}})`;
          execFileSync('docker', ['compose', 'exec', '-T', 'mongo', 'mongosh', '--quiet', 'chat', '--eval', mongoFilter], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore' });
          const conversationList = quoted(conversationIds);
          execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'chat', '-d', 'chat', '-v', 'ON_ERROR_STOP=1', '-c', `DELETE FROM outbox_events WHERE aggregate_id IN (${conversationList}); DELETE FROM conversations WHERE id IN (${conversationList});`], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore' });
        }
        if (mediaIds.length) {
          execFileSync('docker', ['compose', 'exec', '-T', 'backend', 'rm', '-f', ...mediaIds.map((id) => `/data/uploads/${id}`)], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore' });
          execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'chat', '-d', 'chat', '-v', 'ON_ERROR_STOP=1', '-c', `DELETE FROM media_assets WHERE id IN (${quoted(mediaIds)});`], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore' });
        }
        const userIds = accounts.map((account) => account.user.id);
        execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'chat', '-d', 'chat', '-v', 'ON_ERROR_STOP=1', '-c', `DELETE FROM users WHERE id IN (${quoted(userIds)});`], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore' });
      } catch (error) {
        console.warn('Could not remove smoke-test records:', error.message);
      }
    }
  }
}

main().catch((error) => { console.error('Smoke check failed:', error); process.exitCode = 1; });
