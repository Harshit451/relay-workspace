import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import bcrypt from 'bcryptjs';
import { startRelayHarness, connectSocket } from './helpers/relayHarness.js';
import { initializeStartup } from '../server/src/utils/startup.js';

const id = (record) => String(record._id);
const lifecycle = '/api/workspaces/current';
const password = 'synthetic-membership-password';
const route = (room) => '/api/channels/' + id(room) + '/messages';
const storageKeys = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
const previousStorage = storageKeys.map((key) => process.env[key]);
let app, hash, count = 0;

before(async () => {
  for (const key of storageKeys) process.env[key] = 'synthetic-lifecycle';
  app = await startRelayHarness({ protectedAssets: true });
  hash = await bcrypt.hash(password, 4);
});
after(async () => {
  try { if (app) await app.stop(); }
  finally {
    storageKeys.forEach((key, index) => {
      if (previousStorage[index] === undefined) delete process.env[key];
      else process.env[key] = previousStorage[index];
    });
  }
});

async function fixture({ remaining = true } = {}) {
  const index = ++count;
  const [owner, member, peer, outsider] = await app.User.create(['Owner', 'Member', 'Peer', 'Outsider'].map((name) => ({
    name, email: name.toLowerCase() + index + '@example.invalid', passwordHash: hash, initials: name.slice(0, 2), avatarColor: '#123456',
  })));
  const workspace = await app.Workspace.create({ name: 'Lifecycle test', createdBy: outsider._id, members: [
    { userId: owner._id, role: 'owner' }, { userId: member._id }, { userId: peer._id },
  ] });
  const other = await app.Workspace.create({ name: 'Other test', createdBy: outsider._id, members: [
    { userId: outsider._id, role: 'owner' }, ...(remaining ? [{ userId: member._id }] : []),
  ] });
  await app.User.updateOne({ _id: member._id }, {
    workspaceId: workspace._id, workspaceName: workspace.name, workspaceIds: [workspace._id, ...(remaining ? [other._id] : [])],
  });
  const [channel, group, dm, unrelated] = await app.Conversation.create([
    { workspaceId: workspace._id, type: 'channel', name: 'central' },
    { workspaceId: workspace._id, type: 'group', name: 'private group', memberIds: [owner._id, member._id, peer._id], adminIds: [owner._id, member._id] },
    { workspaceId: workspace._id, type: 'dm', memberIds: [member._id, peer._id] },
    { workspaceId: other._id, type: 'channel', name: 'other' },
  ]);
  return { owner, member, peer, outsider, workspace, other, channel, group, dm, unrelated };
}
function request(user, workspace, url, method = 'GET', body) {
  return app.request(url, { token: user && app.tokenFor(user), workspaceId: workspace && id(workspace), method, body });
}
const remove = (f, target = f.member, actor = f.owner) => request(actor, f.workspace, lifecycle + '/members/' + id(target), 'DELETE', { reason: 'Synthetic removal' });
const leave = (f, member = f.member) => request(member, f.workspace, lifecycle + '/leave-requests', 'POST', { reason: 'Synthetic request' });
const decision = (f, record, status, actor = f.owner) => request(actor, f.workspace, lifecycle + '/leave-requests/' + id(record) + '/decision', 'POST', { status, reason: 'Synthetic decision' });
const cancel = (f, record, actor = f.member) => request(actor, f.workspace, lifecycle + '/leave-requests/' + id(record) + '/cancel', 'POST');
const reauthorize = (f, actor = f.owner) => request(actor, f.workspace, lifecycle + '/members/' + id(f.member) + '/reauthorize', 'POST');
const history = (actor) => request(actor, null, '/api/membership/history');
const rosterContains = (f) => app.Workspace.exists({ _id: f.workspace._id, 'members.userId': f.member._id });
const inbox = (actor) => request(actor, null, '/api/notifications');

