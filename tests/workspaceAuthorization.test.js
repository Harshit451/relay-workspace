import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { startRelayHarness, connectSocket } from './helpers/relayHarness.js';
import { request as clientRequest } from '../client/src/services/api.js';
import {
  createWorkspaceSession, selectAvailableWorkspace, sendWorkspaceMessage,
} from '../client/src/services/workspaceSession.js';

let app;
let primary;
let secondary;
let unrelated;
let actor;
let participant;
let outsider;
let noDefault;
let staleDefault;
let channel;
let otherChannel;
let privateDm;
let privateGroup;
let token;
let passwordHash;
const password = 'synthetic-relay-passphrase';
const stringId = (value) => String(value._id);
const codeFor = (response, status, code) => {
  assert.equal(response.status, status);
  assert.equal(response.body.code, code);
};
const eventAck = (socket, name, payload) => socket.timeout(3000).emitWithAck(name, payload);
const socketCode = async (value, code) => assert.rejects(connectSocket(app.socket(value)), (error) => {
  assert.equal(error.data?.code, code);
  return true;
});

async function account(name, fields = {}) {
  return app.User.create({
    name, email: name.toLowerCase() + '@example.invalid', initials: name.slice(0, 2),
    avatarColor: '#123456', passwordHash, ...fields,
  });
}
function workspaceRequest(path, workspaceId, more = {}) {
  return app.request(path, { token, workspaceId, ...more });
}

before(async () => {
  app = await startRelayHarness();
  passwordHash = await bcrypt.hash(password, 4);
  actor = await account('Actor');
  participant = await account('Participant');
  outsider = await account('Outsider');
  noDefault = await account('NoDefault');
  staleDefault = await account('StaleDefault');
  primary = await app.Workspace.create({
    name: 'Primary', createdBy: actor._id, members: [{ userId: actor._id, role: 'owner' }, { userId: participant._id }],
  });
  secondary = await app.Workspace.create({
    name: 'Secondary', createdBy: participant._id, members: [{ userId: participant._id, role: 'owner' }, { userId: actor._id }],
  });
  // Creator metadata and the mirror deliberately disagree with the actual roster.
  unrelated = await app.Workspace.create({
    name: 'Unrelated', createdBy: actor._id, members: [{ userId: outsider._id, role: 'owner' }],
  });
  await app.User.updateOne({ _id: actor._id }, {
    workspaceId: primary._id, workspaceName: 'Primary', workspaceIds: [primary._id, unrelated._id],
  });
  await app.User.updateOne({ _id: participant._id }, {
    workspaceId: primary._id, workspaceName: 'Primary', workspaceIds: [primary._id, secondary._id],
  });
  await app.User.updateOne({ _id: staleDefault._id }, {
    workspaceId: primary._id, workspaceIds: [primary._id],
  });
  token = app.tokenFor(actor);
  channel = await app.Conversation.create({ name: 'primary-public', workspaceId: primary._id, type: 'channel' });
  otherChannel = await app.Conversation.create({ name: 'secondary-public', workspaceId: secondary._id, type: 'channel' });
  privateDm = await app.Conversation.create({ workspaceId: primary._id, type: 'dm', memberIds: [participant._id, outsider._id] });
  privateGroup = await app.Conversation.create({
    name: 'private-group', workspaceId: primary._id, type: 'group', memberIds: [participant._id], adminIds: [participant._id],
  });
  await app.Message.create({
    channelId: privateDm._id, authorId: participant._id, authorName: 'Participant',
    authorInitials: 'PA', avatarColor: '#123456', body: 'private synthetic search marker',
  });
});

after(async () => { if (app) await app.stop(); });

test('valid explicit workspace selection resolves its own public channels', async () => {
  const result = await workspaceRequest('/api/channels', stringId(secondary));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.channels.map(stringId), [stringId(otherChannel)]);
});

test('absent workspace selection uses the authorized stored default', async () => {
  const result = await workspaceRequest('/api/channels');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.channels.map(stringId), [stringId(channel)]);
});

test('no workspace and no authorized default gives WORKSPACE_REQUIRED', async () => {
  codeFor(await workspaceRequest('/api/channels', undefined, { token: app.tokenFor(noDefault) }), 403, 'WORKSPACE_REQUIRED');
});

