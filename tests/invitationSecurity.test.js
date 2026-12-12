import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { startRelayHarness, connectSocket } from './helpers/relayHarness.js';
import { initializeStartup } from '../server/src/utils/startup.js';

const password = 'synthetic-invitation-test';
const id = ({ _id }) => String(_id);
const starterNames = ['general', 'design-lab', 'build-room'];
let app;
let passwordHash;
let sequence = 0;

before(async () => {
  app = await startRelayHarness();
  const hello = await app.mongoose.connection.db.admin().command({ hello: 1 });
  assert.match(hello.setName, /^relay_test_/);
  assert.equal(hello.isWritablePrimary, true);
  passwordHash = await bcrypt.hash(password, 4);
});
after(async () => { if (app) await app.stop(); });

function account(name) {
  return app.User.create({ name, email: name + (++sequence) + '@example.invalid', passwordHash, initials: 'ST', avatarColor: '#112233' });
}

async function fixture() {
  const owner = await account('Owner');
  const member = await account('Member');
  const outsider = await account('Outsider');
  const workspace = await app.Workspace.create({
    name: 'Invitation workspace', createdBy: owner._id,
    inviteCode: 'Legacy-' + (++sequence),
    members: [{ userId: owner._id, role: 'owner' }, { userId: member._id }],
  });
  const other = await app.Workspace.create({
    name: 'Prior workspace', createdBy: outsider._id, members: [{ userId: outsider._id, role: 'owner' }],
  });
  await app.User.updateOne({ _id: outsider._id }, { workspaceId: other._id, workspaceIds: [other._id], workspaceName: other.name });
  return { owner, member, outsider, workspace, other };
}

function send(user, workspace, url, method = 'GET', body) {
  return app.request(url, { token: user && app.tokenFor(user), workspaceId: workspace && id(workspace), method, body });
}
const invite = (user, workspace, email) => send(user, workspace, '/api/invites', 'POST', { email });
const codeAction = (user, workspace, action) => send(user, workspace, '/api/workspaces/current/invite-code', 'PATCH', { action });
const join = (user, code) => send(user, undefined, '/api/workspaces/join', 'POST', { code });

async function verifyMembership(workspace, user, { role = 'member', defaultWorkspace, mirror } = {}) {
  const current = await app.Workspace.findById(workspace._id).lean();
  const entries = current.members.filter((row) => String(row.userId) === id(user));
  assert.deepEqual(entries.map(({ role }) => role), [role]);
  const record = await app.User.findById(user._id).lean();
  assert.equal(record.workspaceIds.map(String).filter((entry) => entry === id(workspace)).length, 1);
  if (defaultWorkspace) assert.equal(String(record.workspaceId), id(defaultWorkspace));
  if (mirror) assert.deepEqual(record.workspaceIds.map(String), mirror.map(id));
}

function nextEvent(socket, event) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Missing ' + event)), 3000);
    socket.once(event, (value) => { clearTimeout(timeout); resolve(value); });
  });
}

test('member email invitation preserves default, seeds starters, reuses DM, and emits a redacted workspace update', async () => {
  const { member, outsider, workspace, other } = await fixture();
  const socket = await connectSocket(app.socket({ token: app.tokenFor(outsider), workspaceId: id(other) }));
  try {
    const workspaceEvent = nextEvent(socket, 'workspace:updated');
    const response = await invite(member, workspace, outsider.email);
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'added');
    assert.equal(response.body.workspace.inviteCode, undefined);
    assert.equal((await workspaceEvent).workspace.inviteCode, undefined);
    await verifyMembership(workspace, outsider, { defaultWorkspace: other, mirror: [other, workspace] });
    assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id, name: { $in: starterNames }, memberIds: outsider._id }), 3);
    const beforeRetry = await app.Conversation.find({ workspaceId: workspace._id }).sort('_id').lean();
    assert.equal((await invite(member, workspace, outsider.email)).status, 409);
    assert.deepEqual(await app.Conversation.find({ workspaceId: workspace._id }).sort('_id').lean(), beforeRetry);
    assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id, type: 'dm' }), 1);
    const dm = await send(member, workspace, '/api/conversations', 'POST', { type: 'dm', memberIds: [id(outsider)] });
    assert.equal(dm.status, 200);
  } finally { socket.disconnect(); }
});

