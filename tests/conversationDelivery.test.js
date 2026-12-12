import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startRelayHarness, connectSocket } from './helpers/relayHarness.js';

const id = (document) => String(document._id);
const room = (conversation) => 'conversation:' + id(conversation);
const ack = (socket, event, payload) => socket.timeout(3000).emitWithAck(event, payload);
const channelMessages = (conversation) => '/api/channels/' + id(conversation) + '/messages';
const members = (group) => '/api/conversations/' + id(group) + '/members';
let app;
let owner, guest, peer, mirror, revoked, newcomer, offline;
let primary, secondary;
let channel, otherChannel;

function request(user, url, method = 'GET', body, workspace = primary) {
  return app.request(url, { method, body, token: app.tokenFor(user), workspaceId: id(workspace) });
}

function watch(socket, events) {
  const seen = [];
  for (const event of events) socket.on(event, (payload) => seen.push({ event, payload }));
  return seen;
}

async function waitFor(predicate) {
  for (let step = 0; step < 100; step++) {
    if (predicate()) return;
    await delay(15);
  }
  assert.fail('Expected socket delivery did not arrive');
}

async function open(t, user, workspace = primary) {
  const userSocket = await connectSocket(app.socket({ token: app.tokenFor(user), workspaceId: id(workspace) }));
  t.after(() => userSocket.disconnect());
  return userSocket;
}

function serverSocket(client) {
  const socket = app.io.sockets.sockets.get(client.id);
  assert.ok(socket);
  return socket;
}

async function join(socket, conversation, expected = true) {
  assert.equal((await ack(socket, 'conversation:join', { conversationId: id(conversation) })).ok, expected);
}

async function group(memberIds = [owner._id, peer._id]) {
  return app.Conversation.create({ workspaceId: primary._id, name: 'Test group', type: 'group', createdBy: owner._id, memberIds, adminIds: [owner._id] });
}

before(async () => {
  app = await startRelayHarness();
  [owner, guest, peer, mirror, revoked, newcomer, offline] = await app.User.insertMany(
    ['owner', 'guest', 'peer', 'mirror', 'revoked', 'newcomer', 'offline'].map((name) => ({
      name, email: name + '@example.invalid', initials: name.slice(0, 2).toUpperCase(), avatarColor: '#123456', passwordHash: 'synthetic fixture',
    })),
  );
  primary = await app.Workspace.create({
    name: 'Primary fixtures', createdBy: owner._id,
    members: [{ userId: owner._id, role: 'owner' }, ...[guest, peer, revoked, offline].map((user) => ({ userId: user._id }))],
  });
  secondary = await app.Workspace.create({
    name: 'Secondary fixtures', createdBy: mirror._id,
    members: [{ userId: mirror._id, role: 'owner' }, ...[guest, owner, newcomer].map((user) => ({ userId: user._id }))],
  });
  await app.User.updateOne({ _id: mirror._id }, { workspaceId: primary._id, workspaceIds: [primary._id, secondary._id] });
  channel = await app.Conversation.create({ name: 'Public fixture', type: 'channel', workspaceId: primary._id });
  otherChannel = await app.Conversation.create({ name: 'Secondary public fixture', type: 'channel', workspaceId: secondary._id });
});

after(async () => { if (app) await app.stop(); });

test('People and new DM/group participants use the workspace roster', async () => {
  const people = await request(owner, '/api/people');
  assert.equal(people.status, 200);
  assert.ok(people.body.people.some((person) => person.id === id(guest)));
  assert.ok(!people.body.people.some((person) => person.id === id(mirror)));

  const initialCount = await app.Conversation.countDocuments();
  for (const type of ['dm', 'group']) {
    const path = '/api/conversations';
    assert.equal((await request(owner, path, 'POST', { type, name: 'Denied group', memberIds: [id(mirror)] })).status, 400);
    assert.equal((await request(owner, path, 'POST', { type, name: 'Denied group', memberIds: ['invalid'] })).status, 400);
    assert.equal((await request(owner, path, 'POST', { type, name: 'Denied group', memberIds: [id(owner).toUpperCase()] })).status, 400);
  }
  assert.equal(await app.Conversation.countDocuments(), initialCount);
  for (const type of ['dm', 'group']) {
    const response = await request(owner, '/api/conversations', 'POST', { type, name: 'Allowed group', memberIds: [id(guest)] });
    assert.equal(response.status, 201);
    assert.deepEqual(response.body.conversation.memberIds, [id(owner), id(guest)]);
  }
});