async function connect(t, user, workspace) {
  const socket = app.socket({ token: app.tokenFor(user), workspaceId: id(workspace) });
  await connectSocket(socket);
  t.after(() => socket.disconnect());
  return socket;
}
function event(socket, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Missing ' + name)), 3500);
    socket.once(name, (value) => { clearTimeout(timer); resolve(value); });
  });
}
const ack = (socket, name, payload) => socket.timeout(3000).emitWithAck(name, payload);

test('owner authority comes from the roster and protects owners and private leave history', async () => {
  const f = await fixture();
  assert.equal((await remove(f, f.peer, f.member)).status, 403);
  assert.equal((await remove(f, f.peer, f.outsider)).status, 403);
  assert.equal((await remove(f, f.owner, f.member)).status, 403);
  assert.equal((await remove(f, f.owner)).body.code, 'OWNER_PROTECTED');
  assert.equal((await leave(f, f.owner)).status, 403);
  assert.equal((await leave(f, f.outsider)).status, 403);
  assert.equal((await request(f.member, f.workspace, lifecycle + '/membership/history')).status, 403);
  assert.equal((await reauthorize(f, f.peer)).status, 403);
  assert.equal(await app.MembershipDecision.countDocuments({ workspaceId: f.workspace._id }), 0);
});

test('leave request concurrency, cancellation, rejection and approval preserve one terminal outcome and private history', async () => {
  const f = await fixture();
  const submitted = await Promise.all([leave(f), leave(f), leave(f)]);
  assert.deepEqual(submitted.map(({ status }) => status).sort(), [201, 409, 409]);
  const first = submitted.find(({ status }) => status === 201).body.decision;
  assert.ok(await rosterContains(f));
  assert.equal((await history(f.peer)).body.decisions.length, 0);
  assert.equal((await decision(f, first, 'approved', f.peer)).status, 403);
  assert.equal((await cancel(f, first, f.peer)).status, 409);
  assert.equal((await cancel(f, first)).body.decision.status, 'cancelled');
  const second = (await leave(f)).body.decision;
  const outcomes = await Promise.all([decision(f, second, 'approved'), decision(f, second, 'rejected')]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 409]);
  let approved = outcomes.find(({ status }) => status === 200).body.decision;
  if (approved.status === 'rejected') {
    assert.ok(await rosterContains(f));
    approved = (await decision(f, (await leave(f)).body.decision, 'approved')).body.decision;
  }
  assert.equal(approved.status, 'approved');
  assert.equal(await rosterContains(f), null);
  const records = (await history(f.member)).body.decisions;
  assert.ok(records.some(({ _id, status }) => _id === first._id && status === 'cancelled'));
  assert.ok(records.some(({ _id, status, decidedBy }) => _id === approved._id && status === 'approved' && !decidedBy));
  assert.equal((await request(f.owner, f.workspace, lifecycle + '/membership/history?limit=1')).body.decisions.length, 1);
  assert.ok((await inbox(f.member)).body.notifications.some(({ title }) => title === 'Your workspace leave request was approved'));
  assert.equal((await app.Notification.find({ userId: f.member._id, title: 'Your workspace leave request was approved' })).length, 1);
});

test('approval and cancellation compete; direct removal closes a pending request as removed', async () => {
  const f = await fixture({ remaining: false });
  const record = (await leave(f)).body.decision;
  const results = await Promise.all([decision(f, record, 'approved'), cancel(f, record)]);
  assert.equal(results.filter(({ status }) => status === 200).length, 1);
  if (await rosterContains(f)) {
    const pending = (await leave(f)).body.decision;
    assert.equal((await remove(f)).status, 200);
    assert.equal((await app.MembershipDecision.findById(pending._id)).status, 'removed');
  }
  assert.equal((await app.User.findById(f.member._id)).workspaceId, null);
  assert.equal((await request(f.member, null, '/api/workspaces')).body.workspaces.length, 0);
  assert.equal((await remove(f)).status, 409);
  assert.equal(await app.MembershipDecision.countDocuments({ workspaceId: f.workspace._id, kind: 'removal' }), 1);
  const direct = await fixture();
  const pending = (await leave(direct)).body.decision;
  assert.equal((await remove(direct)).status, 200);
  assert.equal((await app.MembershipDecision.findById(pending._id)).status, 'removed');
  assert.equal((await decision(direct, pending, 'approved')).status, 409);
});