test('concurrent invitations grant membership and create a DM once', async () => {
  const { owner, outsider, workspace, other } = await fixture();
  const responses = await Promise.all(Array.from({ length: 5 }, () => invite(owner, workspace, outsider.email)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409, 409, 409, 409]);
  await verifyMembership(workspace, outsider, { defaultWorkspace: other });
  assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id, type: 'dm' }), 1);
});

test('concurrent invitations from different workspaces preserve both mirror entries and the stored default', async () => {
  const { owner, outsider, workspace, other } = await fixture();
  const secondOwner = await account('SecondOwner');
  const second = await app.Workspace.create({ name: 'Second invitation', createdBy: secondOwner._id, members: [{ userId: secondOwner._id, role: 'owner' }] });
  const results = await Promise.all([invite(owner, workspace, outsider.email), invite(secondOwner, second, outsider.email)]);
  assert.deepEqual(results.map(({ status }) => status), [200, 200]);
  await verifyMembership(workspace, outsider, { defaultWorkspace: other });
  await verifyMembership(second, outsider, { defaultWorkspace: other });
  assert.deepEqual((await app.User.findById(outsider._id)).workspaceIds.map(String).sort(), [id(other), id(workspace), id(second)].sort());
});

test('concurrent ordinary DM creation and invitation share the same conversation', async () => {
  const { owner, member, workspace } = await fixture();
  const [direct, invited] = await Promise.all([
    send(owner, workspace, '/api/conversations', 'POST', { type: 'dm', memberIds: [id(member)] }),
    invite(owner, workspace, member.email),
  ]);
  assert.ok([200, 201].includes(direct.status));
  assert.equal(invited.status, 200);
  assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id, type: 'dm' }), 1);
  assert.ok(await app.Conversation.exists({ _id: direct.body.conversation._id }));
});

test('concurrent pending invites deduplicate and invited signup uses the invited workspace only', async () => {
  const { owner, member, workspace } = await fixture();
  const email = 'invited' + (++sequence) + '@example.invalid';
  const sent = await Promise.all([invite(owner, workspace, email), invite(member, workspace, email), invite(member, workspace, email)]);
  assert.ok(sent.every(({ status, body }) => status === 201 && body.status === 'pending'));
  assert.equal(await app.Invite.countDocuments({ email }), 1);
  const created = await send(null, null, '/api/auth/signup', 'POST', { name: 'New invited user', email, password });
  assert.equal(created.status, 201);
  const user = await app.User.findOne({ email });
  await verifyMembership(workspace, user, { defaultWorkspace: workspace, mirror: [workspace] });
  assert.equal(await app.Workspace.countDocuments({ createdBy: user._id }), 0);
  assert.ok((await app.Invite.findOne({ email })).acceptedAt);
});

