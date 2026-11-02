import { FormEvent, useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';

const API = import.meta.env.VITE_API_URL ?? '';
type User = { id: string; username: string; firstName?: string; lastName?: string };
type Conversation = { id: string; kind: 'direct' | 'group'; title: string | null; created_by?: string; role?: string; memberIds?: string[] };
type Attachment = { id: string; name: string; contentType: string; size: number };
type Message = { _id: string; conversationId: string; senderId: string; body: { text: string }; attachments?: Attachment[]; createdAt: string; deletedAt?: string | null };

/** Fetch an authorized attachment and render it without embedding file bytes in message data. */
function MessageAttachment({ token, conversationId, attachment }: { token: string; conversationId: string; attachment: Attachment }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let objectUrl = '';
    let active = true;
    void fetch(`${API}/api/v1/conversations/${conversationId}/media/${attachment.id}`, { headers: { authorization: `Bearer ${token}` } })
      .then((response) => { if (!response.ok) throw new Error('Attachment unavailable'); return response.blob(); })
      .then((blob) => { if (active) { objectUrl = URL.createObjectURL(blob); setUrl(objectUrl); } });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [token, conversationId, attachment.id]);
  if (!url) return <span className="attachment-loading">Loading {attachment.name}…</span>;
  if (attachment.contentType.startsWith('image/')) return <a className="attachment-image" href={url} target="_blank" rel="noreferrer"><img src={url} alt={attachment.name}/></a>;
  if (attachment.contentType.startsWith('video/')) return <video className="attachment-video" src={url} controls preload="metadata" aria-label={attachment.name}/>;
  if (attachment.contentType.startsWith('audio/')) return <audio className="attachment-audio" src={url} controls preload="metadata" aria-label={attachment.name}/>;
  return <a className="attachment-file" href={url} download={attachment.name}>↧ {attachment.name} · {(attachment.size / (1024 * 1024)).toFixed(2)} MB</a>;
}