test('group actions require group type, participation and admin rights; private history and search stay private', async () => {
  const privateGroup = await group();
  const privateDm = await app.Conversation.create({
    workspaceId: primary._id, type: 'dm', memberIds: [owner._id, peer._id], adminIds: [owner._id], createdBy: guest._id,
  });
  const target = '/' + id(owner);
  for (const [url, method, payload, status, user] of [
    [members(privateGroup), 'POST', { userId: id(mirror) }, 404, owner],
    [members(privateGroup), 'POST', { userId: id(guest) }, 403, peer],
    [members(privateGroup), 'POST', { userId: id(guest) }, 404, guest],
    [members(privateGroup) + target + '/role', 'PATCH', { role: 'member' }, 403, peer],
    [members(privateGroup) + target + '/role', 'PATCH', { role: 'member' }, 400, owner],
    [members(privateGroup) + target, 'DELETE', undefined, 400, owner],
    [members(privateGroup) + target, 'DELETE', undefined, 403, peer],
    [members(privateDm), 'POST', { userId: id(guest) }, 404, owner],
    [members(privateDm) + target, 'DELETE', undefined, 404, owner],
    [members(privateDm) + target + '/role', 'PATCH', { role: 'member' }, 404, owner],
  ]) assert.equal((await request(user, url, method, payload)).status, status, method + ' ' + url);
  const saved = await app.Conversation.findById(privateGroup._id).lean();
  assert.deepEqual(saved.memberIds.map(String), [id(owner), id(peer)]);
  assert.deepEqual(saved.adminIds.map(String), [id(owner)]);
  const staleGroup = await group([owner._id, mirror._id]);
  assert.equal((await request(owner, members(staleGroup) + '/' + id(mirror) + '/role', 'PATCH', { role: 'admin' })).status, 404);

  const secret = 'synthetic never-visible secret';
  for (const conversation of [privateGroup, privateDm]) {
    assert.equal((await request(owner, channelMessages(conversation), 'POST', { body: secret })).status, 201);
    assert.equal((await request(guest, channelMessages(conversation))).status, 404);
    assert.equal((await request(mirror, channelMessages(conversation))).status, 403);
  }
  assert.deepEqual((await request(guest, '/api/search/messages?q=never-visible')).body.messages, []);
  assert.equal((await request(owner, '/api/search/messages?q=never-visible')).body.messages.length, 2);
});

test('concurrent demotions cannot remove the last group administrator', async () => {
  const privateGroup = await group();
  const role = (actor, target, value) => request(actor, members(privateGroup) + '/' + id(target) + '/role', 'PATCH', { role: value });
  assert.equal((await role(owner, peer, 'admin')).status, 200);
  const results = await Promise.all([role(owner, owner, 'member'), role(peer, peer, 'member')]);
  assert.equal(results.filter(({ status }) => status === 200).length, 1);
  assert.ok(results.some(({ status }) => status === 400 || status === 409));
  assert.equal((await app.Conversation.findById(privateGroup._id)).adminIds.length, 1);
});

test('a new direct conversation and first message reach only active-workspace participants', async (t) => {
  const author = await open(t, peer);
  const receiver = await open(t, guest);
  const switched = await open(t, guest, secondary);
  const outsider = await open(t, owner);
  const kinds = ['conversation:new', 'message:new'];
  const [received, other, denied] = [receiver, switched, outsider].map((socket) => watch(socket, kinds));
  serverSocket(outsider).join('user:' + id(guest));
  const fresh = await request(peer, '/api/conversations', 'POST', { type: 'dm', memberIds: [id(guest)] });
  assert.equal(fresh.status, 201);
  const sent = await ack(author, 'message:send', { conversationId: fresh.body.conversation._id, body: 'Immediate first message' });
  assert.equal(sent.ok, true);
  await waitFor(() => received.length === 2);
  assert.deepEqual(received.map(({ event }) => event), kinds);
  assert.equal(received[0].payload._id, fresh.body.conversation._id);
  assert.equal(received[1].payload._id, sent.message._id);
  await delay(75);
  assert.deepEqual(other, []);
  assert.deepEqual(denied, []);
});