test('sole eligible group administrator blocks removal until an existing admin appoints a successor', async () => {
  const f = await fixture();
  await app.Conversation.updateOne({ _id: f.group._id }, { $set: { adminIds: [f.member._id] } });
  const pending = (await leave(f)).body.decision;
  assert.equal((await decision(f, pending, 'approved')).body.code, 'GROUP_ADMIN_REQUIRED');
  assert.equal((await app.MembershipDecision.findById(pending._id)).status, 'pending');
  assert.ok(await rosterContains(f));
  assert.equal((await request(f.member, f.workspace, '/api/conversations/' + f.group._id + '/members/' + f.peer._id + '/role', 'PATCH', { role: 'admin' })).status, 200);
  assert.equal((await decision(f, pending, 'approved')).status, 200);
  assert.deepEqual((await app.Conversation.findById(f.group._id)).adminIds.map(String), [id(f.peer)]);
  assert.equal(await app.Conversation.countDocuments({ workspaceId: f.workspace._id, type: 'group' }), 1);
});

test('atomic rollback retains roster, mirrors and invites; retries block every ordinary rejoin and preserve private history', async (t) => {
  const f = await fixture();
  await app.Invite.insertMany([
    { email: f.member.email, invitedBy: f.owner._id, workspaceId: f.workspace._id },
    { email: 'invited-by-member@example.invalid', invitedBy: f.member._id, workspaceId: f.workspace._id },
    { email: f.member.email, invitedBy: f.outsider._id, workspaceId: f.other._id },
  ]);
  const before = await app.User.findById(f.member._id).lean();
  const fault = t.mock.method(app.MembershipDecision, 'create', async () => { throw new Error('Synthetic removal write failure'); });
  assert.equal((await remove(f)).status, 500);
  assert.ok(await rosterContains(f));
  assert.deepEqual(await app.User.findById(f.member._id).lean(), before);
  assert.equal(await app.Invite.countDocuments({ workspaceId: f.workspace._id, revokedAt: { $ne: null } }), 0);
  fault.mock.restore();

  assert.equal((await remove(f)).status, 200);
  assert.equal(await rosterContains(f), null);
  const user = await app.User.findById(f.member._id);
  assert.deepEqual(user.workspaceIds.map(String), [id(f.other)]);
  assert.equal(String(user.workspaceId), id(f.other));
  assert.equal(user.workspaceName, f.other.name);
  assert.equal(await app.Invite.countDocuments({ workspaceId: f.workspace._id, revokedAt: { $ne: null } }), 2);
  assert.equal(await app.Invite.countDocuments({ workspaceId: f.other._id, revokedAt: { $ne: null } }), 0);
  const join = (code) => request(f.member, null, '/api/workspaces/join', 'POST', { code });
  assert.equal((await join(f.workspace.inviteCode)).body.code, 'WORKSPACE_REJOIN_REQUIRED');
  const rotated = await request(f.owner, f.workspace, '/api/workspaces/current/invite-code', 'PATCH', { action: 'rotate' });
  assert.equal((await join(rotated.body.invitation.inviteCode)).body.code, 'WORKSPACE_REJOIN_REQUIRED');
  for (const inviter of [f.peer, f.owner]) {
    assert.equal((await request(inviter, f.workspace, '/api/invites', 'POST', { email: f.member.email })).body.code, 'WORKSPACE_REJOIN_REQUIRED');
  }
  await app.Invite.create({ email: f.member.email, invitedBy: f.owner._id, workspaceId: f.workspace._id });
  await initializeStartup(app);
  assert.equal((await request(null, null, '/api/auth/login', 'POST', { email: f.member.email, password })).status, 200);
  assert.equal(await rosterContains(f), null);

  const outcomes = await Promise.all([reauthorize(f), reauthorize(f)]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 409]);
  assert.ok(await rosterContains(f));
  assert.equal((await request(f.member, f.workspace, route(f.group))).status, 404);
  assert.equal((await request(f.member, f.workspace, route(f.dm))).status, 404);
  const stored = await app.Conversation.findById(f.group._id).select('+formerMemberIds');
  assert.ok(stored.formerMemberIds.map(String).includes(id(f.member)));
  assert.ok(!stored.adminIds.map(String).includes(id(f.member)));
  assert.equal(await app.MembershipDecision.countDocuments({ workspaceId: f.workspace._id, kind: 'reauthorization' }), 1);
});

