import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';

export function registerSocketHandlers({ io, authenticateAccount, resolveWorkspace, User, asUser, userRoom, room, workspaceRoom, audience, canAccess, createMessage, asMessage, mongoose, Message }) {
  io.use(async (socket, next) => {
    try {
      const user = await authenticateAccount(socket.handshake.auth?.token);
      if (!user) {
        return next(Object.assign(new Error('Authentication required.'), { data: { code: 'AUTH_REQUIRED' } }));
      }
      const workspace = await resolveWorkspace(user, socket.handshake.auth?.workspaceId);
      socket.data.user = user;
      socket.data.workspaceId = workspace._id;
      return next();
    } catch (error) {
      if (error instanceof WorkspaceAccessError) {
        return next(Object.assign(new Error(error.message), { data: { code: error.code } }));
      }
      console.error('Socket authentication failed', error);
      return next(Object.assign(new Error('The server could not complete that request.'), { data: { code: 'SERVER_ERROR' } }));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    const id = String(user._id);
    const activeWorkspaceId = socket.data.workspaceId;
    socket.join(userRoom(id));
    socket.join(workspaceRoom(activeWorkspaceId));

    const withConversation = (handler) => async (payload, callback) => {
      const ack = typeof callback === 'function' ? callback : () => {};
      try {
        await resolveWorkspace(user, String(activeWorkspaceId));
        const conversation = await canAccess(payload?.conversationId, user._id, activeWorkspaceId);
        if (!conversation) return ack({ ok: false, message: 'That conversation is not available.' });
        await handler(payload, conversation, ack);
      } catch (error) {
        if (error instanceof WorkspaceAccessError) {
          return ack({ ok: false, code: error.code, message: error.message });
        }
        console.error('Socket operation failed', error);
        return ack({ ok: false, code: 'SERVER_ERROR', message: 'The server could not complete that request.' });
      }
    };

    socket.on('conversation:join', withConversation(async (_payload, conversation, ack) => {
      await socket.join(room(conversation._id));
      return ack({ ok: true });
    }));
    socket.on('conversation:leave', (payload) => {
      if (typeof payload?.conversationId === 'string') socket.leave(room(payload.conversationId));
    });
    socket.on('message:send', withConversation(async (payload, conversation, ack) => {
      try {
        const message = asMessage(await createMessage(conversation, user, payload.body, payload.replyToId, payload.attachments, payload.clientMessageId));
        await audience.conversation(conversation, 'message:new', message, { actorId: id, personal: true });
        return ack({ ok: true, message });
      } catch (error) {
        return ack({ ok: false, message: error.message || 'Message could not be sent.' });
      }
    }));
    socket.on('message:typing', withConversation(async (payload, conversation) => {
      if (!socket.rooms.has(room(conversation._id))) return;
      await audience.conversation(conversation, 'user:typing', {
        conversationId: String(conversation._id), user: asUser(user), active: Boolean(payload.active),
      }, { actorId: id, excludeSocketId: socket.id });
    }));
    socket.on('message:read', withConversation(async (payload, conversation) => {
      const messageIds = Array.isArray(payload.messageIds) ? payload.messageIds.slice(0, 100).filter(mongoose.isValidObjectId) : [];
      if (!messageIds.length) return;
      const result = await Message.updateMany(
        { _id: { $in: messageIds }, channelId: conversation._id, authorId: { $ne: user._id }, readBy: { $ne: user._id }, deletedAt: null },
        { $addToSet: { readBy: user._id } },
      );
      await audience.conversation(conversation, 'receipt:read', {
        conversationId: String(conversation._id), userId: id,
        messageIds: messageIds.map(String), readCount: result.modifiedCount, readAt: new Date(),
      }, { actorId: id });
    }));

    const online = User.updateOne({ _id: user._id }, { $set: { presence: 'online' } })
      .then(() => {
        if (socket.connected) return audience.workspace(activeWorkspaceId, 'presence:update', { ...asUser(user), presence: 'online' }, { subjectId: id });
      })
      .catch((error) => console.error('Socket presence update failed', error));
    socket.on('disconnect', async () => {
      try {
        await online;
        if ((await io.in(userRoom(id)).allSockets()).size) return;
        const lastSeenAt = new Date();
        await User.updateOne({ _id: user._id }, { $set: { presence: 'offline', lastSeenAt } });
        await audience.workspace(activeWorkspaceId, 'presence:update', { ...asUser(user), presence: 'offline', lastSeenAt }, { subjectId: id });
      } catch (error) {
        if (!(error instanceof WorkspaceAccessError)) console.error('Socket presence update failed', error);
      }
    });
  });
}