test('connected group addition, first messages, room deduplication and removal across sessions', async (t) => {
  const privateGroup = await group();
  const author = await open(t, owner);
  const receiverA = await open(t, guest);
  const receiverB = await open(t, guest);
  const switched = await open(t, guest, secondary);
  const control = await open(t, peer);
  const outsider = await open(t, mirror, secondary);
  await join(author, privateGroup);
  await join(control, privateGroup);
  await join(switched, otherChannel);
  await join(receiverA, privateGroup, false);
  const events = ['conversation:available', 'conversation:updated', 'conversation:removed', 'message:new', 'message:updated', 'user:typing', 'receipt:read'];
  const [a, b, other, authorized, wrong] = [receiverA, receiverB, switched, control, outsider].map((socket) => watch(socket, events));
  // Force an obsolete subscription as well as an unrelated socket into a candidate personal room.
  serverSocket(outsider).join([room(privateGroup), 'user:' + id(guest)]);
  serverSocket(switched).join(room(privateGroup));

  const added = await request(owner, members(privateGroup), 'POST', { userId: id(guest).toUpperCase() });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.conversation.memberIds, [id(owner), id(peer), id(guest)]);
  await waitFor(() => a.length === 2 && b.length === 2 && authorized.length === 1);
  assert.deepEqual(a.map(({ event }) => event), ['conversation:available', 'conversation:updated']);
  assert.ok(serverSocket(receiverA).rooms.has(room(privateGroup)));
  assert.ok(serverSocket(receiverB).rooms.has(room(privateGroup)));
  assert.equal(other.length, 0);
  assert.equal(wrong.length, 0);

  // Exercise HTTP first-message delivery over personal rooms, even before the receiver subscribes.
  serverSocket(receiverB).leave(room(privateGroup));
  const first = await request(owner, channelMessages(privateGroup), 'POST', { body: 'First message' });
  assert.equal(first.status, 201);
  await waitFor(() => a.length === 3 && b.length === 3 && authorized.length === 2);
  assert.equal(a[2].payload._id, first.body.message._id);
  assert.equal(b[2].payload._id, first.body.message._id);
  await join(receiverB, privateGroup);
  const second = await ack(author, 'message:send', { conversationId: id(privateGroup), body: 'Socket message' });
  assert.equal(second.ok, true);
  await waitFor(() => a.length === 4 && b.length === 4 && authorized.length === 3);
  assert.equal(b[3].payload._id, second.message._id);
  assert.equal(other.length, 0);
  assert.equal(wrong.length, 0);

  assert.equal((await request(owner, members(privateGroup) + '/' + id(guest), 'DELETE')).status, 200);
  await waitFor(() => a.length === 5 && b.length === 5 && other.length === 1 && authorized.length === 4);
  for (const payloads of [a, b, other]) assert.deepEqual(payloads.at(-1), {
    event: 'conversation:removed', payload: { conversationId: id(privateGroup) },
  });
  for (const socket of [receiverA, receiverB, switched]) assert.ok(!serverSocket(socket).rooms.has(room(privateGroup)));
  assert.ok(serverSocket(switched).rooms.has(room(otherChannel)));
  serverSocket(receiverA).join(room(privateGroup));
  await join(receiverB, privateGroup, false);
  assert.equal((await ack(receiverA, 'message:send', { conversationId: id(privateGroup), body: 'Denied' })).ok, false);
  assert.equal((await ack(receiverA, 'message:typing', { conversationId: id(privateGroup), active: true })).ok, false);
  assert.equal((await ack(receiverA, 'message:read', { conversationId: id(privateGroup), messageIds: [first.body.message._id] })).ok, false);

  author.emit('message:typing', { conversationId: id(privateGroup), active: true });
  await waitFor(() => authorized.some(({ event }) => event === 'user:typing'));
  control.emit('message:read', { conversationId: id(privateGroup), messageIds: [first.body.message._id] });
  await waitFor(() => authorized.some(({ event }) => event === 'receipt:read'));
  const messageUrl = '/api/messages/' + first.body.message._id;
  const edited = await request(owner, messageUrl, 'PATCH', { body: 'Edited privately' });
  assert.equal(edited.body.message.body, 'Edited privately');
  assert.equal((await request(peer, messageUrl + '/reactions', 'POST', { emoji: 'OK' })).body.message.reactions.length, 1);
  assert.ok((await request(peer, messageUrl + '/pin', 'PATCH')).body.message.pinnedAt);
  assert.ok((await request(owner, messageUrl, 'DELETE')).body.message.deletedAt);

  assert.equal((await request(owner, members(privateGroup) + '/' + id(peer) + '/role', 'PATCH', { role: 'admin' })).status, 200);
  assert.equal((await ack(author, 'message:send', { conversationId: id(privateGroup), body: 'After removal' })).ok, true);
  await waitFor(() => authorized.filter(({ event }) => event === 'message:updated').length === 4 &&
    authorized.filter(({ event }) => event === 'conversation:updated').length === 3 &&
    authorized.filter(({ event }) => event === 'message:new').length === 3);
  await delay(80);
  assert.deepEqual([a.length, b.length, other.length, wrong.length], [5, 5, 1, 0]);
  assert.equal(await app.Message.countDocuments({ channelId: privateGroup._id }), 3);

  receiverA.disconnect();
  await connectSocket(receiverA);
  await join(receiverA, privateGroup, false);
  await join(receiverA, channel);
  assert.equal((await request(guest, channelMessages(privateGroup))).status, 404);
  assert.equal((await request(guest, channelMessages(otherChannel), 'GET', undefined, secondary)).status, 200);
});

