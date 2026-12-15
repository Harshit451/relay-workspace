import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { emptyImmutableDeletion, immutableAssetAbsent, startRelayHarness } from './helpers/relayHarness.js';

const providerConfig = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
const previousConfig = providerConfig.map((key) => process.env[key]);
const fixtureOptions = { now: () => time, random: () => 1, report: () => {} };
const id = (record) => String(record._id);
const minute = 60_000;
const requestTimeout = 120;
let app, workspace, channel, owner, peer, time;

before(async () => {
  for (const key of providerConfig) process.env[key] = 'synthetic-attachment-test';
  app = await startRelayHarness({
    protectedAssets: true, cleanupOptions: fixtureOptions, providerTimeout: requestTimeout, uploadTimeout: requestTimeout,
  });
  const signup = (name) => app.request('/api/auth/signup', {
    method: 'POST', body: { name, email: name + '@example.test', password: 'isolated-password' },
  });
  assert.equal((await signup('owner')).status, 201);
  assert.equal((await signup('peer')).status, 201);
  owner = await app.User.findOne({ email: 'owner@example.test' });
  peer = await app.User.findOne({ email: 'peer@example.test' });
  workspace = await app.Workspace.findById(owner.workspaceId);
  channel = await app.Conversation.findOne({ workspaceId: workspace._id, type: 'channel' });
});

after(async () => {
  await app?.stop();
  providerConfig.forEach((key, index) => {
    if (previousConfig[index] === undefined) delete process.env[key];
    else process.env[key] = previousConfig[index];
  });
});

beforeEach(async () => {
  time = Date.now();
  await Promise.all([app.AttachmentCleanupJob.deleteMany({}), app.Upload.deleteMany({}), app.Message.deleteMany({})]);
  app.storage.assets.clear();
  app.storage.deletions.length = 0;
  app.storage.admin.length = 0;
  delete app.storage.beforeUpload;
  delete app.storage.beforeAdmin;
});

function stage(user = owner) {
  const body = new FormData();
  body.append('file', new Blob(['test bytes'], { type: 'text/plain' }), 'fixture.txt');
  return app.request('/api/uploads', { token: app.tokenFor(user), method: 'POST', body });
}

async function upload() {
  const response = await stage();
  assert.equal(response.status, 201);
  return response.body.upload;
}

const pendingPath = (file) => '/api/uploads/' + id(file);
const contentPath = (message) => '/api/messages/' + id(message) + '/attachments/' + id(message.attachments[0]);
const messagePath = (message) => '/api/messages/' + id(message);
const messagesPath = () => '/api/channels/' + id(channel) + '/messages';
const request = (path, method, user = owner, body) => app.request(path, {
  method, token: app.tokenFor(user), workspaceId: id(workspace), body,
});
const jobFor = (file) => app.AttachmentCleanupJob.findById(id(file)).lean();
const soleJob = () => app.AttachmentCleanupJob.findOne().lean();
const tick = () => app.attachmentCleanup.tick();

async function remove(file) {
  assert.deepEqual(await request(pendingPath(file), 'DELETE'), { status: 200, body: { ok: true } });
}

async function send(file) {
  const result = await request(messagesPath(), 'POST', owner, { attachments: [id(file)] });
  assert.equal(result.status, 201);
  return result.body.message;
}

async function deleteMessage(message) {
  const result = await request(messagePath(message), 'DELETE');
  assert.equal(result.status, 200);
  assert.ok(result.body.message.deletedAt);
  return result.body.message;
}