test('deterministic revocation fence rejects stale message, claim, read, group and invitation operations', async (t) => {
  const f = await fixture();
  const file = await app.Upload.create({
    ownerId: f.member._id, publicId: 'fixture/file.txt', resourceType: 'raw', deliveryType: 'authenticated',
    mimeType: 'text/plain', name: 'file.txt', size: 3,
  });
  const latest = (await request(f.owner, f.workspace, route(f.channel), 'POST', { body: 'Keep unread' })).body.message;
  const original = app.Workspace.findOneAndUpdate;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const attempts = [
    [route(f.channel), 'POST', { body: 'stale text' }],
    [route(f.channel), 'POST', { attachments: [id(file)] }],
    [route(f.channel), 'GET'],
    ['/api/conversations/' + f.group._id + '/members/' + f.peer._id + '/role', 'PATCH', { role: 'admin' }],
    ['/api/invites', 'POST', { email: f.outsider.email }],
  ];
  const gate = t.mock.method(app.Workspace, 'findOneAndUpdate', function (query, update, options) {
    if (String(query.members?.$elemMatch.userId) === id(f.member)) {
      count++;
      if (count === attempts.length) entered.resolve();
      return release.promise.then(() => original.call(this, query, update, options));
    }
    return original.call(this, query, update, options);
  });
  const started = performance.now();
  const running = Promise.all(attempts.map(([url, method, body]) => request(f.member, f.workspace, url, method, body)));
  try {
    await Promise.race([entered.promise, delay(4500).then(() => assert.fail('Operations did not reach the write fence'))]);
    assert.equal((await remove(f)).status, 200);
  } finally { release.resolve(); }
  assert.deepEqual((await running).map(({ status }) => status), [403,403,403,403,403]);
  assert.equal(gate.mock.callCount(), attempts.length + 1);
  assert.equal((await app.Upload.findById(file._id)).attachedAt, null);
  assert.equal(await app.Message.countDocuments({ channelId: f.channel._id }), 1);
  assert.ok(!(await app.Message.findById(latest._id)).readBy.map(String).includes(id(f.member)));
  assert.ok(!(await app.Conversation.findById(f.group._id)).adminIds.map(String).includes(id(f.peer)));
  assert.equal(await app.Workspace.exists({ _id: f.workspace._id, 'members.userId': f.outsider._id }), null);
  t.diagnostic('Five operations crossed the preliminary check and were fenced by one removal in ' + (performance.now() - started).toFixed(1) + ' ms');
});

