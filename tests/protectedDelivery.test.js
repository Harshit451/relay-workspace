import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startRelayHarness, connectSocket } from './helpers/relayHarness.js';

let app;
let next = 0;
const id = (record) => String(record._id);
const config = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
const previous = config.map((key) => process.env[key]);
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOYB1aoAAAAASUVORK5CYII=', 'base64');

before(async () => {
  config.forEach((key) => { process.env[key] = 'synthetic-protected-test'; });
  app = await startRelayHarness({ protectedAssets: true });
});
after(async () => {
  try { if (app) await app.stop(); }
  finally {
    config.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
});

async function fixture() {
  const sequence = ++next;
  const [owner, peer, guest, outsider] = await app.User.create(['Owner', 'Peer', 'Guest', 'Outsider'].map((name) => ({
    name, email: name.toLowerCase() + sequence + '@example.invalid', passwordHash: 'synthetic-fixture',
    initials: 'TS', avatarColor: '#123456',
  })));
  const primary = await app.Workspace.create({
    name: 'Primary fixture', createdBy: owner._id,
    members: [{ userId: owner._id, role: 'owner' }, { userId: peer._id }, { userId: guest._id }],
  });
  const other = await app.Workspace.create({
    name: 'Other fixture', createdBy: outsider._id,
    members: [{ userId: outsider._id, role: 'owner' }, { userId: peer._id }],
  });
  await app.User.updateOne({ _id: outsider._id }, { workspaceIds: [primary._id, other._id], workspaceId: primary._id });
  const [channel, dm, group] = await app.Conversation.create([
    { type: 'channel', name: 'public fixture' },
    { type: 'dm', memberIds: [owner._id, peer._id] },
    { type: 'group', name: 'protected group', memberIds: [owner._id, peer._id], adminIds: [owner._id] },
  ].map((value) => ({ ...value, workspaceId: primary._id, createdBy: owner._id })));
  return { owner, peer, guest, outsider, primary, other, channel, dm, group };
}

function request(user, workspace, url, method = 'GET', body) {
  return app.request(url, { token: app.tokenFor(user), workspaceId: workspace && id(workspace), method, body });
}
function getBytes(user, workspace, route) {
  return fetch(app.base + route, { headers: {
    ...(user ? { Authorization: 'Bearer ' + app.tokenFor(user) } : {}),
    ...(workspace ? { 'X-Workspace-Id': id(workspace) } : {}),
  } });
}
const article = (conversation) => '/api/channels/' + id(conversation) + '/messages';
const content = (message, file = message.attachments[0]) => '/api/messages/' + id(message) + '/attachments/' + id(file);
const pending = (upload) => '/api/uploads/' + id(upload) + '/content';
const inbox = (user) => request(user, null, '/api/notifications');
const markRead = (user) => request(user, null, '/api/notifications/read-all', 'PATCH');

function uploadRequest(user, image = true) {
  const form = new FormData();
  form.append('file', new Blob([image ? pixel : 'synthetic file bytes'], { type: image ? 'image/png' : 'text/plain' }), image ? 'fixture.png' : 'fixture.txt');
  return request(user, null, '/api/uploads', 'POST', form);
}
async function upload(user, image = true) {
  const response = await uploadRequest(user, image);
  assert.equal(response.status, 201);
  return response.body.upload;
}
async function send(f, conversation, attachments, body = '') {
  const response = await request(f.owner, f.primary, article(conversation), 'POST', { body, attachments });
  assert.equal(response.status, 201);
  return response.body.message;
}
function once(socket, event) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Missing ' + event)), 3000);
    socket.once(event, (value) => { clearTimeout(timeout); resolve(value); });
  });
}