test('stale workspace and private roster subscriptions receive no payload; invites and profile presence still deliver', async (t) => {
  const stale = await open(t, revoked);
  const active = await open(t, owner);
  const inAnotherWorkspace = await open(t, newcomer, secondary);
  const privateGroup = await group([owner._id, revoked._id]);
  await join(stale, channel);
  await join(stale, privateGroup);
  await join(active, channel);
  await join(active, privateGroup);
  await app.Workspace.updateOne({ _id: primary._id }, { $pull: { members: { userId: revoked._id } } });

  const kinds = ['message:new', 'presence:update', 'workspace:updated', 'conversation:new'];
  const denied = watch(stale, kinds);
  const allowed = watch(active, kinds);
  const account = watch(inAnotherWorkspace, kinds);
  assert.equal((await request(owner, channelMessages(channel), 'POST', { body: 'Public after revocation' })).status, 201);
  assert.equal((await request(owner, channelMessages(privateGroup), 'POST', { body: 'Private after revocation' })).status, 201);
  assert.equal((await request(revoked, channelMessages(privateGroup))).status, 403);
  assert.equal((await request(owner, '/api/invites', 'POST', { email: newcomer.email })).status, 200);
  await waitFor(() => allowed.filter(({ event }) => event === 'message:new').length === 2 &&
    allowed.some(({ event }) => event === 'workspace:updated') &&
    allowed.some(({ event, payload }) => event === 'presence:update' && payload.id === id(newcomer)) && account.length === 1);
  assert.equal(account[0].event, 'workspace:updated');
  assert.equal(account[0].payload.workspace._id, id(primary));
  assert.equal((await ack(stale, 'message:send', { conversationId: id(channel), body: 'Denied' })).code, 'WORKSPACE_FORBIDDEN');
  await delay(80);
  assert.deepEqual(denied, []);
  assert.equal(await app.Notification.countDocuments({ userId: revoked._id }), 0);
});

test('private and public notifications share visibility checks, including offline and cross-workspace delivery', async (t) => {
  const elsewhere = await open(t, guest, secondary);
  const guestTab = await open(t, guest);
  const unrelated = await open(t, mirror, secondary);
  await app.User.updateOne({ _id: offline._id }, { presence: 'offline' });
  const privateGroup = await group([owner._id, guest._id, mirror._id, offline._id]);
  const [a, b, denied] = [elsewhere, guestTab, unrelated].map((socket) => watch(socket, ['notification:new']));
  serverSocket(unrelated).join('user:' + id(guest));
  const beforeCounts = await app.Notification.countDocuments({ userId: { $in: [peer._id, mirror._id] } });
  const body = [guest, peer, offline, mirror].map((user) => '@' + user.email).join(' ');
  assert.equal((await request(owner, channelMessages(privateGroup), 'POST', { body })).status, 201);
  await waitFor(() => a.length === 1 && b.length === 1);
  assert.equal(a[0].payload._id, b[0].payload._id);
  assert.equal(a[0].payload.body, body);
  assert.equal(await app.Notification.countDocuments({ userId: { $in: [peer._id, mirror._id] } }), beforeCounts);
  assert.equal(await app.Notification.countDocuments({ userId: offline._id, body }), 1);
  await delay(80);
  assert.deepEqual(denied, []);

  const publicBody = 'Public @' + offline.email + ' @' + mirror.email;
  assert.equal((await request(owner, channelMessages(channel), 'POST', { body: publicBody })).status, 201);
  assert.equal(await app.Notification.countDocuments({ userId: offline._id, body: publicBody }), 1);
  assert.equal(await app.Notification.countDocuments({ userId: mirror._id, body: publicBody }), 0);
  const guestInbox = await request(guest, '/api/notifications', 'GET', undefined, secondary);
  assert.ok(guestInbox.body.notifications.some((notification) => notification._id === a[0].payload._id));
  assert.ok((await request(mirror, '/api/notifications')).body.notifications.every((notice) => notice._id !== a[0].payload._id));
  assert.equal((await request(mirror, '/api/notifications/read-all', 'PATCH')).status, 200);
  assert.equal((await app.Notification.findById(a[0].payload._id)).read, false);
});