test('an explicitly empty or malformed selector fails instead of using the default', async () => {
  for (const value of ['', 'bad-id', '123456789012']) {
    codeFor(await workspaceRequest('/api/channels', value), 400, 'INVALID_WORKSPACE');
  }
});

test('nonexistent and unauthorized workspace requests return identical 403 responses', async () => {
  const nonexistent = await workspaceRequest('/api/channels', String(new app.mongoose.Types.ObjectId()));
  const forbidden = await workspaceRequest('/api/channels', stringId(primary), { token: app.tokenFor(outsider) });
  codeFor(nonexistent, 403, 'WORKSPACE_FORBIDDEN');
  assert.deepEqual(nonexistent, forbidden);
});

test('an explicitly denied write executes in neither requested nor default workspace', async () => {
  const total = await app.Conversation.countDocuments();
  codeFor(await workspaceRequest('/api/channels', stringId(unrelated), {
    method: 'POST', body: { name: 'denied-test-channel' },
  }), 403, 'WORKSPACE_FORBIDDEN');
  assert.equal(await app.Conversation.countDocuments(), total);
});

test('roster-only access succeeds and never repairs the mirror during authorization', async () => {
  const before = await app.User.findById(actor._id).lean();
  assert.equal((await workspaceRequest('/api/workspaces/current', stringId(secondary))).status, 200);
  const after = await app.User.findById(actor._id).lean();
  assert.deepEqual(after.workspaceIds, before.workspaceIds);
  assert.deepEqual(after.updatedAt, before.updatedAt);
});

test('mirror-only access and creator metadata do not grant authorization', async () => {
  codeFor(await workspaceRequest('/api/workspaces/current', stringId(unrelated)), 403, 'WORKSPACE_FORBIDDEN');
});

test('stale stored default cannot grant access or create a workspace', async () => {
  const total = await app.Workspace.countDocuments();
  codeFor(await workspaceRequest('/api/workspaces/current', undefined, { token: app.tokenFor(staleDefault) }), 403, 'WORKSPACE_REQUIRED');
  assert.equal(await app.Workspace.countDocuments(), total);
});

test('account recovery lists both roster memberships despite a stale or malformed selection', async () => {
  const listing = await workspaceRequest('/api/workspaces', 'outdated');
  assert.equal(listing.status, 200);
  assert.deepEqual(new Set(listing.body.workspaces.map(stringId)), new Set([stringId(primary), stringId(secondary)]));
  const me = await workspaceRequest('/api/me', 'outdated');
  assert.equal(me.status, 200);
  assert.equal(me.body.user.workspaceId, stringId(primary));
  assert.equal((await app.request('/api/me')).status, 401);
});

test('profile update preserves the stored default and broadcasts to the selected workspace', async () => {
  const socket = await connectSocket(app.socket({ token: app.tokenFor(participant), workspaceId: stringId(secondary) }));
  try {
    const broadcast = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Profile presence event not delivered')), 3000);
      socket.on('presence:update', (event) => {
        if (event.id === stringId(actor) && event.status === 'Focused') {
          clearTimeout(timer);
          resolve(event);
        }
      });
    });
    const result = await workspaceRequest('/api/me', stringId(secondary), {
      method: 'PATCH', body: { status: 'Focused', name: 'Actor Updated' },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.user.workspaceId, stringId(primary));
    await broadcast;
    const saved = await app.User.findById(actor._id);
    assert.equal(String(saved.workspaceId), stringId(primary));
    assert.equal(saved.workspaceName, 'Primary');
    assert.equal(saved.name, 'Actor Updated');
    assert.equal(saved.status, 'Focused');
    assert.equal((await workspaceRequest('/api/me', '', { method: 'PATCH', body: { status: 'Away' } })).status, 200);
  } finally { socket.disconnect(); }
});