test('concurrent login acceptance keeps valid defaults and rejects revoked and stale-source email invitations', async () => {
  const { owner, member, outsider, workspace, other } = await fixture();
  const stale = await app.Workspace.create({ name: 'Stale inviter', createdBy: owner._id, members: [{ userId: member._id }] });
  const revoked = await app.Workspace.create({ name: 'Revoked email invite', createdBy: owner._id, members: [{ userId: owner._id }] });
  await app.Invite.insertMany([
    { email: outsider.email, invitedBy: owner._id, workspaceId: workspace._id },
    { email: outsider.email, invitedBy: member._id, workspaceId: workspace._id },
    { email: outsider.email, invitedBy: owner._id, workspaceId: stale._id },
    { email: outsider.email, invitedBy: owner._id, workspaceId: revoked._id, revokedAt: new Date() },
    { email: outsider.email, invitedBy: owner._id, workspaceId: null },
  ]);
  const responses = await Promise.all(Array.from({ length: 4 }, () => send(null, null, '/api/auth/login', 'POST', { email: outsider.email, password })));
  assert.ok(responses.every(({ status, body }) => status === 200 && body.user.workspaceId === id(other)));
  await verifyMembership(workspace, outsider, { defaultWorkspace: other, mirror: [other, workspace] });
  assert.equal(await app.Invite.countDocuments({ email: outsider.email, acceptedAt: { $ne: null } }), 2);
  assert.equal(await app.Workspace.countDocuments({ _id: stale._id, 'members.userId': outsider._id }), 0);
});

test('ordinary signup creates a private owner workspace and startup channels; missing invite workspace never grants access', async () => {
  const { owner } = await fixture();
  const gone = new app.mongoose.Types.ObjectId();
  const email = 'newprivate' + (++sequence) + '@example.invalid';
  await app.Invite.create({ invitedBy: owner._id, email, workspaceId: gone });
  const created = await send(null, null, '/api/auth/signup', 'POST', { name: 'Private signup', email, password });
  assert.equal(created.status, 201);
  const user = await app.User.findOne({ email: created.body.user.email });
  const workspace = await app.Workspace.findById(user.workspaceId);
  assert.match(workspace.inviteCode, /^[A-F0-9]{32}$/);
  await verifyMembership(workspace, user, { role: 'owner', defaultWorkspace: workspace, mirror: [workspace] });
  assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id, type: 'channel' }), 3);
  assert.equal(await app.Workspace.exists({ _id: gone }), null);
});

test('an injected DM creation failure rolls back roster, mirror and starter writes; retry succeeds', async (t) => {
  const { owner, outsider, workspace, other } = await fixture();
  const original = app.Conversation.create;
  const fault = t.mock.method(app.Conversation, 'create', function (docs, options) {
    if (Array.isArray(docs) && docs[0].type === 'dm') throw new Error('Synthetic failure after membership writes');
    return original.call(this, docs, options);
  });
  const denied = await invite(owner, workspace, outsider.email);
  assert.equal(denied.status, 500);
  assert.equal(fault.mock.callCount(), 1);
  assert.equal(await app.Workspace.exists({ _id: workspace._id, 'members.userId': outsider._id }), null);
  assert.deepEqual((await app.User.findById(outsider._id)).workspaceIds.map(String), [id(other)]);
  assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id }), 0);
  fault.mock.restore();
  assert.equal((await invite(owner, workspace, outsider.email)).status, 200);
  await verifyMembership(workspace, outsider, { defaultWorkspace: other });
});

test('an existing roster entry repairs only its own missing mirror and preserves owner role', async () => {
  const { owner, member, outsider, workspace } = await fixture();
  assert.equal((await invite(outsider, workspace, owner.email)).status, 403);
  assert.equal((await invite(member, workspace, owner.email)).status, 200);
  await verifyMembership(workspace, owner, { role: 'owner', mirror: [workspace] });
  assert.equal((await invite(member, workspace, owner.email)).status, 409);
  assert.deepEqual((await app.User.findById(member._id)).workspaceIds, []);
});

test('join lookup accepts legacy case and whitespace, rejects invalid codes, and serializes duplicates', async () => {
  const { outsider, workspace, other } = await fixture();
  const invalid = await join(outsider, '.*');
  assert.equal(invalid.status, 404);
  assert.equal(await app.Workspace.exists({ _id: workspace._id, 'members.userId': outsider._id }), null);
  const responses = await Promise.all(Array.from({ length: 4 }, () => join(outsider, ' ' + workspace.inviteCode.toLowerCase() + ' ')));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409, 409, 409]);
  assert.equal(responses.find(({ status }) => status === 200).body.workspace.inviteCode, undefined);
  await verifyMembership(workspace, outsider, { defaultWorkspace: other, mirror: [other, workspace] });
});