test('multi-session removal evicts scoped rooms, denies stale socket writes and preserves unrelated workspace access', async (t) => {
  const f = await fixture();
  const [one, two, other] = await Promise.all([connect(t, f.member, f.workspace), connect(t, f.member, f.workspace), connect(t, f.member, f.other)]);
  for (const socket of [one, two]) assert.equal((await ack(socket,'conversation:join',{ conversationId:id(f.group) })).ok,true);
  assert.equal((await ack(other,'conversation:join',{ conversationId:id(f.unrelated) })).ok,true);
  const updates = [one,two,other].map((client) => event(client, 'workspace:membership-removed'));
  const notice = event(other, 'notification:new');
  const leaked = [];
  for (const client of [one,two,other]) client.on('message:new', (message) => { if (message.body === 'After revoke') leaked.push(message); });
  assert.equal((await remove(f)).status,200);
  assert.deepEqual(await Promise.all(updates), Array(3).fill({ workspaceId: id(f.workspace) }));
  assert.equal((await notice).sourceType, 'account');
  for (const socket of [one,two]) {
    const rooms = app.io.sockets.sockets.get(socket.id).rooms;
    assert.ok(!rooms.has('conversation:' + f.group._id) && !rooms.has('workspace:' + f.workspace._id));
    assert.equal((await ack(socket,'message:send',{ conversationId:id(f.channel), body:'Revoked' })).code,'WORKSPACE_FORBIDDEN');
  }
  assert.ok(app.io.sockets.sockets.get(other.id).rooms.has('conversation:' + f.unrelated._id));
  assert.equal((await ack(other,'message:send',{ conversationId:id(f.unrelated), body:'Unaffected' })).ok,true);
  assert.equal((await request(f.owner,f.workspace,route(f.group),'POST',{ body:'After revoke' })).status,201);
  await assert.rejects(connectSocket(app.socket({ token: app.tokenFor(f.member), workspaceId:id(f.workspace) })), (error) => error.data.code === 'WORKSPACE_FORBIDDEN');
  assert.deepEqual(leaked, []);
  assert.equal((await reauthorize(f)).status,200);
  assert.equal((await ack(one,'conversation:join',{ conversationId:id(f.channel) })).code,'WORKSPACE_FORBIDDEN');
  const fresh = await connect(t, f.member, f.workspace);
  assert.equal((await ack(fresh,'conversation:join',{ conversationId:id(f.channel) })).ok,true);
});

test('workspace and private attachments and sourced excerpts are denied after revocation; pending and account records remain usable', async () => {
  const f = await fixture();
  const uploaded = await app.Upload.create({
    ownerId:f.owner._id, publicId:'fixture/file.txt', resourceType:'raw', deliveryType:'authenticated', name:'file.txt',mimeType:'text/plain',size:4,
  });
  const posted = await request(f.owner,f.workspace,route(f.group),'POST',{ body:'Scoped @' + f.member.email, attachments:[id(uploaded)] });
  assert.equal(posted.status,201);
  assert.ok((await inbox(f.member)).body.notifications.some(({ messageId }) => messageId === posted.body.message._id));
  const asset = '/api/messages/' + posted.body.message._id + '/attachments/' + posted.body.message.attachments[0]._id;
  const stage = async (actor) => {
    const form = new FormData();
    form.append('file', new Blob(['synthetic file'], { type: 'text/plain' }), 'fixture.txt');
    const staged = await request(actor, null, '/api/uploads', 'POST', form);
    assert.equal(staged.status, 201);
    return staged.body.upload._id;
  };
  const pending = await stage(f.member);
  const unrelatedId = await stage(f.outsider);
  const unrelated = await request(f.outsider, f.other, route(f.unrelated), 'POST', {
    body: 'Unrelated @' + f.member.email, attachments: [unrelatedId],
  });
  assert.equal(unrelated.status, 201);
  assert.equal((await remove(f)).status,200);
  assert.equal((await request(f.member,f.workspace,asset)).status,403);
  assert.equal((await request(f.member,f.other,asset)).status,404);
  assert.equal((await request(f.member,f.workspace,route(f.channel),'POST',{ attachments:[pending] })).status,403);
  const download = async (workspace, path) => fetch(app.base + path, { headers: {
    Authorization: 'Bearer ' + app.tokenFor(f.member), ...(workspace ? { 'X-Workspace-Id': id(workspace) } : {}),
  } });
  const own = await download(null, '/api/uploads/' + pending + '/content');
  assert.equal(own.status, 200);
  assert.equal(await own.text(), 'synthetic file');
  const value = unrelated.body.message;
  const peerFile = await download(f.other, '/api/messages/' + value._id + '/attachments/' + value.attachments[0]._id);
  assert.equal(peerFile.status, 200);
  assert.equal(await peerFile.text(), 'synthetic file');
  const notices = (await inbox(f.member)).body.notifications;
  assert.ok(notices.some(({ sourceType }) => sourceType === 'account'));
  assert.ok(!notices.some(({ messageId }) => messageId === posted.body.message._id));
  assert.ok(notices.some(({ messageId }) => messageId === value._id));
  assert.equal((await request(f.member,f.other,route(f.unrelated))).status,200);
});