test('socket handshakes distinguish absent, malformed, unauthorized and invalid authentication', async () => {
  const defaultSocket = await connectSocket(app.socket({ token }));
  defaultSocket.disconnect();
  const rosterOnly = await connectSocket(app.socket({ token, workspaceId: stringId(secondary) }));
  rosterOnly.disconnect();
  await socketCode({ token, workspaceId: '' }, 'INVALID_WORKSPACE');
  await socketCode({ token, workspaceId: null }, 'INVALID_WORKSPACE');
  await socketCode({ token, workspaceId: stringId(unrelated) }, 'WORKSPACE_FORBIDDEN');
  await socketCode({ token, workspaceId: String(new app.mongoose.Types.ObjectId()) }, 'WORKSPACE_FORBIDDEN');
  await socketCode({ token: app.tokenFor(staleDefault) }, 'WORKSPACE_REQUIRED');
  await socketCode({ token: app.tokenFor(noDefault) }, 'WORKSPACE_REQUIRED');
  await socketCode({ token: 'bad-token' }, 'AUTH_REQUIRED');
});

test('unauthorized explicit socket selection joins no authorized fallback rooms', async () => {
  const key = 'user:' + stringId(outsider);
  await socketCode({ token: app.tokenFor(outsider), workspaceId: stringId(primary) }, 'WORKSPACE_FORBIDDEN');
  assert.equal((await app.io.in(key).allSockets()).size, 0);
});

test('reconnect and different tabs retain independent workspace authorization', async () => {
  const first = await connectSocket(app.socket({ token, workspaceId: stringId(primary) }));
  const second = await connectSocket(app.socket({ token, workspaceId: stringId(secondary) }));
  try {
    assert.equal((await eventAck(first, 'conversation:join', { conversationId: stringId(channel) })).ok, true);
    assert.equal((await eventAck(second, 'conversation:join', { conversationId: stringId(channel) })).ok, false);
    first.disconnect();
    first.auth = { token, workspaceId: stringId(secondary) };
    await connectSocket(first);
    assert.equal((await eventAck(first, 'conversation:join', { conversationId: stringId(otherChannel) })).ok, true);
    assert.equal((await eventAck(first, 'conversation:join', { conversationId: stringId(channel) })).ok, false);
  } finally { first.disconnect(); second.disconnect(); }
});

test('inbound socket actions after workspace revocation deny writes and reads', async () => {
  const socket = await connectSocket(app.socket({ token, workspaceId: stringId(secondary) }));
  const message = await app.Message.create({
    channelId: otherChannel._id, authorId: participant._id, authorName: 'Participant',
    authorInitials: 'PA', avatarColor: '#123456', body: 'unread synthetic message',
  });
  try {
    assert.equal((await eventAck(socket, 'conversation:join', { conversationId: stringId(otherChannel) })).ok, true);
    await app.Workspace.updateOne({ _id: secondary._id }, { $pull: { members: { userId: actor._id } } });
    const total = await app.Message.countDocuments();
    for (const event of ['conversation:join', 'message:send', 'message:typing', 'message:read']) {
      const result = await eventAck(socket, event, {
        conversationId: stringId(otherChannel), body: 'denied', active: true, messageIds: [stringId(message)],
      });
      assert.equal(result.code, 'WORKSPACE_FORBIDDEN');
    }
    assert.equal(await app.Message.countDocuments(), total);
    assert.equal((await app.Message.findById(message._id)).readBy.length, 0);
  } finally {
    socket.disconnect();
    await app.Workspace.updateOne({ _id: secondary._id }, { $push: { members: { userId: actor._id, role: 'member' } } });
  }
});

test('private DM and group restrictions remain in effect for same-workspace members', async () => {
  const list = await workspaceRequest('/api/conversations');
  assert.deepEqual(list.body.conversations.map(stringId), [stringId(channel)]);
  const socket = await connectSocket(app.socket({ token }));
  try {
    for (const conversation of [privateDm, privateGroup]) {
      assert.equal((await workspaceRequest('/api/channels/' + stringId(conversation) + '/messages')).status, 404);
      assert.equal((await eventAck(socket, 'conversation:join', { conversationId: stringId(conversation) })).ok, false);
    }
    assert.equal((await workspaceRequest('/api/channels/' + stringId(otherChannel) + '/messages')).status, 404);
    assert.deepEqual((await workspaceRequest('/api/search/messages?q=private%20synthetic')).body, { messages: [] });
  } finally { socket.disconnect(); }
});

