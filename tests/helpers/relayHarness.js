import { createSocketAudience } from '../../server/src/socket/audience.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import net from 'node:net';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { io as clientSocket } from 'socket.io-client';
import * as models from '../../server/src/models/index.js';
import { createApiRouter } from '../../server/src/routes/apiRoutes.js';
import { createUploadOperations } from '../../server/src/routes/uploadRoutes.js';
import { createAccountAuthenticator, createAuthMiddleware } from '../../server/src/middleware/authMiddleware.js';
import { createWorkspaceMiddleware, createWorkspaceResolver } from '../../server/src/middleware/workspaceAuthorization.js';
import { createConversationAccess } from '../../server/src/middleware/conversationAccess.js';
import { createMessageController } from '../../server/src/controllers/messageController.js';
import { registerSocketHandlers } from '../../server/src/socket/index.js';
import { seedStarterChannels } from '../../server/src/utils/seed.js';
import { uploadFile } from '../../server/src/middleware/uploadMiddleware.js';
import { handleError } from '../../server/src/middleware/errorHandler.js';
import { WorkspaceAccessError } from '../../server/src/middleware/workspaceAuthorization.js';
import { createCleanupProvider, createProtectedAssetStore } from '../../server/src/utils/attachmentStorage.js';
import { createAttachmentCleanup } from '../../server/src/utils/attachmentCleanup.js';
import { databaseTransportLimits } from '../../server/src/utils/databaseDeadline.js';
import { v2 as cloudinarySdk } from 'cloudinary';

const loopback = '127.0.0.1';
export const immutableAssetAbsent = { error: { message: 'Resource not found - Resource not found' } };
export const emptyImmutableDeletion = { deleted: {}, deleted_counts: {}, partial: false };

const listen = async (server) => {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  const address = server.address();
  assert.equal(address.address, loopback);
  return address.port;
};
const close = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