/** Small React client for account access, conversation selection and live chat. */
export default function App() {
  const [token, setToken] = useState(localStorage.getItem('token') ?? '');
  const [user, setUser] = useState<User | null>(JSON.parse(localStorage.getItem('user') ?? 'null'));
  const [contact, setContact] = useState('');
  const [password, setPassword] = useState('');
  const [authMode, setAuthMode] = useState<'register' | 'login'>('register');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [username, setUsername] = useState('');
  const [usernameSuggestions, setUsernameSuggestions] = useState<string[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [active, setActive] = useState<Conversation | null>(null);
  const [accountPage, setAccountPage] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [groupName, setGroupName] = useState('');
  const [invitePickerOpen, setInvitePickerOpen] = useState(false);
  const [selectedInviteIds, setSelectedInviteIds] = useState<string[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [error, setError] = useState('');
  const socketRef = useRef<Socket | null>(null);
  const typingTimer = useRef<number | undefined>(undefined);
  const filePickerRef = useRef<HTMLInputElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingChunks = useRef<Blob[]>([]);
  const usernameEdited = useRef(false);
  const [typingUser, setTypingUser] = useState('');
  const [onlineUsers, setOnlineUsers] = useState<Set<string>>(new Set());
  const visibleMessages = messages.filter((message) => !searchQuery.trim() || message.body.text.toLowerCase().includes(searchQuery.trim().toLowerCase()));

  useEffect(() => {
    if (authMode !== 'register' || !firstName.trim() || !lastName.trim()) {
      setUsernameSuggestions([]);
      if (!firstName.trim() || !lastName.trim()) setUsername('');
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({ firstName, lastName });
      void fetch(`${API}/api/v1/auth/username-suggestions?${query}`)
        .then((response) => response.json())
        .then(({ suggestions }: { suggestions: string[] }) => {
          if (!current) return;
          setUsernameSuggestions(suggestions);
          if (!usernameEdited.current) setUsername(suggestions[0] ?? '');
        })
        .catch(() => { if (current) setUsernameSuggestions([]); });
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [authMode, firstName, lastName]);

  /** Send a JSON request and attach the current access token when available. */
  async function request(path: string, init: RequestInit = {}) {
    const response = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers } });
    if (!response.ok) throw new Error((await response.json()).error ?? 'Request failed');
    return response.status === 204 ? null : response.json();
  }

  /** Register a new account or sign in and persist its access token. */
  async function authenticate(mode: 'register' | 'login', event: FormEvent) {
    event.preventDefault(); setError('');
    try {
      const registration = mode === 'register' ? { username, firstName, lastName } : {};
      const result = await request(`/api/v1/auth/${mode}`, { method: 'POST', body: JSON.stringify({ ...registration, phoneOrEmail: contact, password }) });
      localStorage.setItem('token', result.token); localStorage.setItem('user', JSON.stringify(result.user));
      setToken(result.token); setUser(result.user);
    } catch (e) { setError((e as Error).message); }
  }

  async function reactivateAccount() {
    setError('');
    try {
      const result = await request('/api/v1/auth/reactivate', { method: 'POST', body: JSON.stringify({ phoneOrEmail: contact, password }) });
      localStorage.setItem('token', result.token); localStorage.setItem('user', JSON.stringify(result.user));
      setToken(result.token); setUser(result.user);
    } catch (e) { setError((e as Error).message); }
  }

  /** Load users and conversations available to the current account. */
  async function refreshLists() {
    const [nextUsers, nextConversations] = await Promise.all([request('/api/v1/users'), request('/api/v1/conversations')]);
    setUsers(nextUsers.filter((item: User) => item.id !== user?.id)); setConversations(nextConversations);
  }
  useEffect(() => { if (token && user) void refreshLists().catch((e) => setError(e.message)); }, [token, user]);

  useEffect(() => {
    if (!token) return;
    const socket: Socket = io(API, { auth: { token } });
    socketRef.current = socket;
    socket.on('presence:snapshot', (ids: string[]) => setOnlineUsers(new Set(ids)));
    socket.on('presence:changed', ({ userId, online }: { userId: string; online: boolean }) => setOnlineUsers((old) => {
      const next = new Set(old);
      if (online) next.add(userId); else next.delete(userId);
      return next;
    }));
    socket.on('conversation:added', () => { void refreshLists().catch((e) => setError(e.message)); });
    return () => { socket.disconnect(); socketRef.current = null; setOnlineUsers(new Set()); };
  }, [token]);

  useEffect(() => {
    setPendingFiles([]);
    if (!token || !active || !socketRef.current) return;
    const socket = socketRef.current;
    socket.emit('conversation:join', active.id);
    const onMessage = (message: Message) => { if (message.conversationId === active.id) setMessages((old) => old.some((m) => m._id === message._id) ? old : [...old, message]); };
    const onDeleted = (message: Message) => setMessages((old) => old.map((item) => item._id === message._id ? message : item));
    const onTyping = (event: { conversationId: string; userId: string; typing: boolean }) => {
      if (event.conversationId === active.id && event.userId !== user?.id) setTypingUser(event.typing ? event.userId : '');
    };
    socket.on('message:created', onMessage);
    socket.on('message:deleted', onDeleted);
    socket.on('typing:changed', onTyping);
    void request(`/api/v1/conversations/${active.id}/messages`).then((page) => {
      setMessages(page.messages);
      setNextCursor(page.nextCursor);
      const last = page.messages.at(-1);
      if (last) void request(`/api/v1/conversations/${active.id}/read-cursor`, { method: 'PUT', body: JSON.stringify({ messageId: last._id }) });
    }).catch((e) => setError(e.message));
    return () => { socket.emit('conversation:leave', active.id); socket.off('message:created', onMessage); socket.off('message:deleted', onDeleted); socket.off('typing:changed', onTyping); setTypingUser(''); };
  }, [token, active?.id]);

  /** Find or create a direct conversation with the selected user. */
  async function openDirect(other: User) {
    try {
      let conversation = conversations.find((item) => item.kind === 'direct' && item.title === other.id);
      if (!conversation) {
        conversation = await request('/api/v1/conversations', { method: 'POST', body: JSON.stringify({ kind: 'direct', title: other.id, memberIds: [other.id] }) });
        setConversations((old) => [conversation!, ...old]);
      }
      setActive(conversation ?? null); setMessages([]); setNextCursor(null);
    } catch (e) { setError((e as Error).message); }
  }

  /** Create a named group and invite only the users selected in the picker. */
  async function createGroup(event: FormEvent) {
    event.preventDefault();
    try { const room = await request('/api/v1/conversations', { method: 'POST', body: JSON.stringify({ kind: 'group', title: groupName.trim(), memberIds: selectedInviteIds }) }); setConversations((old) => [room, ...old]); setActive(room); setNextCursor(null); setGroupName(''); setSelectedInviteIds([]); setInvitePickerOpen(false); }
    catch (e) { setError((e as Error).message); }
  }

  /** Submit one message using a client ID so network retries are safe. */
  async function sendMessage(event: FormEvent) {
    event.preventDefault(); if (!active || (!text.trim() && pendingFiles.length === 0)) return;
    try {
      const uploaded: Attachment[] = [];
      for (const file of pendingFiles) {
        if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} exceeds the 25 MB limit`);
        const response = await fetch(`${API}/api/v1/conversations/${active.id}/media`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file });
        if (!response.ok) throw new Error((await response.json()).error ?? 'File upload failed');
        uploaded.push(await response.json());
      }
      const message = await request(`/api/v1/conversations/${active.id}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId: crypto.randomUUID(), text, attachmentIds: uploaded.map((file) => file.id) }) });
      setMessages((old) => old.some((item) => item._id === message._id) ? old : [...old, message]); setText(''); setPendingFiles([]);
    } catch (e) { setError((e as Error).message); }
  }

  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [recording, setRecording] = useState(false);

  /** Capture a short voice clip with the browser microphone and stage it to send. */
  async function toggleVoiceRecording() {
    if (recording && mediaRecorderRef.current) { mediaRecorderRef.current.stop(); setRecording(false); return; }
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('Voice recording is unavailable in this browser');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, preferred ? { mimeType: preferred } : undefined);
      recordingChunks.current = [];
      recorder.ondataavailable = (event) => { if (event.data.size) recordingChunks.current.push(event.data); };
      recorder.onstop = () => {
        const type = recorder.mimeType || 'audio/webm';
        const file = new File(recordingChunks.current, `voice-${Date.now()}.${type.includes('mp4') ? 'm4a' : 'webm'}`, { type });
        if (file.size) setPendingFiles((old) => [...old, file]);
        stream.getTracks().forEach((track) => track.stop());
        mediaRecorderRef.current = null;
      };
      mediaRecorderRef.current = recorder;
      recorder.start(); setRecording(true);
    } catch (e) { setError((e as Error).message || 'Microphone permission is required to record voice messages'); setRecording(false); }
  }

  /** Soft-delete one of the current user's messages. */
  async function deleteMessage(messageId: string) {
    if (!active) return;
    try {
      const deleted = await request(`/api/v1/conversations/${active.id}/messages/${messageId}`, { method: 'DELETE' });
      setMessages((old) => old.map((item) => item._id === deleted._id ? deleted : item));
    } catch (e) { setError((e as Error).message); }
  }

  /** Fetch the next older page and prepend it to the current conversation. */
  async function loadOlderMessages() {
    if (!active || !nextCursor) return;
    try {
      const page = await request(`/api/v1/conversations/${active.id}/messages?before=${encodeURIComponent(nextCursor)}`);
      setMessages((old) => [...page.messages, ...old.filter((item) => !page.messages.some((older: Message) => older._id === item._id))]);
      setNextCursor(page.nextCursor);
    } catch (e) { setError((e as Error).message); }
  }

  /** Add one nonmember to a group when the current user is its admin. */
  async function addGroupMember(userId: string) {
    if (!active || !userId) return;
    try {
      await request(`/api/v1/conversations/${active.id}/members`, { method: 'POST', body: JSON.stringify({ userId }) });
      const updated = { ...active, memberIds: [...(active.memberIds ?? []), userId] };
      setActive(updated);
      setConversations((old) => old.map((room) => room.id === updated.id ? updated : room));
      setError('Member added to the group.');
    } catch (e) { setError((e as Error).message); }
  }

  /** Leave the selected group and close its message view. */
  async function leaveGroup() {
    if (!active) return;
    try {
      await request(`/api/v1/conversations/${active.id}/members/me`, { method: 'DELETE' });
      setConversations((old) => old.filter((room) => room.id !== active.id));
      setActive(null); setMessages([]); setNextCursor(null);
    } catch (e) { setError((e as Error).message); }
  }
  /** Clear the local session and return to the account screen. */
  function logout() { if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop(); localStorage.clear(); setToken(''); setUser(null); setActive(null); setMessages([]); setAccountPage(false); }

  if (!token) return <main className="auth"><form onSubmit={(e) => void authenticate(authMode, e)}><span className="eyebrow">OPEN SOURCE · REALTIME</span><h1>Chat, built to learn.</h1><p>{authMode === 'register' ? 'Create your account and choose a username.' : 'Sign in to your local chat workspace.'}</p>{authMode === 'register' && <><div className="name-fields"><input value={firstName} onChange={(e) => { setFirstName(e.target.value); usernameEdited.current = false; }} placeholder="First name" autoComplete="given-name" required/><input value={lastName} onChange={(e) => { setLastName(e.target.value); usernameEdited.current = false; }} placeholder="Last name" autoComplete="family-name" required/></div><label className="field-label" htmlFor="suggested-username">Username</label><input id="suggested-username" value={username} onChange={(e) => { usernameEdited.current = true; setUsername(e.target.value.toLowerCase()); }} placeholder="Choose a username" minLength={3} maxLength={30} required/><div className="suggestions" aria-label="Username suggestions">{usernameSuggestions.map((suggestion) => <button key={suggestion} type="button" className={username === suggestion ? 'chosen' : ''} onClick={() => { usernameEdited.current = true; setUsername(suggestion); }}>@{suggestion}</button>)}</div></>}<input value={contact} onChange={(e) => setContact(e.target.value)} placeholder="Email or phone" autoComplete="username" required/><input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="Password (8+ characters)" autoComplete={authMode === 'register' ? 'new-password' : 'current-password'} required/><div className="actions"><button>{authMode === 'register' ? 'Create account' : 'Sign in'}</button><button type="button" className="secondary" onClick={() => { setAuthMode(authMode === 'register' ? 'login' : 'register'); setError(''); }}>{authMode === 'register' ? 'Sign in' : 'Create account'}</button></div>{error && <small className="error">{error}</small>}{authMode === 'login' && error.toLowerCase().includes('deactivated') && <button type="button" className="reactivate-button" onClick={() => void reactivateAccount()}>Reactivate account</button>}</form></main>;

  if (accountPage) return <AccountPage token={token} onToken={(next) => { localStorage.setItem('token', next); setToken(next); }} onUser={(next) => { localStorage.setItem('user', JSON.stringify(next)); setUser(next); }} onBack={() => setAccountPage(false)} onLogout={logout}/>;

  return <main className="layout"><aside className="sidebar"><header className="brand"><span className="brand-icon">✳</span><div><strong>huddle</strong><small>your little corner</small></div><button className="icon-button" title="Log out" onClick={logout}>↗</button></header><div className="profile"><div className="avatar">{user?.username?.[0]?.toUpperCase()}</div><div><strong>{user?.firstName ?? user?.username}</strong><small>@{user?.username} · Online</small></div><button type="button" className="account-link" title="Account settings" onClick={() => setAccountPage(true)}>Account</button></div><div className="side-title"><span>PEOPLE</span><span>{users.length}</span></div><div className="people-list">{users.map((item) => <button className="person" key={item.id} onClick={() => void openDirect(item)} title={`Message ${item.firstName ?? item.username}`}><span className="avatar pastel">{(item.firstName ?? item.username)[0]?.toUpperCase()}</span><span className="person-name"><strong>{[item.firstName,item.lastName].filter(Boolean).join(' ') || item.username}</strong><small>@{item.username}</small></span><i className={onlineUsers.has(item.id) ? "online" : ""}/></button>)}</div><form className="group-form" onSubmit={createGroup}><input placeholder="Name your group" aria-label="Group name" value={groupName} onChange={(e) => setGroupName(e.target.value)} minLength={2} required/><button type="button" className="invite-toggle" title="Choose group members" onClick={() => setInvitePickerOpen((open) => !open)}>Invite</button><button title="Create group" aria-label="Create group">＋</button></form>{invitePickerOpen && <div className="invite-picker"><strong>Invite people</strong>{users.length === 0 && <small>No other accounts yet.</small>}{users.map((item) => <label key={item.id}><input type="checkbox" checked={selectedInviteIds.includes(item.id)} onChange={(event) => setSelectedInviteIds((selected) => event.target.checked ? [...selected, item.id] : selected.filter((id) => id !== item.id))}/><span>{[item.firstName,item.lastName].filter(Boolean).join(' ') || item.username}<small>@{item.username}</small></span></label>)}</div>}<div className="side-title"><span>CONVERSATIONS</span></div><div className="conversation-list">{conversations.map((room) => <button key={room.id} className={`room ${active?.id === room.id ? 'selected' : ''}`} onClick={() => { setActive(room); setMessages([]); setNextCursor(null); }}><span>{room.kind === 'group' ? '#' : '◦'}</span>{room.kind === 'group' ? room.title : users.find((item) => item.id === room.title)?.username ?? 'Direct message'}</button>)}</div><div className="sidebar-foot">Made for meaningful conversations <span>♡</span></div></aside>
    <section className="chat"><header className="chat-header"><div className="channel-icon">{active?.kind === 'group' ? '#' : '✳'}</div><div><strong>{active?.kind === 'group' ? active.title : active ? users.find((item) => item.id === active.title)?.username ?? 'A quiet little chat' : 'Welcome to huddle'}</strong><small>{active?.kind === 'direct' && onlineUsers.has(active.title ?? '') ? 'Online now' : active ? 'A little space for you to connect' : 'Pick a conversation to get started'}</small></div>{active?.kind === 'group' && <div className="group-actions">{active.role === 'admin' && <select aria-label="Invite a user to this group" defaultValue="" onChange={(event) => void addGroupMember(event.target.value)}><option value="" disabled>Invite a user…</option>{users.filter((item) => !active.memberIds?.includes(item.id)).map((item) => <option key={item.id} value={item.id}>{[item.firstName,item.lastName].filter(Boolean).join(' ') || item.username} · @{item.username}</option>)}</select>}<button type="button" onClick={() => void leaveGroup()}>Leave group</button></div>}<button type="button" className="icon-button" title="Search messages" aria-label="Search messages" onClick={() => { setSearchOpen((open) => !open); setSearchQuery(''); }}>⌕</button><button type="button" className="icon-button" title="Conversation details" aria-label="Conversation details" aria-expanded={detailsOpen} disabled={!active} onClick={() => setDetailsOpen((open) => !open)}>•••</button></header>{searchOpen && active && <input className="message-search" aria-label="Search messages" placeholder="Search this conversation…" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)}/ >}{detailsOpen && active && <aside className="conversation-details"><strong>Conversation details</strong><small>{active.kind === 'group' ? 'Group members' : 'Participants'}</small><ul>{(active.memberIds ?? []).map((memberId) => <li key={memberId}>{memberId === user?.id ? `${user.firstName ?? user.username} (you)` : users.find((item) => item.id === memberId)?.firstName ? `${users.find((item) => item.id === memberId)?.firstName} ${users.find((item) => item.id === memberId)?.lastName ?? ''}` : users.find((item) => item.id === memberId)?.username ?? 'Member'}</li>)}</ul></aside>}{active ? <><div className="messages">{nextCursor && <button className="load-older" onClick={() => void loadOlderMessages()}>Load older messages</button>}{messages.length === 0 && <div className="empty"><span>✳</span><h2>It's nice and quiet here.</h2><p>Send the first message and get the conversation going.</p></div>}{visibleMessages.map((message) => <article className={`message ${message.senderId === user?.id ? 'mine' : ''}`} key={message._id}><div className="avatar pastel">{message.senderId === user?.id ? user?.username[0]?.toUpperCase() : users.find((item) => item.id === message.senderId)?.username[0]?.toUpperCase() ?? '·'}</div><div><strong>{message.senderId === user?.id ? 'You' : users.find((item) => item.id === message.senderId)?.username ?? 'Friend'} <time>{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></strong>{(message.body.text || message.deletedAt) && <p>{message.deletedAt ? 'This message was deleted.' : message.body.text}{!message.deletedAt && message.senderId === user?.id && <button className="delete-message" type="button" onClick={() => void deleteMessage(message._id)}>Delete</button>}</p>}{message.attachments?.map((attachment) => <MessageAttachment key={attachment.id} token={token} conversationId={active.id} attachment={attachment}/>)}</div></article>)}{searchQuery && visibleMessages.length === 0 && <p className="no-search-results">No messages match your search.</p>}{typingUser && <small className="typing">{users.find((item) => item.id === typingUser)?.username ?? 'Someone'} is typing…</small>}</div><form className="composer" onSubmit={sendMessage}><input value={text} onChange={(e) => { setText(e.target.value); socketRef.current?.emit('typing:start', active.id); window.clearTimeout(typingTimer.current); typingTimer.current = window.setTimeout(() => socketRef.current?.emit('typing:stop', active.id), 900); }} placeholder={`Message ${active.kind === 'group' ? active.title : 'your friend'}…`}/><div className="composer-tools">{pendingFiles.map((file,index)=><span className="pending-file" key={`${file.name}-${index}`}>{file.name}<button type="button" aria-label={`Remove ${file.name}`} onClick={() => setPendingFiles((old)=>old.filter((_item,position)=>position!==index))}>×</button></span>)}<input ref={filePickerRef} className="file-picker" type="file" multiple aria-label="Choose attachments" accept="image/*,video/*,audio/*,.pdf,.txt,.csv,.zip" onChange={(event)=>{const files=Array.from(event.currentTarget.files??[]);if(files.length+pendingFiles.length>10)setError('Choose up to 10 files per message');else setPendingFiles((old)=>[...old,...files]);event.currentTarget.value='';}}/><button type="button" className="tool-button" title="Attach files" aria-label="Attach files" onClick={()=>filePickerRef.current?.click()}>📎</button><button type="button" className={`tool-button ${recording?'recording':''}`} title={recording?'Stop recording':'Record voice message'} aria-label={recording?'Stop voice recording':'Start voice recording'} onClick={()=>void toggleVoiceRecording()}>{recording?'■':'●'}</button><button disabled={!text.trim()&&!pendingFiles.length} aria-label="Send message">↑</button></div></form></> : <div className="empty welcome"><span>✳</span><h2>A softer place to talk.</h2><p>Choose a conversation to get started.</p></div>}{error && <div className="toast" onClick={() => setError('')}>{error}　×</div>}</section></main>;
}

type AccountProfile = User & { phoneOrEmail: string; profilePhotoAssetId: string | null };

/** Account settings for profile, password, photo, deactivation and deletion. */
function AccountPage({ token, onToken, onUser, onBack, onLogout }: { token: string; onToken: (token: string) => void; onUser: (user: User) => void; onBack: () => void; onLogout: () => void }) {
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [photoUrl, setPhotoUrl] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [dangerPassword, setDangerPassword] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const photoPicker = useRef<HTMLInputElement>(null);
  const photoUrlRef = useRef('');
  useEffect(() => () => { if (photoUrlRef.current) URL.revokeObjectURL(photoUrlRef.current); }, []);

  async function api(path: string, init: RequestInit = {}) {
    const response = await fetch(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...init.headers } });
    if (!response.ok) throw new Error((await response.json()).error ?? 'Request failed');
    return response.status === 204 ? null : response.json();
  }

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    void api('/api/v1/account').then(async (data: AccountProfile) => {
      if (!active) return;
      setProfile(data);
      if (data.profilePhotoAssetId) {
        const response = await fetch(`${API}/api/v1/account/profile-photo`, { headers: { authorization: `Bearer ${token}` } });
        if (response.ok) { objectUrl = URL.createObjectURL(await response.blob()); photoUrlRef.current = objectUrl; if (active) setPhotoUrl(objectUrl); }
      }
    }).catch((e) => { if (active) setError(e.message); });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [token]);

  async function saveProfile(event: FormEvent) {
    event.preventDefault(); if (!profile) return;
    setBusy(true); setError(''); setNotice('');
    try { const saved = await api('/api/v1/account', { method: 'PATCH', body: JSON.stringify({ firstName: profile.firstName, lastName: profile.lastName }) }); setProfile(saved); onUser(saved); setNotice('Profile updated.'); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function uploadPhoto(file?: File) {
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > 5 * 1024 * 1024) { setError('Choose an image up to 5 MB.'); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch(`${API}/api/v1/account/profile-photo`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': file.type, 'x-file-name': encodeURIComponent(file.name) }, body: file });
      if (!response.ok) throw new Error((await response.json()).error ?? 'Photo upload failed');
      const saved = await response.json(); if (photoUrlRef.current) URL.revokeObjectURL(photoUrlRef.current); photoUrlRef.current = URL.createObjectURL(file); setPhotoUrl(photoUrlRef.current); setProfile((old) => old ? { ...old, profilePhotoAssetId: saved.id } : old); setNotice('Profile photo updated.');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function changePassword(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try { const result = await api('/api/v1/account/password', { method: 'PUT', body: JSON.stringify({ currentPassword, newPassword }) }); onToken(result.token); setCurrentPassword(''); setNewPassword(''); setNotice('Password updated. Other sessions have been signed out.'); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function deactivateAccount() {
    setBusy(true); setError('');
    try { await api('/api/v1/account/deactivate', { method: 'POST', body: JSON.stringify({ password: dangerPassword }) }); onLogout(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function deleteAccount() {
    setBusy(true); setError('');
    try { await api('/api/v1/account', { method: 'DELETE', body: JSON.stringify({ password: dangerPassword }) }); onLogout(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return <main className="account-page"><header className="account-header"><button type="button" className="secondary" onClick={onBack}>← Back to chats</button><h1>Account</h1><p>Manage your profile and account access.</p></header>{error && <p className="account-error" role="alert">{error}</p>}{notice && <p className="account-notice" role="status">{notice}</p>}{profile && <><section className="account-card profile-card"><div className="profile-photo">{photoUrl ? <img src={photoUrl} alt="Profile"/> : <span>{profile.firstName?.[0]?.toUpperCase() ?? profile.username[0]?.toUpperCase()}</span>}</div><div><h2>Profile photo</h2><p>Images are stored as files; the account database only keeps a reference.</p><input ref={photoPicker} className="file-picker" type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={(event) => { void uploadPhoto(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }}/><button type="button" disabled={busy} onClick={() => photoPicker.current?.click()}>{photoUrl ? 'Change photo' : 'Add photo'}</button></div></section><form className="account-card account-form" onSubmit={saveProfile}><h2>Profile details</h2><label>First name<input value={profile.firstName ?? ''} onChange={(e) => setProfile({ ...profile, firstName: e.target.value })} required/></label><label>Last name<input value={profile.lastName ?? ''} onChange={(e) => setProfile({ ...profile, lastName: e.target.value })} required/></label><label>Username<input value={`@${profile.username}`} readOnly/></label><label>Email or phone<input value={profile.phoneOrEmail} readOnly/></label><button disabled={busy}>Save profile</button></form><form className="account-card account-form" onSubmit={changePassword}><h2>Update password</h2><label>Current password<input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required/></label><label>New password<input type="password" autoComplete="new-password" minLength={8} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required/></label><button disabled={busy}>Update password</button></form><section className="account-card danger-zone"><h2>Deactivate or delete</h2><p>Deactivation hides your account until you reactivate it when signing in. Deletion anonymizes your profile and cannot be undone.</p><label>Confirm with your password<input type="password" autoComplete="current-password" value={dangerPassword} onChange={(e) => setDangerPassword(e.target.value)} required/></label><div><button type="button" className="secondary" disabled={busy || !dangerPassword} onClick={() => void deactivateAccount()}>Deactivate account</button><button type="button" className="delete-account" disabled={busy || !dangerPassword} onClick={() => void deleteAccount()}>Delete account</button></div></section></>}</main>;
}