function timeoutUntilAbort(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

test('pending deletion revokes access before cleanup and only its owner can enqueue it', async () => {
  const file = await upload();
  assert.match(file.publicId, /\.txt$/);
  assert.equal((await request(pendingPath(file), 'DELETE', peer)).status, 404);
  assert.equal((await jobFor(file)).state, 'active');
  await remove(file);
  assert.equal((await request(pendingPath(file) + '/content', 'GET')).status, 404);
  assert.equal((await request(pendingPath(file), 'DELETE')).status, 404);
  assert.equal(app.storage.deletions.length, 0);
  await tick();
  const job = await jobFor(file);
  assert.equal(job.state, 'complete');
  assert.deepEqual(app.storage.deletions, [{
    assetId: job.assetId, publicId: file.publicId, options: { type: 'authenticated', resource_type: 'raw' },
  }]);
});

test('message deletion keeps tombstone metadata, revokes reads and deduplicates repeat requests', async () => {
  const file = await upload();
  const message = await send(file);
  assert.equal((await request(messagePath(message), 'DELETE', peer)).status, 403);
  assert.equal((await jobFor(file)).state, 'active');
  assert.deepEqual((await deleteMessage(message)).attachments, message.attachments);
  assert.equal((await request(contentPath(message), 'GET')).status, 404);
  assert.equal((await request(messagesPath(), 'GET')).body.messages.length, 0);
  assert.equal(app.storage.deletions.length, 0);
  app.storage.beforeAdmin = () => Response.json({ error: {} }, { status: 503 });
  await tick();
  const retry = await jobFor(file);
  await deleteMessage(message);
  assert.equal((await jobFor(file)).attempts, 1);
  assert.equal((await jobFor(file)).nextAttemptAt.getTime(), retry.nextAttemptAt.getTime());
  delete app.storage.beforeAdmin;
  time = retry.nextAttemptAt.getTime();
  await tick();
  await deleteMessage(message);
  await tick();
  assert.equal((await jobFor(file)).state, 'complete');
  assert.equal(await app.AttachmentCleanupJob.countDocuments(), 1);
  assert.equal(app.storage.deletions.length, 1);
});

for (const failure of ['provider rejection', 'timeout before deletion', 'timeout after deletion', 'unknown response']) {
  test(failure + ' preserves intent and a later worker reconciles it', async () => {
    const file = await upload();
    const job = await jobFor(file);
    await remove(file);
    app.storage.beforeAdmin = ({ options, respond }) => {
      if (options.method !== 'DELETE') return;
      if (failure === 'provider rejection') throw new Error('Synthetic provider failure');
      if (failure === 'unknown response') return Response.json({ unexpected: true });
      if (failure === 'timeout after deletion') respond();
      return timeoutUntilAbort(options.signal);
    };
    await tick();
    const retry = await jobFor(file);
    assert.equal(retry.state, 'queued');
    assert.equal(retry.attempts, 1);
    assert.equal(retry.nextAttemptAt.getTime(), time + minute);
    assert.equal(app.storage.assets.has(job.assetId), failure !== 'timeout after deletion');
    delete app.storage.beforeAdmin;
    time += minute;
    const restarted = app.makeCleanup();
    await restarted.tick();
    const reconciled = await jobFor(file);
    assert.equal(reconciled.state, 'complete');
    assert.equal(reconciled.lastOutcome, failure === 'timeout after deletion' ? 'asset-absent' : 'deleted');
    assert.equal(app.storage.deletions.length, 1);
    await restarted.stop();
  });
}

test('rate limiting honors Retry-After, and a cycle handles at most its configured number of jobs', async () => {
  const first = await upload();
  const second = await upload();
  await remove(first);
  await remove(second);
  app.storage.beforeAdmin = () => new Response(null, { status: 420, headers: { 'retry-after': '180' } });
  const worker = app.makeCleanup({ cycleLimit: 4 });
  const other = app.makeCleanup();
  await worker.tick();
  assert.equal(app.storage.admin.length, 1);
  const deferred = await app.AttachmentCleanupJob.findOne({ lastOutcome: 'rate-limited' });
  assert.ok(deferred.nextAttemptAt.getTime() >= time + 3 * minute);
  const cooldown = await app.AttachmentCleanupJob.findById('cooldown:relay-test').lean();
  assert.equal(cooldown.nextAttemptAt.getTime(), deferred.nextAttemptAt.getTime());
  await Promise.all([worker.tick(), other.tick(), app.makeCleanup().tick()]);
  assert.equal(app.storage.admin.length, 1);
  delete app.storage.beforeAdmin;
  time = deferred.nextAttemptAt.getTime();
  const bounded = app.makeCleanup();
  await bounded.tick();
  assert.equal(await app.AttachmentCleanupJob.countDocuments({ state: 'complete' }), 1);
  await bounded.tick();
  assert.equal(await app.AttachmentCleanupJob.countDocuments({ state: 'complete' }), 2);
});

test('eight provider failures retain durable needsReview without an automatic retry', async () => {
  const file = await upload();
  await remove(file);
  app.storage.beforeAdmin = () => Response.json({ error: {} }, { status: 502 });
  for (let attempt = 1; attempt <= 8; attempt++) {
    await tick();
    const job = await jobFor(file);
    assert.equal(job.attempts, attempt);
    if (attempt < 8) time = job.nextAttemptAt.getTime();
    else assert.equal(job.state, 'needsReview');
  }
  time += 86_400_000;
  await tick();
  assert.equal(app.storage.admin.length, 8);
  assert.ok((await jobFor(file)).assetId);
});

test('atomic claims and a nonoverlapping tick allow one worker to delete a job', async () => {
  const file = await upload();
  await remove(file);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.storage.beforeAdmin = async ({ options }) => {
    if (options.method === 'DELETE') {
      entered.resolve();
      await release.promise;
    }
  };
  const other = app.makeCleanup();
  const working = tick();
  await entered.promise;
  assert.equal(tick(), working);
  await other.tick();
  assert.equal(app.storage.admin.length, 2);
  release.resolve();
  await working;
  assert.equal(app.storage.deletions.length, 1);
});

test('expired leases are reclaimed and a stale worker cannot overwrite the new worker’s state', async () => {
  const file = await upload();
  await remove(file);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.storage.beforeAdmin = async ({ options, respond }) => {
    if (options.method !== 'DELETE') return;
    const result = respond();
    entered.resolve();
    await release.promise;
    return result;
  };
  const stale = tick();
  await entered.promise;
  const leased = await jobFor(file);
  time = leased.leaseExpiresAt.getTime() + 1;
  await app.makeCleanup().tick();
  release.resolve();
  await stale;
  const reconciled = await jobFor(file);
  assert.equal(reconciled.state, 'complete');
  assert.equal(reconciled.lastOutcome, 'asset-absent');
  assert.equal(reconciled.interruptions, 1);
  assert.equal(reconciled.leaseToken, undefined);
  assert.equal(app.storage.deletions.length, 1);
});

test('provider success followed by a completion-write failure is safe to replay', async (t) => {
  const file = await upload();
  await remove(file);
  const original = app.AttachmentCleanupJob.updateOne.bind(app.AttachmentCleanupJob);
  const fault = t.mock.method(app.AttachmentCleanupJob, 'updateOne', (...args) => {
    if (args[1]?.$set?.state === 'complete') throw new Error('Synthetic completion write failure');
    return original(...args);
  });
  await assert.rejects(tick(), /completion write failure/);
  fault.mock.restore();
  const leased = await jobFor(file);
  assert.equal(leased.state, 'leased');
  assert.equal(app.storage.deletions.length, 1);
  time = leased.leaseExpiresAt.getTime() + 1;
  await app.makeCleanup().tick();
  const reconciled = await jobFor(file);
  assert.equal(reconciled.state, 'complete');
  assert.equal(reconciled.lastOutcome, 'asset-absent');
  assert.equal(reconciled.interruptions, 1);
  assert.equal(app.storage.deletions.length, 1);
  assert.deepEqual(app.storage.admin.map(({ method }) => method), ['GET', 'DELETE', 'GET']);
});

test('verified immutable-ID absence completes a managed job without a destroy request', async () => {
  const file = await upload();
  const { assetId } = await jobFor(file);
  app.storage.assets.delete(assetId);
  await remove(file);
  await tick();
  const job = await jobFor(file);
  assert.equal(job.state, 'complete');
  assert.equal(job.lastOutcome, 'asset-absent');
  assert.equal(job.attempts, 0);
  assert.deepEqual(app.storage.admin, [{ method: 'GET', path: '/v1_1/relay-test/resources/' + assetId }]);
});

test('an unrecognized 404 cannot close a job', async () => {
  const file = await upload();
  await remove(file);
  app.storage.beforeAdmin = () => Response.json({ error: { message: 'Unknown API endpoint' } }, { status: 404 });
  await tick();
  assert.equal((await jobFor(file)).state, 'queued');
  assert.equal((await jobFor(file)).lastOutcome, 'unknown-endpoint');
  assert.equal(app.storage.deletions.length, 0);
});

test('auto resource types remain exact, including video with no raw suffix', async () => {
  app.storage.beforeUpload = ({ asset, accept, callback }) => {
    asset.public_id = asset.public_id.replace(/\.txt$/, '');
    asset.resource_type = 'video';
    asset.format = 'mp4';
    accept();
    callback(null, asset);
  };
  const file = await upload();
  assert.equal(file.resourceType, 'video');
  assert.doesNotMatch(file.publicId, /\.txt$/);
  await remove(file);
  await tick();
  assert.deepEqual(app.storage.deletions[0].options, { type: 'authenticated', resource_type: 'video' });
});

test('transaction rollback keeps pending and message attachments accessible and their jobs active', async (t) => {
  const pending = await upload();
  const claim = await upload();
  const message = await send(claim);
  const original = app.AttachmentCleanupJob.updateOne.bind(app.AttachmentCleanupJob);
  t.mock.method(app.AttachmentCleanupJob, 'updateOne', async (...args) => {
    await original(...args);
    throw new Error('Synthetic transaction failure after enqueue');
  });
  assert.equal((await request(pendingPath(pending), 'DELETE')).status, 400);
  assert.ok(await app.Upload.exists({ _id: pending._id, attachedAt: null }));
  assert.equal((await jobFor(pending)).state, 'active');
  assert.equal((await request(messagePath(message), 'DELETE')).status, 400);
  assert.ok(await app.Message.exists({ _id: message._id, deletedAt: null }));
  assert.equal((await jobFor(claim)).state, 'active');
  await tick();
  assert.equal(app.storage.admin.length, 0);
});

for (const pendingWins of [true, false]) {
  test((pendingWins ? 'Pending deletion' : 'Message association') + ' wins with both transactions in flight', async (t) => {
    const file = await upload();
    const winnerReady = Promise.withResolvers();
    const loserReady = Promise.withResolvers();
    const release = Promise.withResolvers();
    const blockAfter = (object, method, matches) => {
      const original = object[method].bind(object);
      t.mock.method(object, method, async (...args) => {
        const result = await original(...args);
        if (matches(...args)) {
          winnerReady.resolve();
          await release.promise;
        }
        return result;
      });
    };
    const observe = (object, method, matches) => {
      const original = object[method].bind(object);
      t.mock.method(object, method, (...args) => {
        if (matches(...args)) loserReady.resolve();
        return original(...args);
      });
    };
    if (pendingWins) {
      blockAfter(app.AttachmentCleanupJob, 'updateOne', (_filter, update) => update.$set?.state === 'queued');
      observe(app.Upload, 'find', (filter) => Boolean(filter._id?.$in));
    } else {
      blockAfter(app.Upload, 'updateMany', (filter) => Boolean(filter._id?.$in));
      observe(app.Upload, 'findOneAndDelete', (filter) => filter._id === id(file));
    }
    const discard = () => request(pendingPath(file), 'DELETE');
    const post = () => request(messagesPath(), 'POST', owner, { attachments: [id(file)] });
    const winner = (pendingWins ? discard : post)();
    await winnerReady.promise;
    const loser = (pendingWins ? post : discard)();
    await loserReady.promise;
    release.resolve();
    assert.equal((await winner).status, pendingWins ? 200 : 201);
    assert.equal((await loser).status, pendingWins ? 400 : 404);
    await tick();
    assert.equal(app.storage.deletions.length, pendingWins ? 1 : 0);
    assert.equal(await app.Message.countDocuments({ 'attachments.uploadId': file._id }), pendingWins ? 0 : 1);
  });
}

test('active references in any message or pending upload protect a managed asset, with exact array matching', async () => {
  const file = await upload();
  const live = { publicId: file.publicId, resourceType: file.resourceType, deliveryType: file.deliveryType };
  const original = await send(file);
  const record = await app.Message.findById(original._id).lean();
  delete record._id;
  const shared = await app.Message.create({ ...record, attachments: [live] });
  const pending = await app.Upload.create({ ...live, ownerId: owner._id, name: 'shared.txt', mimeType: 'text/plain', size: 1 });
  const different = await app.Message.create({ ...record, attachments: [
    { ...live, resourceType: 'image' }, { ...live, publicId: 'different.txt' },
  ] });
  await deleteMessage(original);
  app.storage.beforeAdmin = () => Response.json(immutableAssetAbsent, { status: 404 });
  await tick();
  assert.equal((await jobFor(file)).lastOutcome, 'active-reference');
  assert.equal((await jobFor(file)).state, 'queued');
  assert.equal(app.storage.deletions.length, 0);
  delete app.storage.beforeAdmin;
  await remove(pending);
  time = (await jobFor(file)).nextAttemptAt.getTime();
  await tick();
  assert.equal((await jobFor(file)).lastOutcome, 'active-reference');
  await deleteMessage(shared);
  time = (await jobFor(file)).nextAttemptAt.getTime();
  await tick();
  assert.equal((await jobFor(file)).state, 'complete');
  assert.ok(await app.Message.exists({ _id: different._id, deletedAt: null }));
  assert.equal(app.storage.deletions.length, 1);
});

test('historical identity, account mismatch and renamed generations are quarantined', async () => {
  const old = await app.Upload.create({
    ownerId: owner._id, publicId: 'relay-chat/historical.txt', resourceType: 'raw', url: 'https://example.invalid/test',
    name: 'historical.txt', mimeType: 'text/plain', size: 1,
  });
  await remove(old);
  const review = await app.AttachmentCleanupJob.findById('pending:' + id(old));
  assert.equal(review.state, 'needsReview');
  assert.equal(review.deliveryType, undefined);
  assert.equal(review.providerAccount, undefined);
  const file = await upload();
  await remove(file);
  await app.AttachmentCleanupJob.updateOne({ _id: id(file) }, { providerAccount: 'other-account' });
  await tick();
  assert.equal((await jobFor(file)).lastOutcome, 'account-unavailable');
  assert.equal(app.storage.admin.length, 0);
  const renamed = await upload();
  await remove(renamed);
  app.storage.assets.get((await jobFor(renamed)).assetId).type = 'upload';
  await tick();
  assert.equal((await jobFor(renamed)).lastOutcome, 'identity-mismatch');
  assert.equal(app.storage.deletions.length, 0);
});

test('an upload accepted before a database failure is recovered from its reservation', async (t) => {
  const fault = t.mock.method(app.Upload, 'create', () => { throw new Error('Synthetic DB failure'); });
  assert.equal((await stage()).status, 502);
  fault.mock.restore();
  const reservation = await soleJob();
  assert.equal(reservation.state, 'reserved');
  assert.equal(await app.Upload.countDocuments(), 0);
  assert.equal(app.storage.assets.size, 1);
  time = reservation.nextAttemptAt.getTime();
  await app.makeCleanup().tick();
  assert.equal((await soleJob()).state, 'complete');
  assert.equal(app.storage.assets.size, 0);
});

test('a lost database commit acknowledgement leaves a valid pending upload protected', async (t) => {
  const startSession = app.mongoose.connection.startSession.bind(app.mongoose.connection);
  t.mock.method(app.mongoose.connection, 'startSession', async (...args) => {
    const session = await startSession(...args);
    const commit = session.commitTransaction.bind(session);
    session.commitTransaction = async () => {
      await commit();
      throw new Error('Synthetic lost commit acknowledgement');
    };
    return session;
  });
  assert.equal((await stage()).status, 502);
  const committed = await soleJob();
  assert.equal(committed.state, 'active');
  assert.equal(await app.Upload.countDocuments({ _id: committed.uploadId, attachedAt: null }), 1);
  time += 10 * minute;
  await tick();
  assert.equal(app.storage.admin.length, 0);
});

test('an uncertain upload commit reconciles its exact durable upload without sending another file', async (t) => {
  const connection = app.mongoose.connection;
  const startSession = connection.startSession.bind(connection);
  t.mock.method(connection, 'startSession', async (...args) => {
    const session = await startSession(...args);
    const commit = session.commitTransaction.bind(session);
    session.commitTransaction = async () => {
      await commit();
      throw Object.assign(new Error('Synthetic lost commit response'), { code: 50 });
    };
    return session;
  });
  const uploaded = await upload();
  const job = await jobFor(uploaded);
  assert.equal(job.state, 'active');
  assert.equal(await app.Upload.countDocuments({ _id: uploaded._id, ownerId: owner._id }), 1);
  assert.equal(app.storage.assets.size, 1);
  assert.equal(app.storage.deletions.length, 0);
});

test('lost upload response and an early provider 404 retain the reservation for delayed acceptance', async () => {
  let accept;
  app.storage.beforeUpload = (event) => { accept = event.accept; };
  assert.equal((await stage()).status, 502);
  const reservation = await soleJob();
  time = reservation.nextAttemptAt.getTime();
  app.storage.beforeAdmin = () => Response.json({ error: { message: 'Resource not found' } }, { status: 404 });
  await tick();
  const waiting = await soleJob();
  assert.equal(waiting.state, 'queued');
  assert.equal(waiting.lastOutcome, 'tag-lookup-unresolved');
  assert.equal(app.storage.deletions.length, 0);
  accept();
  delete app.storage.beforeAdmin;
  time = waiting.nextAttemptAt.getTime();
  await tick();
  assert.equal((await soleJob()).state, 'complete');
  assert.equal(app.storage.deletions.length, 1);
});

test('reservation recovery wins before late upload finalization', async () => {
  const uploaded = Promise.withResolvers();
  app.storage.beforeUpload = ({ asset, accept, callback }) => {
    accept();
    uploaded.resolve(() => callback(null, asset));
  };
  const requestInFlight = stage();
  const finalizeLate = await uploaded.promise;
  const reservation = await soleJob();
  time = reservation.nextAttemptAt.getTime();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.storage.beforeAdmin = async ({ url }) => {
    if (url.pathname.includes('/tags/')) {
      entered.resolve();
      await release.promise;
    }
  };
  const worker = app.makeCleanup();
  const recovery = worker.tick();
  await entered.promise;
  assert.equal((await soleJob()).state, 'leased');
  finalizeLate();
  assert.equal((await requestInFlight).status, 502);
  assert.equal(await app.Upload.countDocuments(), 0);
  release.resolve();
  await recovery;
  assert.equal((await soleJob()).state, 'complete');
});

test('unexpected upload metadata is rejected and never used as a destroy identifier', async () => {
  app.storage.beforeUpload = ({ asset, accept, callback }) => {
    asset.public_id = 'unrelated/asset.txt';
    accept();
    callback(null, asset);
  };
  assert.equal((await stage()).status, 502);
  const reservation = await soleJob();
  time = reservation.nextAttemptAt.getTime();
  await tick();
  assert.equal((await soleJob()).state, 'needsReview');
  assert.equal((await soleJob()).lastOutcome, 'identity-mismatch');
  assert.equal(app.storage.deletions.length, 0);
});

test('a reservation with no defensible provider identity exhausts retries and remains durable', async () => {
  app.storage.beforeUpload = ({ callback }) => callback(new Error('Upload response lost'));
  assert.equal((await stage()).status, 502);
  const worker = app.makeCleanup();
  for (let attempt = 0; attempt < 8; attempt++) {
    const job = await soleJob();
    time = job.nextAttemptAt.getTime();
    await worker.tick();
  }
  const job = await soleJob();
  assert.equal(job.state, 'needsReview');
  assert.equal(job.attempts, 8);
  assert.equal(job.lastOutcome, 'reservation-unresolved');
  assert.equal(app.storage.admin.length, 24);
  assert.equal(app.storage.deletions.length, 0);
});

test('verified absence text from a raw tag lookup cannot complete or destroy a reservation', async () => {
  app.storage.beforeUpload = ({ asset, accept, callback }) => {
    asset.public_id = asset.public_id.replace(/\.txt$/, '');
    asset.resource_type = 'image';
    asset.format = 'png';
    accept();
    callback(new Error('Lost upload acknowledgement'));
  };
  assert.equal((await stage()).status, 502);
  time = (await soleJob()).nextAttemptAt.getTime();
  app.storage.beforeAdmin = ({ url }) => {
    if (url.pathname.includes('/raw/tags/')) {
      return Response.json(immutableAssetAbsent, { status: 404 });
    }
  };
  await tick();
  assert.deepEqual(app.storage.admin.map(({ path }) => path.split('/')[4]), ['image', 'video', 'raw']);
  const job = await soleJob();
  assert.equal(job.state, 'queued');
  assert.equal(job.lastOutcome, 'tag-lookup-unresolved');
  assert.equal(job.assetId, undefined);
  assert.equal(app.storage.assets.size, 1);
  assert.equal(app.storage.deletions.length, 0);
});

for (const [scenario, status, body, outcome] of [
  ['generic 404', 404, '{"error":{"message":"Resource not found"}}', 'asset-absence-unverified'],
  ['malformed JSON', 404, '<html>Not found</html>', 'malformed-response'],
  ['incorrect error structure', 404, '{"error":{"detail":"unexpected"}}', 'malformed-response'],
  ['different top-level structure', 404, JSON.stringify({ ...immutableAssetAbsent, context: {} }), 'asset-absence-unverified'],
  ['different nested structure', 404, JSON.stringify({
    error: { ...immutableAssetAbsent.error, code: 'unexpected' },
  }), 'asset-absence-unverified'],
  ['wrong status', 200, JSON.stringify(immutableAssetAbsent), 'provider-error'],
  ['authentication failure', 401, JSON.stringify(immutableAssetAbsent), 'authentication-failed'],
  ['permission failure', 403, JSON.stringify(immutableAssetAbsent), 'permission-denied'],
]) {
  test(scenario + ' from immutable lookup preserves cleanup intent', async () => {
    const file = await upload();
    await remove(file);
    app.storage.beforeAdmin = () => new Response(body, { status });
    await tick();
    const job = await jobFor(file);
    assert.equal(job.state, 'queued');
    assert.equal(job.lastOutcome, outcome);
    assert.deepEqual(app.storage.admin.map(({ method }) => method), ['GET']);
    assert.ok(app.storage.assets.has(job.assetId));
  });
}

for (const value of [undefined, '.', 123]) {
  test('invalid upload asset ID ' + String(value) + ' leaves a recoverable reservation', async () => {
    app.storage.beforeUpload = ({ asset, accept, callback }) => {
      accept();
      callback(null, { ...asset, asset_id: value });
    };
    assert.equal((await stage()).status, 502);
    assert.equal(await app.Upload.countDocuments(), 0);
    const reservation = await soleJob();
    assert.equal(reservation.state, 'reserved');
    assert.equal(reservation.assetId, undefined);
    time = reservation.nextAttemptAt.getTime();
    await tick();
    assert.equal((await soleJob()).state, 'complete');
    assert.equal(app.storage.deletions.length, 1);
  });
}

test('a finalized upload without an immutable identity is quarantined even with a matching tag', async () => {
  const file = await upload();
  await app.AttachmentCleanupJob.updateOne({ _id: id(file) }, { $unset: { assetId: 1 } });
  await remove(file);
  await tick();
  const job = await jobFor(file);
  assert.equal(job.state, 'needsReview');
  assert.equal(job.lastOutcome, 'missing-immutable-identity');
  assert.equal(app.storage.admin.length, 0);
  assert.equal(app.storage.assets.size, 1);
});

for (const verified of [true, false]) {
  test('empty non-partial delete reconciles with ' + (verified ? 'verified absence' : 'an inconclusive lookup'), async () => {
    const file = await upload();
    const { assetId } = await jobFor(file);
    await remove(file);
    // The asset disappears after the initial lookup and before the delete arrives.
    app.storage.beforeAdmin = ({ options }) => {
      if (options.method === 'DELETE') app.storage.assets.delete(assetId);
    };
    await tick();
    const awaiting = await jobFor(file);
    assert.equal(awaiting.state, 'queued');
    assert.equal(awaiting.lastOutcome, 'verify-absence');
    time = awaiting.nextAttemptAt.getTime();
    app.storage.beforeAdmin = verified ? undefined
      : () => Response.json({ error: { message: 'Resource not found' } }, { status: 404 });
    await tick();
    const reconciled = await jobFor(file);
    assert.equal(reconciled.state, verified ? 'complete' : 'queued');
    assert.equal(reconciled.lastOutcome, verified ? 'asset-absent' : 'asset-absence-unverified');
    assert.deepEqual(app.storage.admin.map(({ method, path }) => [method, path]), [
      ['GET', '/v1_1/relay-test/resources/' + assetId],
      ['DELETE', '/v1_1/relay-test/resources'],
      ['GET', '/v1_1/relay-test/resources/' + assetId],
    ]);
  });
}

for (const [scenario, deletion, status = 200, outcome = 'unknown-response'] of [
  ['partial deletion', ({ assetId }) => ({ ...emptyImmutableDeletion, deleted: { [assetId]: 'deleted' }, partial: true })],
  ['malformed counts', () => ({ ...emptyImmutableDeletion, deleted_counts: [] })],
  ['malformed JSON', () => '<html>Upstream error</html>', 200, 'malformed-response'],
  ['missing counts', () => ({ deleted: {}, partial: false })],
  ['unverified HTTP status', () => emptyImmutableDeletion, 202],
  ['public-ID keyed deletion', (_job, file) => ({ deleted: { [file.publicId]: 'deleted' } })],
  ['another immutable ID', () => ({ deleted: { 'unrelated-asset': 'deleted' } })],
  ['unverified not_found map', ({ assetId }) => ({ deleted: { [assetId]: 'not_found' } })],
  ['absence text from DELETE', () => immutableAssetAbsent, 404],
]) {
  test(scenario + ' cannot complete a cleanup job', async () => {
    const file = await upload();
    const job = await jobFor(file);
    await remove(file);
    app.storage.beforeAdmin = ({ options }) => {
      if (options.method !== 'DELETE') return;
      const body = deletion(job, file);
      return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status });
    };
    await tick();
    const unresolved = await jobFor(file);
    assert.equal(unresolved.state, 'queued');
    assert.equal(unresolved.lastOutcome, outcome);
    assert.ok(app.storage.assets.has(job.assetId));
  });
}