async function startMongo({ transactions, failpoints }) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(path.join(parent, 'relay-test-'));
  const checked = await realpath(directory);
  assert.equal(path.dirname(checked), parent);
  assert(path.basename(checked).startsWith('relay-test-'));

  const reservation = net.createServer();
  const port = await listen(reservation);
  await close(reservation);

  const binary = process.env.RELAY_TEST_MONGOD || 'mongod';
  const replicaSet = 'relay_test_' + randomUUID().replaceAll('-', '');
  const args = ['--bind_ip', loopback, '--port', String(port), '--dbpath', checked];
  if (transactions) args.push('--replSet', replicaSet);
  if (failpoints) args.push('--setParameter', 'enableTestCommands=1');
  const child = spawn(binary, args, {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logs = '';
  let launchError;
  child.on('error', (error) => { launchError = error; });
  const exited = new Promise((resolve) => child.once('close', resolve));
  child.stdout.on('data', (chunk) => { logs = (logs + chunk.toString()).slice(-10000); });
  child.stderr.on('data', (chunk) => { logs = (logs + chunk.toString()).slice(-10000); });

  const host = loopback + ':' + port;
  const uri = 'mongodb://' + host + '/?directConnection=true';
  let client;
  let verified = false;
  const stop = async () => {
    if (verified && child.exitCode === null) {
      try {
        const status = await client.db('admin').command({ serverStatus: 1 });
        if (status.pid === child.pid) await client.db('admin').command({ shutdown: 1 });
      } catch {
        // MongoDB closes connection sockets during its normal shutdown.
      }
    }
    await client?.close();
    if (child.pid && child.exitCode === null &&
        !await Promise.race([exited.then(() => true), delay(2000, false, { ref: false })])) child.kill();
    await exited;
    assert.equal(await realpath(directory), checked);
    await rm(checked, { recursive: true, force: true, maxRetries: 3 });
  };

  try {
    for (let attempt = 0; attempt < 35; attempt++) {
      if (launchError || child.exitCode !== null) throw launchError || new Error('Local mongod exited:\n' + logs);
      try {
        client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 350, connectTimeoutMS: 350 });
        await client.connect();
        const status = await client.db('admin').command({ serverStatus: 1 });
        assert.equal(status.pid, child.pid, 'The reserved port belongs to another process');
        verified = true;
        if (!transactions) return { uri, stop };
        await client.db('admin').command({ replSetInitiate: { _id: replicaSet, members: [{ _id: 0, host }] } });
        for (let election = 0; election < 200; election++) {
          const hello = await client.db('admin').command({ hello: 1 });
          if (hello.isWritablePrimary && hello.setName === replicaSet) {
            return { uri: uri + '&replicaSet=' + replicaSet, stop };
          }
          await delay(100);
        }
        throw new assert.AssertionError({ message: 'Synthetic replica set did not elect a primary.' });
      } catch (error) {
        if (verified) throw error;
        await client?.close();
        if (error instanceof assert.AssertionError) throw error;
        if (attempt === 34) throw new Error('Local mongod did not start: ' + error.message, { cause: error });
        await delay(100);
      }
    }
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function startRelayHarness({ transactions = true, protectedAssets = false, cleanupOptions, providerTimeout, uploadTimeout, failpoints = false } = {}) {
  assert.equal(mongoose.connection.readyState, 0);
  const mongo = await startMongo({ transactions, failpoints });
  const secret = 'isolated-relay-test-' + randomUUID();
  const errors = [];
  const clients = new Set();
  const dbName = 'relay_test_' + randomUUID().replaceAll('-', '');
  let server;
  let io;
  let attachmentCleanup;
  const uploadOperations = createUploadOperations();
  const stop = async () => {
    await Promise.all([attachmentCleanup?.stop(), uploadOperations.stop()]);
    for (const socket of clients) socket.disconnect();
    if (io) await new Promise((resolve) => io.close(resolve));
    else if (server?.listening) await close(server);
    try { await mongoose.disconnect(); }
    finally { await mongo.stop(); }
  };
  try {
    await mongoose.connect(mongo.uri, { ...databaseTransportLimits, dbName, serverSelectionTimeoutMS: 1500, monitorCommands: failpoints });
    assert.equal(mongoose.connection.host, loopback);
    assert.equal(mongoose.connection.name, dbName);
    await Promise.all(Object.values(models).map((model) => model.init()));

    const app = express();
    app.use(express.json());
    server = createServer(app);
    io = new Server(server);
    const authenticateAccount = createAccountAuthenticator({ jwt, secret, User: models.User });
    const resolveWorkspace = createWorkspaceResolver(models.Workspace);
    const auth = createAuthMiddleware(authenticateAccount);
    const requireWorkspace = createWorkspaceMiddleware(resolveWorkspace);
    const canAccess = createConversationAccess({ mongoose, Conversation: models.Conversation });
    const room = (id) => 'conversation:' + id;
    const userRoom = (id) => 'user:' + id;
    const workspaceRoom = (id) => 'workspace:' + id;
    const audience = createSocketAudience({ io, ...models, room, userRoom, workspaceRoom });
    const asUser = (user) => ({
      id: String(user._id), name: user.name, email: user.email, initials: user.initials,
      workspaceId: String(user.workspaceId || ''), workspaceName: user.workspaceName || 'My workspace',
      avatarColor: user.avatarColor, avatarUrl: user.avatarUrl || '', status: user.status || 'Available',
      presence: user.presence || 'offline', lastSeenAt: user.lastSeenAt || null,
    });
    const asMessage = (message) => ({
      ...message.toObject(), _id: String(message._id), authorId: String(message.authorId), channelId: String(message.channelId),
    });
    const blobs = new Map();
    const assets = new Map();
    const storage = { downloads: [], uploads: [], deletions: [], admin: [], assets, failure: null };
    const cloudinary = {
      config: () => ({ cloud_name: 'relay-test', api_key: 'synthetic-key', api_secret: 'synthetic-key' }),
      utils: { private_download_url(publicId, format, options) {
        if (storage.failure === 'url') return 'http://127.0.0.1:9/';
        return cloudinarySdk.utils.private_download_url(publicId, format, {
          ...options, api_key: 'synthetic-key', api_secret: 'synthetic-signing-secret',
        });
      } },
      uploader: {
        upload_stream(options, callback) {
          return { end: (buffer) => {
            storage.uploads.push(options);
            const isImage = buffer[0] === 137 || !protectedAssets;
            const publicId = isImage ? options.public_id : options.public_id + '.' + options.filename.split('.').at(-1);
            const asset = {
              secure_url: 'https://example.invalid/must-not-be-disclosed',
              asset_id: randomUUID(), tags: options.tags,
              public_id: publicId, resource_type: isImage ? 'image' : 'raw',
              type: storage.failure === 'public' ? 'upload' : 'authenticated', format: isImage ? 'png' : undefined,
            };
            const accept = () => {
              blobs.set(asset.public_id, buffer);
              assets.set(asset.asset_id, asset);
            };
            if (storage.beforeUpload) return storage.beforeUpload({ asset, accept, callback, options });
            accept();
            callback(null, asset);
          } };
        },
      },
    };
    const protectedStore = createProtectedAssetStore(cloudinary, async (url, options) => {
      storage.downloads.push({ url, options });
      if (storage.beforeDownload) await storage.beforeDownload(options.signal);
      if (storage.failure === 'provider') return new Response(null, { status: 502 });
      if (storage.failure === 'redirect') return Response.redirect('http://127.0.0.1:9/');
      if (storage.failure === 'oversize') return new Response('bytes', { headers: { 'content-length': '10485761' } });
      const data = blobs.get(url.searchParams.get('public_id'));
      return data ? new Response(data) : new Response(null, { status: 404 });
    }, uploadTimeout);
    // Keep the synthetic URL regression fixture while exercising the same reservation pipeline.
    const assetStore = protectedAssets ? protectedStore : {
      async upload(file, reservation, signal) {
        return { ...await protectedStore.upload(file, reservation, signal), url: 'https://example.invalid/synthetic-file' };
      },
    };
    const provider = createCleanupProvider(cloudinary, async (url, options) => {
      assert.equal(url.origin, 'https://api.cloudinary.com');
      const parts = url.pathname.split('/');
      assert.equal(parts[2], 'relay-test');
      assert.equal(parts[3], 'resources');
      storage.admin.push({ path: url.pathname, method: options.method });
      const respond = () => {
        if (options.method === 'DELETE') {
          const assetId = options.body.get('asset_ids[]');
          const asset = assets.get(assetId);
          if (!asset) return Response.json(emptyImmutableDeletion);
          assets.delete(assetId);
          blobs.delete(asset.public_id);
          storage.deletions.push({ assetId, publicId: asset.public_id, options: { type: asset.type, resource_type: asset.resource_type } });
          return Response.json({
            deleted: { [assetId]: 'deleted' }, deleted_counts: { [assetId]: { original: 1, derived: 0 } }, partial: false,
          });
        }
        if (parts[5] === 'tags') {
          return Response.json({ resources: [...assets.values()].filter((asset) =>
            asset.resource_type === parts[4] && asset.tags.includes(parts[6])) });
        }
        assert.equal(parts.length, 5);
        const asset = assets.get(decodeURIComponent(parts[4]));
        return asset ? Response.json(asset) : Response.json(immutableAssetAbsent, { status: 404 });
      };
      const injected = await storage.beforeAdmin?.({ url, options, respond });
      return injected || respond();
    }, providerTimeout);
    const makeCleanup = (options = {}) => createAttachmentCleanup({ ...models, mongoose, provider }, { ...cleanupOptions, ...options });
    attachmentCleanup = makeCleanup();
    const text = (value, name, limit) => {
      const result = String(value || '').trim();
      if (!result || result.length > limit) throw new Error(name + ' is invalid.');
      return result;
    };
    const deps = {
      ...models, io, mongoose, bcrypt, jwt, secret, authenticateAccount, resolveWorkspace, auth, requireWorkspace, canAccess,
      room, userRoom, workspaceRoom, audience, asUser, asMessage, assetStore, attachmentCleanup, uploadFile, uploadOperations, seedStarterChannels, text,
      email: (value) => String(value || '').trim().toLowerCase(),
      initials: (name) => name.slice(0, 2).toUpperCase(), colors: ['#123456'],
      safeAsync: (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next),
    };
    deps.createMessage = createMessageController(deps);
    app.use(createApiRouter({ express, ...deps }));
    app.use((error, req, res, next) => {
      errors.push(error);
      if (error instanceof WorkspaceAccessError || error.code === 'WORKSPACE_TRANSACTIONS_REQUIRED') return handleError(error, req, res, next);
      res.status(500).json({ message: 'The server could not complete that request.' });
    });
    registerSocketHandlers(deps);
    const port = await listen(server);
    const base = 'http://' + loopback + ':' + port;
    const tokenFor = (user) => jwt.sign({ sub: String(user._id) }, secret);

    return {
      ...models, app, io, errors, base, tokenFor, stop, mongoose, storage, attachmentCleanup, makeCleanup, uploadOperations,
      async request(url, { token, workspaceId, method = 'GET', body } = {}) {
        const headers = {};
        if (token !== undefined) headers.Authorization = 'Bearer ' + token;
        if (workspaceId !== undefined) headers['X-Workspace-Id'] = workspaceId;
        if (body && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
        const response = await fetch(base + url, {
          method, headers, body: body instanceof FormData ? body : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      },
      socket(auth) {
        const socket = clientSocket(base, { autoConnect: false, forceNew: true, reconnection: false, auth });
        clients.add(socket);
        return socket;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function connectSocket(socket) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      socket.off('connect', connected);
      socket.off('connect_error', failed);
    }
    function connected() { cleanup(); resolve(socket); }
    function failed(error) { cleanup(); reject(error); }
    const timer = setTimeout(() => failed(new Error('Socket connect timeout')), 3000);
    socket.once('connect', connected);
    socket.once('connect_error', failed);
    socket.connect();
  });
}