test('private signup, existing-user invite, pending signup/login, and code join retain success contracts', async () => {
  const create = (name) => app.request('/api/auth/signup', {
    method: 'POST', body: { name, email: name.toLowerCase() + '@example.invalid', password },
  });
  const newly = await create('NewPrivate');
  assert.equal(newly.status, 201);
  assert.equal(newly.body.user.id, newly.body.user.workspaceId);
  const listing = await app.request('/api/workspaces', { token: newly.body.token });
  assert.equal(listing.body.workspaces.length, 1);
  assert.equal(listing.body.workspaces[0].members[0].role, 'owner');

  const invite = (email) => workspaceRequest('/api/invites', stringId(primary), { method: 'POST', body: { email } });
  const existing = await invite(outsider.email);
  assert.equal(existing.status, 200);
  assert.equal(existing.body.status, 'added');
  assert.equal(stringId(existing.body.workspace), stringId(primary));
  assert.equal((await invite('invitedsignup@example.invalid')).body.status, 'pending');
  const invited = await create('InvitedSignup');
  assert.equal(invited.status, 201);
  assert.equal(invited.body.user.workspaceId, stringId(primary));

  const loginInvite = await account('LoginInvite');
  await app.Invite.create({ email: loginInvite.email, invitedBy: actor._id, workspaceId: secondary._id });
  const login = await app.request('/api/auth/login', {
    method: 'POST', body: { email: loginInvite.email, password },
  });
  assert.equal(login.status, 200);
  assert.equal((await app.request('/api/workspaces', { token: login.body.token })).body.workspaces.length, 1);
  const joined = await workspaceRequest('/api/workspaces/join', 'expired-local-selection', {
    method: 'POST', body: { code: secondary.inviteCode }, token: newly.body.token,
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.user.workspaceId, newly.body.user.workspaceId);
  assert.equal(joined.body.workspaces.length, 2);
});

test('account notifications and owner-scoped staging work with a stale selector', async () => {
  await app.Notification.create({ userId: actor._id, sourceType: 'account', title: 'Actor synthetic notice' });
  await app.Notification.create({ userId: participant._id, sourceType: 'account', title: 'Other synthetic notice' });
  const notices = await workspaceRequest('/api/notifications', '');
  assert.equal(notices.status, 200);
  assert.deepEqual(notices.body.notifications.map((notice) => notice.title), ['Actor synthetic notice']);
  assert.deepEqual((await workspaceRequest('/api/notifications/read-all', '', { method: 'PATCH' })).body, { ok: true });
  assert.equal((await app.Notification.findOne({ userId: participant._id })).read, false);

  const file = new FormData();
  file.append('file', new Blob(['synthetic'], { type: 'image/png' }), 'synthetic.png');
  const envNames = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
  const previous = envNames.map((name) => process.env[name]);
  try {
    // Set synthetic values only in this test process. The registered uploader is a local double.
    for (const name of envNames) process.env[name] = 'synthetic-test-only';
    const staged = await workspaceRequest('/api/uploads', '', { method: 'POST', body: file });
    assert.equal(staged.status, 201);
    const url = '/api/uploads/' + staged.body.upload._id;
    assert.equal((await workspaceRequest(url, '', { method: 'DELETE', token: app.tokenFor(participant) })).status, 404);
    assert.deepEqual((await workspaceRequest(url, '', { method: 'DELETE' })).body, { ok: true });
  } finally {
    for (const [index, name] of envNames.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
  }
});

test('authorized real-time message delivery and HTTP history work on synthetic sockets', async () => {
  const sender = await connectSocket(app.socket({ token }));
  const receiver = await connectSocket(app.socket({ token: app.tokenFor(participant) }));
  try {
    assert.equal((await eventAck(receiver, 'conversation:join', { conversationId: stringId(channel) })).ok, true);
    const delivered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Message not delivered')), 3000);
      receiver.once('message:new', (message) => { clearTimeout(timer); resolve(message); });
    });
    const sent = await eventAck(sender, 'message:send', {
      conversationId: stringId(channel), body: 'authorized synthetic message', clientMessageId: randomUUID(),
    });
    assert.equal(sent.ok, true);
    assert.equal((await delivered)._id, sent.message._id);
    const history = await workspaceRequest('/api/channels/' + stringId(channel) + '/messages');
    assert.equal(history.status, 200);
    assert(history.body.messages.some(({ _id }) => _id === sent.message._id));
  } finally { sender.disconnect(); receiver.disconnect(); }
});