test('protected pending image grants access only to its owner and supplies no Cloudinary URL', async () => {
  const { owner, peer } = await fixture();
  const file = await upload(owner);
  assert.equal(file.deliveryType, 'authenticated');
  assert.equal(file.url, undefined);
  assert.equal((await app.Upload.findById(file._id)).url, undefined);
  const reservation = app.storage.uploads.at(-1);
  assert.equal(reservation.resource_type, 'auto');
  assert.equal(reservation.type, 'authenticated');
  assert.equal(reservation.overwrite, false);
  assert.match(reservation.public_id, /^relay-reserved\/relay-cleanup-/);
  assert.equal(reservation.public_id, file.publicId);
  const count = app.storage.downloads.length;
  assert.equal((await getBytes(null, null, pending(file))).status, 401);
  assert.equal((await getBytes(peer, null, pending(file))).status, 404);
  assert.equal(app.storage.downloads.length, count);
  const result = await getBytes(owner, null, pending(file));
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type'), /^image\/png/);
  assert.match(result.headers.get('content-disposition'), /^inline; .*fixture.png/);
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), pixel);
  const { url, options } = app.storage.downloads.at(-1);
  assert.equal(url.origin, 'https://api.cloudinary.com');
  assert.equal(url.pathname, '/v1_1/relay-test/image/download');
  assert.equal(url.searchParams.get('type'), 'authenticated');
  assert.ok(url.searchParams.has('signature'));
  const expires = Number(url.searchParams.get('expires_at'));
  assert.ok(expires > Date.now() / 1000 && expires <= Date.now() / 1000 + 60);
  assert.equal(options.redirect, 'error');
});

test('atomic claim rejects peer associations and simultaneous reuse across conversations', async () => {
  const f = await fixture();
  const file = await upload(f.owner);
  assert.equal((await request(f.peer, f.primary, article(f.dm), 'POST', { attachments: [file._id] })).status, 400);
  const results = await Promise.all([f.channel, f.dm].map((conversation) =>
    request(f.owner, f.primary, article(conversation), 'POST', { attachments: [file._id] })));
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 400]);
  assert.equal(await app.Message.countDocuments({ 'attachments.uploadId': file._id }), 1);
  assert.equal((await getBytes(f.owner, null, pending(file))).status, 404);
});

test('channel, DM and group attachment retrieval enforce workspace, participation and message linkage', async () => {
  const f = await fixture();
  const records = [];
  for (const conversation of [f.channel, f.dm, f.group]) {
    const file = await upload(f.owner, false);
    const message = await send(f, conversation, [file._id]);
    records.push(message);
    assert.equal(message.attachments[0].url, undefined);
    const response = await getBytes(f.peer, f.primary, content(message) + '?download=1');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'synthetic file bytes');
    assert.match(response.headers.get('content-type'), /^text\/plain/);
    assert.match(response.headers.get('content-disposition'), /^attachment; .*fixture.txt/);
    assert.equal(app.storage.downloads.at(-1).url.pathname, '/v1_1/relay-test/raw/download');
    assert.equal(app.storage.downloads.at(-1).url.searchParams.has('format'), false);
    assert.equal((await getBytes(f.peer, f.other, content(message))).status, 404);
    assert.equal((await getBytes(f.outsider, f.primary, content(message))).status, 403);
    assert.equal((await getBytes(f.guest, f.primary, content(message))).status, conversation.type === 'channel' ? 200 : 404);
  }
  const absent = new app.mongoose.Types.ObjectId();
  assert.equal((await getBytes(f.peer, f.primary, content(records[0], records[2].attachments[0]))).status, 404);
  assert.equal((await getBytes(f.peer, f.primary, '/api/messages/' + id(records[0]) + '/attachments/' + absent)).status, 404);
  assert.equal((await getBytes(f.peer, f.primary, '/api/messages/invalid/attachments/invalid')).status, 404);

  await app.Conversation.updateOne({ _id: f.group._id }, { $pull: { memberIds: f.peer._id } });
  assert.equal((await getBytes(f.peer, f.primary, content(records[2]))).status, 404);
  assert.equal((await getBytes(f.peer, f.primary, content(records[1]))).status, 200);
  await app.Workspace.updateOne({ _id: f.primary._id }, { $pull: { members: { userId: f.peer._id } } });
  assert.equal((await getBytes(f.peer, f.primary, content(records[1]))).status, 403);
});

