import './config/env.js';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { stopMembershipTransactions } from './utils/workspaceMembership.js';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { AttachmentCleanupJob, Conversation, Invite, MembershipDecision, Message, Notification, Upload, User, Workspace } from './models/index.js';
import { connectDatabase } from './config/db.js';
import { configureCloudinary, cloudinary } from './config/cloudinary.js';
import { createApiRouter } from './routes/apiRoutes.js';
import { createUploadOperations } from './routes/uploadRoutes.js';
import { registerSocketHandlers } from './socket/index.js';
import { createSocketAudience } from './socket/audience.js';
import { initializeStartup } from './utils/startup.js';
import { createAccountAuthenticator, createAuthMiddleware } from './middleware/authMiddleware.js';
import { createWorkspaceMiddleware, createWorkspaceResolver } from './middleware/workspaceAuthorization.js';
import { handleError } from './middleware/errorHandler.js';
import { createConversationAccess } from './middleware/conversationAccess.js';
import { createMessageController } from './controllers/messageController.js';
import { uploadFile } from './middleware/uploadMiddleware.js';
import { createCleanupProvider, createProtectedAssetStore } from './utils/attachmentStorage.js';
import { createAttachmentCleanup } from './utils/attachmentCleanup.js';

const app = express();
const server = createServer(app);
const port = Number(process.env.PORT || 4000);
const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB_NAME || 'relay_workspace';
const secret = process.env.JWT_SECRET;
const allowedOrigins = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  ...(process.env.CLIENT_ORIGIN || '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);
if (!uri || uri.includes('YOUR_') || !secret || secret.includes('replace-with')) {
  console.error('Set MONGODB_URI and a private JWT_SECRET before starting the server.');
  process.exit(1);
}
const corsOptions = {
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by the API.'));
  },
  credentials: true,
};
app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));
const io = new Server(server, { cors: corsOptions });
configureCloudinary();
const assetStore = createProtectedAssetStore(cloudinary);
const attachmentCleanup = createAttachmentCleanup({ mongoose, AttachmentCleanupJob, Upload, Message, provider: createCleanupProvider(cloudinary) });
const uploadOperations = createUploadOperations();
const colors = ['#79b8a2', '#e8a15b', '#7f9cf5', '#d77bb2', '#6a9fe8', '#c1a46f'];
const room = (id) => 'conversation:' + String(id);
const userRoom = (id) => 'user:' + String(id);
const workspaceRoom = (id) => 'workspace:' + String(id);
const audience = createSocketAudience({ io, Workspace, Conversation, room, userRoom, workspaceRoom });
const email = (value) => String(value || '').trim().toLowerCase();
const initials = (name) => String(name || 'User').trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'U';
const asUser = (user) => ({
  id: String(user._id), name: user.name, email: user.email, initials: user.initials,
  workspaceId: String(user.workspaceId || ''), workspaceName: user.workspaceName || 'My workspace',
  avatarColor: user.avatarColor, avatarUrl: user.avatarUrl || '',
  status: user.status || 'Available', presence: user.presence || 'offline',
  lastSeenAt: user.lastSeenAt || null,
});
const asMessage = (value) => {
  const message = value.toObject ? value.toObject() : value;
  return { ...message, _id: String(message._id), channelId: String(message.channelId), authorId: String(message.authorId) };
};
const text = (value, label, max) => {
  const result = String(value || '').trim();
  if (!result || result.length > max) throw new Error(label + ' is invalid.');
  return result;
};
const safeAsync = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const canAccess = createConversationAccess({ mongoose, Conversation });
const createMessage = createMessageController({ mongoose, Workspace, Message, Upload, User, Notification, audience, canAccess });
const authenticateAccount = createAccountAuthenticator({ jwt, secret, User });
const auth = createAuthMiddleware(authenticateAccount);
const resolveWorkspace = createWorkspaceResolver(Workspace);
const requireWorkspace = createWorkspaceMiddleware(resolveWorkspace);

app.use(createApiRouter({ express, mongoose, bcrypt, jwt, secret, User, Workspace, Conversation, Message, Notification, Invite, Upload, MembershipDecision, asUser, asMessage, text, email, initials, colors, auth, resolveWorkspace, requireWorkspace, safeAsync, canAccess, createMessage, audience, assetStore, attachmentCleanup, uploadFile, uploadOperations }));

app.use(handleError);

registerSocketHandlers({ io, authenticateAccount, resolveWorkspace, User, Workspace, asUser, userRoom, room, workspaceRoom, audience, canAccess, createMessage, asMessage, mongoose, Message });

let shuttingDown = false;
const start = async () => {
  await connectDatabase({ uri, dbName });
  await Promise.all([User.init(), Workspace.init(), Conversation.init(), Invite.init(), MembershipDecision.init()]);
  await Promise.all([AttachmentCleanupJob.init(), Upload.init(), Message.init()]);
  await initializeStartup({ User });
  if (!shuttingDown) {
    server.listen(port, '0.0.0.0', () => {
      if (shuttingDown) return;
      attachmentCleanup.start();
      console.log('API and Socket.IO listening on port ' + port);
    });
  }
};
start().catch((error) => {
  if (shuttingDown) return;
  console.error('server startup failed', error);
  process.exit(1);
});
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const drainUploads = uploadOperations.stop();
  const drainTransactions = stopMembershipTransactions();
  const closeHttp = io.close();
  const drainDeadline = setTimeout(() => server.closeAllConnections(), 10_000);
  drainDeadline.unref();
  const drained = await Promise.allSettled([attachmentCleanup.stop(), drainUploads, drainTransactions, closeHttp]);
  clearTimeout(drainDeadline);
  await mongoose.disconnect();
  if (drained.some(({ status }) => status === 'rejected')) throw new Error('Server drain failed');
  process.exit(0);
};
const handleShutdown = () => shutdown().catch(() => {
  console.error('Server shutdown failed');
  process.exit(1);
});
process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);