test('DB lookup failures become operational errors rather than authentication failures', async (t) => {
  const workspaceError = new Error('synthetic workspace DB outage');
  const brokenWorkspace = t.mock.method(app.Workspace, 'findOne', () => { throw workspaceError; });
  assert.equal((await workspaceRequest('/api/channels')).status, 500);
  assert.equal(app.errors.at(-1), workspaceError);
  await socketCode({ token, workspaceId: stringId(primary) }, 'SERVER_ERROR');
  brokenWorkspace.mock.restore();
  t.mock.method(app.User, 'findById', () => { throw new Error('synthetic account DB outage'); });
  assert.equal((await workspaceRequest('/api/me')).status, 500);
});

test('client bootstrap prefers an authorized saved selection then falls back safely', () => {
  const workspaces = [{ _id: 'A' }, { _id: 'B' }];
  assert.equal(selectAvailableWorkspace(workspaces, 'B', 'A')._id, 'B');
  assert.equal(selectAvailableWorkspace(workspaces, 'removed', 'A')._id, 'A');
  assert.equal(selectAvailableWorkspace(workspaces, 'removed', 'removed')._id, 'A');
  assert.equal(selectAvailableWorkspace([], 'removed', 'removed'), undefined);
});

test('client views invalidate stale HTTP responses and socket callbacks across switches and relogin', async () => {
  const session = createWorkspaceSession();
  session.start('user');
  session.select('A');
  const first = session.current;
  const responses = [];
  const pending = Promise.resolve().then(() => { if (session.isCurrent(first)) responses.push('old'); });
  session.select('B');
  assert.equal(session.isSameAccount(first), true);
  session.select('A');
  assert.equal(session.isCurrent(first), false);
  await pending;
  assert.deepEqual(responses, []);
  session.start(null);
  session.start('user');
  assert.equal(session.isSameAccount(first), false);
  assert.equal(session.current.workspaceId, '');
});

test('client HTTP fallback stays pinned to its original workspace across a switch', async (t) => {
  const values = new Map([['relay_token', token], ['relay_user_id', stringId(actor)]]);
  const savedKey = 'relay_active_workspace_' + stringId(actor);
  values.set(savedKey, stringId(primary));
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const clock = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key) => values.get(key) } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => fetch(app.base + url, options));
  try {
    const sent = await sendWorkspaceMessage({
      payload: { conversationId: stringId(channel), body: 'pinned to the original workspace', clientMessageId: randomUUID() },
      workspaceId: stringId(primary), isSameAccount: () => true, request: clientRequest,
      sendOverSocket: async () => {
        values.set(savedKey, stringId(secondary));
        throw new Error('synthetic timeout after switching');
      },
    });
    assert.equal(sent.channelId, stringId(channel));
    const unscoped = await clientRequest('/api/workspaces', { workspaceId: null });
    assert(unscoped.workspaces.some((workspace) => stringId(workspace) === stringId(primary)));
    assert.equal((await app.Message.findById(sent._id)).body, 'pinned to the original workspace');
  } finally {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
    if (clock) Object.defineProperty(globalThis, 'window', clock);
    else delete globalThis.window;
  }
});

test('client fallback does not retry authoritative socket denial or send after an account change', async () => {
  const settings = {
    payload: { conversationId: 'synthetic', body: 'blocked' }, workspaceId: 'A',
    request: async () => assert.fail('must not issue HTTP fallback'),
  };
  await assert.rejects(sendWorkspaceMessage({
    ...settings, isSameAccount: () => true,
    sendOverSocket: async () => { throw Object.assign(new Error('denied'), { code: 'WORKSPACE_FORBIDDEN' }); },
  }), /denied/);
  await assert.rejects(sendWorkspaceMessage({ ...settings, isSameAccount: () => false }), /account changed/);
});