test('a recovered reservation rejects an immutable lookup returning another asset ID', async () => {
  app.storage.beforeUpload = ({ accept, callback }) => {
    accept();
    callback(new Error('Lost upload acknowledgement'));
  };
  assert.equal((await stage()).status, 502);
  time = (await soleJob()).nextAttemptAt.getTime();
  const [assetId, asset] = app.storage.assets.entries().next().value;
  app.storage.beforeAdmin = ({ url }) => {
    if (url.pathname.endsWith('/' + assetId)) return Response.json({ ...asset, asset_id: 'unrelated-asset' });
  };
  await tick();
  const job = await soleJob();
  assert.equal(job.state, 'needsReview');
  assert.equal(job.lastOutcome, 'identity-mismatch');
  assert.equal(job.assetId, assetId);
  assert.equal(app.storage.admin.at(-1).path, '/v1_1/relay-test/resources/' + assetId);
  assert.equal(app.storage.deletions.length, 0);
});

test('failed state writes and expired leases exhaust the interruption budget without starving new work', async (t) => {
  const file = await upload();
  await remove(file);
  const original = app.AttachmentCleanupJob.updateOne.bind(app.AttachmentCleanupJob);
  t.mock.method(app.AttachmentCleanupJob, 'updateOne', async (...args) => {
    if (args[0]._id === id(file) && args[1].$unset?.leaseToken) throw new Error('Synthetic state write failure');
    return original(...args);
  });
  const worker = () => app.makeCleanup({ maxInterruptions: 2, report: () => {} });
  await assert.rejects(worker().tick(), /state write failure/);
  const firstLease = await jobFor(file);
  assert.equal(firstLease.interruptions, 0);
  assert.equal(app.storage.deletions.length, 1);
  time = firstLease.leaseExpiresAt.getTime() - 1;
  const fresh = await upload();
  await remove(fresh);
  time++;
  await worker().tick();
  assert.equal((await jobFor(fresh)).state, 'complete');
  await assert.rejects(worker().tick(), /state write failure/);
  const secondLease = await jobFor(file);
  assert.equal(secondLease.interruptions, 1);
  time = secondLease.leaseExpiresAt.getTime();
  await worker().tick();
  const exhausted = await jobFor(file);
  assert.equal(exhausted.state, 'needsReview');
  assert.equal(exhausted.interruptions, 2);
  assert.equal(exhausted.lastOutcome, 'interrupted-lease');
  assert.equal(exhausted.leaseToken, undefined);
  const calls = app.storage.admin.length;
  await worker().tick();
  assert.equal(app.storage.admin.length, calls);
  assert.equal(app.storage.deletions.filter(({ assetId }) => assetId === exhausted.assetId).length, 1);
});