test('only roster owners can rotate, revoke, or enable codes; workspace lists never reveal codes', async () => {
  const { owner, member, outsider, workspace, other } = await fixture();
  await app.Workspace.updateOne({ _id: workspace._id }, { createdBy: outsider._id });
  const current = await send(member, workspace, '/api/workspaces/current');
  assert.equal(current.body.workspace.inviteCode, workspace.inviteCode);
  assert.equal(current.body.workspace.canManageInviteCode, false);
  for (const action of ['rotate', 'revoke', 'enable']) {
    assert.equal((await codeAction(member, workspace, action)).status, 403);
    assert.equal((await codeAction(outsider, workspace, action)).status, 403);
  }
  const list = await send(owner, workspace, '/api/workspaces');
  assert.ok(list.body.workspaces.length > 0 && list.body.workspaces.every(({ inviteCode }) => inviteCode === undefined));
  const rotated = await codeAction(owner, workspace, 'rotate');
  assert.equal(rotated.status, 200);
  const next = rotated.body.invitation.inviteCode;
  assert.match(next, /^[0-9A-F]{32}$/);
  assert.notEqual(next, workspace.inviteCode);
  assert.equal((await join(outsider, workspace.inviteCode)).status, 404);
  assert.equal((await codeAction(owner, workspace, 'revoke')).body.invitation.inviteCodeEnabled, false);
  assert.equal((await join(outsider, next)).status, 404);
  const disabled = await send(member, workspace, '/api/workspaces/current');
  assert.equal(disabled.body.workspace.inviteCode, '');
  assert.equal(disabled.body.workspace.inviteCodeEnabled, false);
  const enabled = await codeAction(owner, workspace, 'enable');
  assert.match(enabled.body.invitation.inviteCode, /^[0-9A-F]{32}$/);
  assert.notEqual(enabled.body.invitation.inviteCode, next);
  assert.equal((await join(outsider, next)).status, 404);
  assert.equal((await join(outsider, enabled.body.invitation.inviteCode)).status, 200);
  await verifyMembership(workspace, outsider, { defaultWorkspace: other });
  assert.deepEqual((await app.Workspace.findById(workspace._id)).members.map(({ role }) => role), ['owner', 'member', 'member']);
});

for (const action of ['rotate', 'revoke']) {
  test('a stale join snapshot cannot bypass concurrent code ' + action, async (t) => {
    const { owner, outsider, workspace, other } = await fixture();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = app.Workspace.findOneAndUpdate;
    const gate = t.mock.method(app.Workspace, 'findOneAndUpdate', function (filter, update, options) {
      if (filter.inviteCode === workspace.inviteCode) {
        entered.resolve();
        return release.promise.then(() => original.call(this, filter, update, options));
      }
      return original.call(this, filter, update, options);
    });
    const joining = join(outsider, workspace.inviteCode);
    try {
      await Promise.race([entered.promise, joining.then(() => assert.fail('Join failed to reach transaction gate'))]);
      assert.equal((await codeAction(owner, workspace, action)).status, 200);
    } finally { release.resolve(); }
    assert.equal((await joining).status, 404);
    assert.equal(gate.mock.callCount(), 2);
    assert.equal(await app.Workspace.exists({ _id: workspace._id, 'members.userId': outsider._id }), null);
    assert.deepEqual((await app.User.findById(outsider._id)).workspaceIds.map(String), [id(other)]);
  });
}