test('a delayed removal publication cannot evict a newly reauthorized browser session', async (t) => {
  const f = await fixture();
  const old = await connect(t, f.member, f.workspace);
  assert.equal((await ack(old, 'conversation:join', { conversationId: id(f.channel) })).ok, true);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = app.Conversation.find;
  t.mock.method(app.Conversation, 'find', function (filter, ...args) {
    const query = original.call(this, filter, ...args);
    if (filter._id?.$in && String(filter.workspaceId) === id(f.workspace)) {
      const lean = query.lean;
      query.lean = (...options) => {
        entered.resolve();
        return release.promise.then(() => lean.apply(query, options));
      };
    }
    return query;
  });
  const removing = remove(f);
  try {
    await Promise.race([entered.promise, delay(3500).then(() => assert.fail('Removal did not reach post-commit publication'))]);
    assert.equal(await rosterContains(f), null);
    assert.equal((await reauthorize(f)).status, 200);
    const fresh = await connect(t, f.member, f.workspace);
    const notices = [];
    fresh.on('workspace:membership-removed', (notice) => notices.push(notice));
    assert.equal((await ack(fresh, 'conversation:join', { conversationId: id(f.channel) })).ok, true);
    release.resolve();
    assert.equal((await removing).status, 200);
    assert.ok(app.io.sockets.sockets.get(fresh.id).rooms.has('conversation:' + f.channel._id));
    assert.ok(!app.io.sockets.sockets.get(old.id).rooms.has('conversation:' + f.channel._id));
    assert.deepEqual(notices, []);
  } finally {
    release.resolve();
    await removing;
  }
});

test('post-commit revocation aborts an in-flight protected stream before bytes are sent', async () => {
  const f = await fixture();
  const uploaded = await app.Upload.create({
    ownerId: f.owner._id, publicId: 'fixture/stream.txt', resourceType: 'raw', deliveryType: 'authenticated',
    name: 'stream.txt', mimeType: 'text/plain', size: 4,
  });
  const posted = await request(f.owner, f.workspace, route(f.group), 'POST', { attachments: [id(uploaded)] });
  const asset = '/api/messages/' + posted.body.message._id + '/attachments/' + posted.body.message.attachments[0]._id;
  const entered = Promise.withResolvers();
  const abortSeen = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.storage.beforeDownload = (signal) => {
    entered.resolve();
    return Promise.race([release.promise, new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        abortSeen.resolve();
        reject(signal.reason);
      }, { once: true });
    })]);
  };
  const downloading = request(f.member, f.workspace, asset);
  try {
    await Promise.race([entered.promise, delay(3000).then(() => assert.fail('The provider was not reached'))]);
    assert.equal((await remove(f)).status, 200);
    await Promise.race([abortSeen.promise, delay(3000).then(() => assert.fail('The provider was not aborted'))]);
    assert.equal((await downloading).status, 502);
    assert.equal((await request(f.member, f.workspace, asset)).status, 403);
  } finally {
    release.resolve();
    app.storage.beforeDownload = null;
  }
});