test('attachment upload ownership, association, authorized metadata and deletion use isolated storage', async () => {
  const config = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
  const previous = config.map((key) => process.env[key]);
  try {
    for (const key of config) process.env[key] = 'isolated-test';
    const form = new FormData();
    form.append('file', new Blob(['synthetic content'], { type: 'image/png' }), 'test.png');
    const created = await request(owner, '/api/uploads', 'POST', form);
    assert.equal(created.status, 201);
    const upload = created.body.upload;
    assert.equal(upload.url, 'https://example.invalid/synthetic-file');
    assert.equal((await request(guest, '/api/uploads/' + upload._id, 'DELETE')).status, 404);

    const privateGroup = await group([owner._id, guest._id]);
    const wrong = await request(guest, channelMessages(privateGroup), 'POST', { attachments: [upload._id] });
    assert.equal(wrong.status, 400);
    assert.equal(await app.Message.countDocuments({ channelId: privateGroup._id }), 0);
    const posted = await request(owner, channelMessages(privateGroup), 'POST', { attachments: [upload._id] });
    assert.equal(posted.status, 201);
    const read = await request(guest, channelMessages(privateGroup));
    assert.equal(read.body.messages[0].attachments[0].url, upload.url);
    assert.equal((await request(peer, channelMessages(privateGroup))).status, 404);
    assert.equal((await request(guest, channelMessages(privateGroup), 'POST', { attachments: [upload._id] })).status, 400);
    assert.equal((await request(owner, '/api/uploads/' + upload._id, 'DELETE')).status, 404);
    const deleted = await request(owner, '/api/messages/' + posted.body.message._id, 'DELETE');
    assert.equal(deleted.status, 200);
    assert.ok(deleted.body.message.deletedAt);
    assert.deepEqual((await request(guest, channelMessages(privateGroup))).body.messages, []);
  } finally {
    config.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});

test('protected delivery fails closed on a lookup error without losing a saved message', async (t) => {
  const receiver = await open(t, guest);
  await join(receiver, channel);
  const seen = watch(receiver, ['message:new']);
  await delay(60);
  const fault = t.mock.method(app.Workspace, 'findById', () => {
    throw new Error('Synthetic lookup failure');
  });
  const result = await request(owner, channelMessages(channel), 'POST', { body: 'Commit survives failed fan-out' });
  assert.equal(result.status, 201);
  assert.equal(fault.mock.callCount(), 1);
  assert.ok(await app.Message.exists({ _id: result.body.message._id }));
  await delay(75);
  assert.deepEqual(seen, []);
  fault.mock.restore();
  assert.equal((await request(owner, channelMessages(channel), 'POST', { body: 'Healthy fan-out' })).status, 201);
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].payload.body, 'Healthy fan-out');
});

test('fan-out uses constant authorization query counts for 12 candidate sockets', async (t) => {
  const eligible = await Promise.all(Array.from({ length: 8 }, () => open(t, guest)));
  const stale = await Promise.all(Array.from({ length: 4 }, () => open(t, mirror, secondary)));
  await Promise.all(eligible.map((socket) => join(socket, channel)));
  stale.forEach((socket) => serverSocket(socket).join(room(channel)));
  const a = eligible.map((socket) => watch(socket, ['message:new']));
  const b = stale.map((socket) => watch(socket, ['message:new']));
  await delay(100);
  const workspaceReads = t.mock.method(app.Workspace, 'findById');
  const conversationReads = t.mock.method(app.Conversation, 'findOne');
  const started = performance.now();
  const response = await request(owner, channelMessages(channel), 'POST', { body: 'Synthetic fan-out' });
  assert.equal(response.status, 201);
  await waitFor(() => a.every((events) => events.length >= 1));
  t.diagnostic('12 candidate sockets, 8 delivered, ' + (performance.now() - started).toFixed(1) + ' ms through HTTP and socket receipt');
  assert.equal(workspaceReads.mock.callCount(), 1, 'one outbound roster read');
  assert.equal(conversationReads.mock.callCount(), 2, 'one inbound authorization read and one outbound conversation read');
  await delay(75);
  assert.ok(a.every((events) => events.length === 1));
  assert.ok(b.every((events) => events.length === 0));
  for (const socket of [...eligible, ...stale]) socket.disconnect();
  for (const user of [guest, mirror]) {
    for (let step = 0; step < 50 && !await app.User.exists({ _id: user._id, presence: 'offline' }); step++) await delay(15);
    assert.ok(await app.User.exists({ _id: user._id, presence: 'offline' }));
  }
  await delay(30);
});