test('code revocation does not cancel a distinct pending email invitation', async () => {
  const { owner, workspace } = await fixture();
  const email = 'distinct' + (++sequence) + '@example.invalid';
  assert.equal((await invite(owner, workspace, email)).status, 201);
  assert.equal((await codeAction(owner, workspace, 'revoke')).status, 200);
  const signup = await send(null, null, '/api/auth/signup', 'POST', { name: 'Separate email invite', email, password });
  assert.equal(signup.status, 201);
  assert.equal(signup.body.user.workspaceId, id(workspace));
});

test('startup and workspace reads leave legacy rosters, stale defaults, mirror-only users and codes untouched', async () => {
  const { owner, member, outsider, workspace } = await fixture();
  const nullDefault = await account('NoDefault');
  const nonexistentWorkspace = new app.mongoose.Types.ObjectId();
  await app.User.updateOne({ _id: outsider._id }, { workspaceId: workspace._id, $addToSet: { workspaceIds: workspace._id } });
  await app.User.updateOne({ _id: owner._id }, { workspaceId: nonexistentWorkspace, presence: 'online' });
  await app.Workspace.collection.updateOne({ _id: workspace._id }, { $unset: { inviteCode: '' } });
  const untyped = await app.Conversation.collection.insertOne({ workspaceId: workspace._id, memberIds: [member._id] });
  const originals = await app.Workspace.find({}).lean();
  const count = await app.Conversation.countDocuments();
  await initializeStartup(app);
  const first = await app.User.findById(owner._id).lean();
  await initializeStartup(app);
  const second = await app.User.findById(owner._id).lean();
  assert.equal(first.presence, 'offline');
  assert.equal(first.lastSeenAt.toISOString(), second.lastSeenAt.toISOString());
  assert.equal(String(second.workspaceId), String(nonexistentWorkspace));

  assert.equal((await send(outsider, workspace, '/api/workspaces/current')).status, 403);
  assert.equal((await send(outsider, undefined, '/api/channels')).status, 403);
  assert.equal((await send(nullDefault, undefined, '/api/channels')).body.code, 'WORKSPACE_REQUIRED');
  assert.equal((await send(member, workspace, '/api/workspaces/current')).body.workspace.inviteCodeEnabled, false);
  assert.equal((await send(owner, workspace, '/api/workspaces/current')).status, 200);
  assert.equal((await send(member, workspace, '/api/channels/' + untyped.insertedId + '/messages')).status, 404);
  assert.ok((await send(member, workspace, '/api/conversations')).body.conversations.every(({ _id }) => _id !== String(untyped.insertedId)));
  assert.deepEqual(await app.Workspace.find({}).lean(), originals);
  assert.equal(await app.Conversation.countDocuments(), count);
});

test('standalone MongoDB rejects transactional mutations without any sequential fallback', async () => {
  await app.stop();
  app = null;
  app = await startRelayHarness({ transactions: false });
  assert.equal((await app.mongoose.connection.db.admin().command({ hello: 1 })).setName, undefined);
  const { owner, outsider, workspace, other } = await fixture();
  const results = await Promise.all([invite(owner, workspace, outsider.email), join(outsider, workspace.inviteCode), codeAction(owner, workspace, 'revoke')]);
  assert.ok(results.every(({ status, body }) => status === 503 && body.code === 'WORKSPACE_TRANSACTIONS_REQUIRED'));
  const email = 'unsupported-signup@example.invalid';
  assert.equal((await send(null, null, '/api/auth/signup', 'POST', { email, password, name: 'Standalone signup' })).status, 503);
  assert.equal(await app.User.exists({ email }), null);
  assert.equal(await app.Workspace.exists({ _id: workspace._id, 'members.userId': outsider._id }), null);
  assert.deepEqual((await app.User.findById(outsider._id)).workspaceIds.map(String), [id(other)]);
  assert.equal((await app.Workspace.findById(workspace._id)).inviteCodeDisabled, false);
  assert.equal(await app.Conversation.countDocuments({ workspaceId: workspace._id }), 0);
  assert.equal(await app.Invite.countDocuments({ workspaceId: workspace._id }), 0);
});
