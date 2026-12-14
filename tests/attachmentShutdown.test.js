import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createCleanupProvider } from '../server/src/utils/attachmentStorage.js';
import { startRelayHarness } from './helpers/relayHarness.js';

async function start(t, options) {
  for (const key of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']) {
    process.env[key] = 'synthetic-upload-shutdown';
  }
  const app = await startRelayHarness({ protectedAssets: true, ...options });
  t.after(() => app.stop());
  assert.equal((await app.request('/api/auth/signup', {
    method: 'POST',
    body: { name: 'Owner', email: 'upload-shutdown@example.test', password: 'isolated-password' },
  })).status, 201);
  const owner = await app.User.findOne({ email: 'upload-shutdown@example.test' });
  const stage = () => {
    const body = new FormData();
    body.append('file', new Blob(['test bytes'], { type: 'text/plain' }), 'fixture.txt');
    return app.request('/api/uploads', { token: app.tokenFor(owner), method: 'POST', body });
  };
  return { app, stage };
}

test('a real stalled MongoDB insert observes the reservation deadline and majority write concern', { timeout: 20_000 }, async (t) => {
  const { app, stage } = await start(t, { failpoints: true, cleanupOptions: { reservationWriteTimeoutMs: 250 } });
  const db = app.mongoose.connection.db.admin();
  const writes = [];
  const client = app.mongoose.connection.getClient();
  const observe = ({ command }) => {
    if (command.insert === 'attachment_cleanup_jobs') writes.push(command.writeConcern?.w);
  };
  client.on('commandStarted', observe);
  t.after(() => client.off('commandStarted', observe));
  await db.command({
    configureFailPoint: 'failCommand', mode: { times: 1 },
    data: { failCommands: ['insert'], blockConnection: true, blockTimeMS: 3500 },
  });
  const started = performance.now();
  assert.equal((await stage()).status, 502);
  assert.ok(performance.now() - started < 2500, 'HTTP must finish before the blocked database command');
  assert.deepEqual(writes, ['majority']);
  assert.equal(app.storage.uploads.length, 0);
  assert.equal(await app.Upload.countDocuments(), 0);
});

test('shutdown waits for reservation creation and preserves a committed reservation without starting upload', { timeout: 20_000 }, async (t) => {
  const { app, stage } = await start(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const insert = app.AttachmentCleanupJob.insertMany.bind(app.AttachmentCleanupJob);
  t.mock.method(app.AttachmentCleanupJob, 'insertMany', async (...args) => {
    const jobs = await insert(...args);
    entered.resolve();
    await release.promise;
    return jobs;
  });
  const inFlight = stage();
  await entered.promise;
  let drained = false;
  const stopping = app.uploadOperations.stop().then(() => { drained = true; });
  try {
    assert.equal((await stage()).status, 503);
    assert.equal(drained, false);
  } finally {
    release.resolve();
  }
  await stopping;
  assert.equal((await inFlight).status, 502);
  assert.equal((await app.AttachmentCleanupJob.findOne()).state, 'reserved');
  assert.equal(app.storage.uploads.length, 0);
});

test('shutdown cancels an in-flight upload, drains it and leaves remote acceptance recoverable', { timeout: 20_000 }, async (t) => {
  const { app, stage } = await start(t);
  const entered = Promise.withResolvers();
  app.storage.beforeUpload = (event) => entered.resolve(event);
  const inFlight = stage();
  const { accept, asset, callback, options } = await entered.promise;
  const destroyed = t.mock.method(options.agent, 'destroy');
  await app.uploadOperations.stop();
  assert.equal(destroyed.mock.callCount(), 1);
  assert.equal((await inFlight).status, 502);
  assert.equal((await stage()).status, 503);
  const reservation = await app.AttachmentCleanupJob.findOne().lean();
  assert.equal(reservation.state, 'reserved');
  accept();
  callback(null, asset);
  assert.equal(await app.Upload.countDocuments(), 0);
  await app.makeCleanup({ now: () => reservation.nextAttemptAt.getTime() }).tick();
  assert.equal((await app.AttachmentCleanupJob.findById(reservation._id)).state, 'complete');
  assert.equal(app.storage.assets.size, 0);
});

test('shutdown drains an already-started finalization and keeps the committed upload usable', { timeout: 20_000 }, async (t) => {
  const { app, stage } = await start(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const create = app.Upload.create.bind(app.Upload);
  t.mock.method(app.Upload, 'create', async (...args) => {
    const uploads = await create(...args);
    entered.resolve();
    await release.promise;
    return uploads;
  });
  const inFlight = stage();
  await entered.promise;
  let drained = false;
  const stopping = app.uploadOperations.stop().then(() => { drained = true; });
  try {
    assert.equal((await stage()).status, 503);
    assert.equal(drained, false);
    assert.equal(await app.Upload.countDocuments(), 0);
  } finally {
    release.resolve();
  }
  await stopping;
  const result = await inFlight;
  assert.equal(result.status, 201);
  const job = await app.AttachmentCleanupJob.findById(result.body.upload._id);
  assert.equal(job.state, 'active');
  assert.ok(job.assetId);
  assert.equal(await app.Upload.countDocuments(), 1);
});

test('the Admin deadline cancels an incomplete response body on a real loopback connection', { timeout: 5000 }, async (t) => {
  const entered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createServer((_req, res) => {
    res.on('close', closed.resolve);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"asset_id":');
    entered.resolve();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const loopback = 'http://127.0.0.1:' + server.address().port;
  const provider = createCleanupProvider({
    config: () => ({ cloud_name: 'relay-test', api_key: 'synthetic', api_secret: 'synthetic' }),
  }, (url, options) => fetch(new URL(url.pathname, loopback), options), 500);
  const result = provider.byId('synthetic-asset');
  await entered.promise;
  assert.deepEqual(await result, { outcome: 'ambiguous-timeout' });
  await closed.promise;
});