test('protected delivery rejects upstream errors, redirects, oversize assets, and non-Cloudinary destinations', async () => {
  const f = await fixture();
  const file = await upload(f.owner);
  const match = pending(file);
  try {
    for (const failure of ['provider', 'redirect', 'oversize', 'url']) {
      const before = app.storage.downloads.length;
      app.storage.failure = failure;
      const response = await getBytes(f.owner, null, match + '?url=http://127.0.0.1:9/');
      assert.equal(response.status, 502);
      assert.equal(await response.json().then(({ message }) => message), 'Attachment could not be retrieved.');
      assert.equal(app.storage.downloads.length - before, failure === 'url' ? 0 : 1);
    }
    const before = await app.Upload.countDocuments();
    app.storage.failure = 'public';
    assert.equal((await uploadRequest(f.owner)).status, 502);
    assert.equal(await app.Upload.countDocuments(), before);
  } finally { app.storage.failure = null; }
  const success = await getBytes(f.owner, null, match + '?url=http://127.0.0.1:9/');
  assert.equal(success.status, 200);
  assert.equal(app.storage.downloads.at(-1).url.hostname, 'api.cloudinary.com');
});

test('deleted protected attachments become unavailable and legacy metadata stays intact', async () => {
  const f = await fixture();
  const legacy = await app.Upload.create({
    ownerId: f.owner._id, url: 'https://example.invalid/legacy.txt', publicId: 'synthetic-legacy',
    resourceType: 'raw', name: 'legacy.txt', mimeType: 'text/plain', size: 12,
  });
  const file = await upload(f.owner);
  const message = await send(f, f.dm, [file._id]);
  const historical = await send(f, f.dm, [id(legacy)]);
  assert.equal(historical.attachments[0].url, legacy.url);
  assert.equal((await getBytes(f.peer, f.primary, content(historical))).status, 404);
  assert.equal((await request(f.owner, f.primary, '/api/messages/' + id(message), 'DELETE')).status, 200);
  assert.equal((await getBytes(f.peer, f.primary, content(message))).status, 404);
  await app.attachmentCleanup.tick();
  assert.deepEqual(app.storage.deletions.at(-1).options, { type: 'authenticated', resource_type: 'image' });
  const remaining = (await request(f.peer, f.primary, article(f.dm))).body.messages;
  assert.equal(remaining[0].attachments[0].url, legacy.url);
  assert.ok(await app.Upload.exists({ _id: legacy._id }));

  const unused = await upload(f.owner, false);
  assert.equal((await request(f.peer, null, '/api/uploads/' + id(unused), 'DELETE')).status, 404);
  assert.equal((await request(f.owner, null, '/api/uploads/' + id(unused), 'DELETE')).status, 200);
  assert.equal((await getBytes(f.owner, null, pending(unused))).status, 404);
  await app.attachmentCleanup.tick();
  assert.deepEqual(app.storage.deletions.at(-1).options, { type: 'authenticated', resource_type: 'raw' });
});

test('notification records and socket events contain trusted source IDs without disclosing to ineligible recipients', async (t) => {
  const f = await fixture();
  const file = await upload(f.owner);
  const [authorized, denied, wrongWorkspace] = await Promise.all([
    connectSocket(app.socket({ token: app.tokenFor(f.peer), workspaceId: id(f.primary) })),
    connectSocket(app.socket({ token: app.tokenFor(f.guest), workspaceId: id(f.primary) })),
    connectSocket(app.socket({ token: app.tokenFor(f.peer), workspaceId: id(f.other) })),
  ]);
  t.after(() => [authorized, denied, wrongWorkspace].forEach((socket) => socket.disconnect()));
  const wrong = [];
  denied.on('notification:new', (notice) => wrong.push(notice));
  wrongWorkspace.on('message:new', (record) => wrong.push(record));
  app.io.sockets.sockets.get(denied.id).join('user:' + id(f.peer));
  const event = once(authorized, 'notification:new');
  const cross = once(wrongWorkspace, 'notification:new');
  const live = once(authorized, 'message:new');
  const text = 'Private mention @' + f.peer.email + ' @' + f.guest.email + ' @' + f.outsider.email;
  const posted = await send(f, f.group, [id(file)], text);
  const [notice, otherNotice, realMessage] = await Promise.all([event, cross, live]);
  assert.equal(realMessage.attachments[0].url, undefined);
  assert.equal(realMessage.attachments[0].deliveryType, 'authenticated');
  assert.equal(id(notice), id(otherNotice));
  assert.equal(notice.messageId, id(posted));
  assert.equal(notice.workspaceId, id(f.primary));
  assert.equal(notice.conversationId, id(f.group));
  assert.equal(notice.sourceType, 'mention');
  assert.equal(notice.body, text);
  assert.deepEqual(wrong, []);
  assert.deepEqual((await inbox(f.guest)).body.notifications, []);
  assert.deepEqual((await inbox(f.outsider)).body.notifications, []);
  assert.deepEqual((await inbox(f.peer)).body.notifications.map(id), [id(notice)]);
});