test('upload finalization wins before a worker can recover its reservation', async (t) => {
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = app.attachmentCleanup.finalize.bind(app.attachmentCleanup);
  t.mock.method(app.attachmentCleanup, 'finalize', async (...args) => {
    const upload = await original(...args);
    committed.resolve(upload);
    await release.promise;
    return upload;
  });
  const requestInFlight = stage();
  const upload = await committed.promise;
  time += 10 * minute;
  await app.makeCleanup().tick();
  release.resolve();
  assert.equal((await requestInFlight).status, 201);
  assert.equal((await jobFor(upload)).state, 'active');
  const content = await fetch(app.base + pendingPath(upload) + '/content', {
    headers: { Authorization: 'Bearer ' + app.tokenFor(owner) },
  });
  assert.equal(content.status, 200);
  assert.equal(await content.text(), 'test bytes');
  assert.equal(app.storage.admin.length, 0);
});

test('an interrupted scheduled worker leaves a lease that a new worker can recover', async () => {
  const file = await upload();
  await remove(file);
  const entered = Promise.withResolvers();
  app.storage.beforeAdmin = ({ options }) => {
    entered.resolve();
    return timeoutUntilAbort(options.signal);
  };
  const worker = app.makeCleanup();
  worker.start();
  await entered.promise;
  const leased = await jobFor(file);
  time = leased.leaseExpiresAt.getTime();
  await worker.stop();
  assert.equal((await jobFor(file)).leaseToken, leased.leaseToken);
  delete app.storage.beforeAdmin;
  await app.makeCleanup().tick();
  const recovered = await jobFor(file);
  assert.equal(recovered.state, 'complete');
  assert.equal(recovered.interruptions, 1);
  assert.equal(app.storage.deletions.length, 1);
});