test('inbox and mark-all check fresh group and workspace access while retaining account and historical notices', async () => {
  const f = await fixture();
  const channelMessage = await send(f, f.channel, [], 'Public @' + f.peer.email);
  const privateMessage = await send(f, f.group, [], 'Private @' + f.peer.email);
  const ids = [channelMessage, privateMessage].map(id);
  const [historical, account, forged] = await app.Notification.create([
    { userId: f.peer._id, title: 'Historical notice', body: 'Original historical excerpt' },
    { userId: f.peer._id, sourceType: 'account', title: 'Account notice' },
    { userId: f.peer._id, sourceType: 'message', workspaceId: f.other._id, conversationId: f.group._id, messageId: privateMessage._id, body: 'Mismatched source' },
  ]);
  const before = (await inbox(f.peer)).body.notifications;
  assert.deepEqual(before.filter(({ messageId }) => messageId).map(({ messageId }) => messageId), ids.slice().reverse());
  const redacted = before.find((notice) => id(notice) === id(historical));
  assert.equal(redacted.title, 'Historical notification');
  assert.equal(redacted.body, 'Historical notification details are unavailable.');
  assert.equal(redacted.createdAt, historical.createdAt.toISOString());
  assert.equal(redacted.updatedAt, historical.updatedAt.toISOString());
  assert.equal(redacted.read, historical.read);
  assert.equal((await app.Notification.findById(historical._id)).title, 'Historical notice');
  assert.equal((await app.Notification.findById(historical._id)).body, 'Original historical excerpt');
  assert.ok(!before.some((notice) => id(notice) === id(forged)));

  await app.Conversation.updateOne({ _id: f.group._id }, { $pull: { memberIds: f.peer._id } });
  const afterGroup = (await inbox(f.peer)).body.notifications;
  assert.ok(afterGroup.some(({ messageId }) => messageId === ids[0]));
  assert.ok(!afterGroup.some(({ messageId }) => messageId === ids[1]));
  assert.equal((await markRead(f.peer)).status, 200);
  assert.equal((await app.Notification.findOne({ messageId: ids[1], userId: f.peer._id })).read, false);
  assert.equal((await app.Notification.findById(account._id)).read, true);
  assert.equal((await app.Notification.findById(historical._id)).read, true);
  assert.equal((await app.Notification.findById(forged._id)).read, false);

  await app.Workspace.updateOne({ _id: f.primary._id }, { $pull: { members: { userId: f.peer._id } } });
  const remaining = (await inbox(f.peer)).body.notifications;
  assert.deepEqual(remaining.map(id).sort(), [id(historical), id(account)].sort());
  assert.deepEqual((await inbox(f.guest)).body.notifications, []);
});

test('authorization DB failure never returns protected bytes or inbox excerpts', async (t) => {
  const f = await fixture();
  const file = await upload(f.owner);
  const message = await send(f, f.group, [file._id], 'Private @' + f.peer.email);
  const fault = t.mock.method(app.Conversation, 'findOne', () => { throw new Error('synthetic attachment lookup failure'); });
  const before = app.storage.downloads.length;
  assert.equal((await getBytes(f.peer, f.primary, content(message))).status, 500);
  assert.equal(app.storage.downloads.length, before);
  fault.mock.restore();
  t.mock.method(app.Notification, 'aggregate', () => { throw new Error('synthetic inbox failure'); });
  const inboxResponse = await inbox(f.peer);
  assert.equal(inboxResponse.status, 500);
  assert.equal(inboxResponse.body.notifications, undefined);
  assert.equal((await markRead(f.peer)).status, 500);
  assert.equal((await app.Notification.findOne({ messageId: message._id, userId: f.peer._id })).read, false);
});