test('MongoDB retries transaction callbacks without repeating provider operations', async (t) => {
  const uploadCount = app.storage.uploads.length;
  const transient = () => new app.mongoose.mongo.MongoServerError({
    message: 'Synthetic transient transaction error', errorLabels: ['TransientTransactionError'],
  });
  const create = app.Upload.create.bind(app.Upload);
  let finalizations = 0;
  t.mock.method(app.Upload, 'create', async (...args) => {
    const result = await create(...args);
    if (++finalizations === 1) throw transient();
    return result;
  });
  const file = await upload();
  assert.equal(finalizations, 2);
  assert.equal(app.storage.uploads.length, uploadCount + 1);
  assert.equal(await app.Upload.countDocuments(), 1);

  const update = app.AttachmentCleanupJob.updateOne.bind(app.AttachmentCleanupJob);
  let enqueues = 0;
  t.mock.method(app.AttachmentCleanupJob, 'updateOne', async (...args) => {
    const result = await update(...args);
    if (args[1].$set?.state === 'queued' && ++enqueues === 1) throw transient();
    return result;
  });
  await remove(file);
  assert.equal(enqueues, 2);
  assert.equal(app.storage.admin.length, 0);
  await tick();
  assert.equal(app.storage.deletions.length, 1);
});

test('scheduler shutdown aborts an in-flight request and stops claiming work', async () => {
  const file = await upload();
  await remove(file);
  const entered = Promise.withResolvers();
  app.storage.beforeAdmin = ({ options }) => {
    entered.resolve(options.signal);
    return timeoutUntilAbort(options.signal);
  };
  const worker = app.makeCleanup({ intervalMs: 5 });
  worker.start();
  const signal = await entered.promise;
  await worker.stop();
  assert.equal(signal.aborted, true);
  time += 10 * minute;
  await delay(20);
  assert.equal(app.storage.admin.length, 1);
  assert.ok(['queued', 'leased'].includes((await jobFor(file)).state));
});
