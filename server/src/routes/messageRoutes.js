import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { workspaceMutation } from '../utils/workspaceMembership.js';

export function registerRoutes(router, deps) {
  const { mongoose, Message, auth, requireWorkspace, canAccess, audience, safeAsync } = deps;
  router.get('/api/channels/:channelId/messages', auth, requireWorkspace, safeAsync(async (req, res) => {
    if (req.query.before && !mongoose.isValidObjectId(req.query.before)) {
      return res.status(400).json({ message: 'The message cursor is invalid.' });
    }
    const result = await workspaceMutation(deps, req.workspace, req.user._id, async (session) => {
      const conversation = await canAccess(req.params.channelId, req.user._id, req.workspace._id, session);
      if (!conversation) throw new WorkspaceAccessError('CONVERSATION_UNAVAILABLE', 404, 'That conversation is not available.');
      const limit = Math.max(1, Math.min(Number(req.query.limit) || 30, 100));
      const query = { channelId: conversation._id, deletedAt: null };
      if (req.query.before) {
        const cursor = await Message.findOne({ _id: req.query.before, channelId: conversation._id }).select('createdAt').session(session);
        if (cursor) query.$or = [{ createdAt: { $lt: cursor.createdAt } }, { createdAt: cursor.createdAt, _id: { $lt: cursor._id } }];
      }
      const found = await Message.find(query).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).session(session).lean();
      const page = found.slice(0, limit);
      const unread = { channelId: conversation._id, authorId: { $ne: req.user._id }, readBy: { $ne: req.user._id }, deletedAt: null };
      const messageIds = page.map((message) => message._id);
      const readResult = messageIds.length ? await Message.updateMany(
        { ...unread, _id: { $in: messageIds } }, { $addToSet: { readBy: req.user._id } }, { session },
      ) : { modifiedCount: 0 };
      const unreadCount = await Message.countDocuments(unread).session(session);
      return { conversation, page, messageIds, readCount: readResult.modifiedCount, unreadCount,
        nextCursor: found.length > limit && page.length ? String(page.at(-1)._id) : null };
    });
    const { conversation, page, messageIds, readCount, unreadCount, nextCursor } = result;
    if (readCount) await audience.conversation(conversation, 'receipt:read', {
      conversationId: String(conversation._id), userId: String(req.user._id),
      messageIds: messageIds.map(String), readCount, readAt: new Date(),
    }, { actorId: req.user._id });
    return res.json({ messages: page.reverse(), nextCursor, unreadCount });
  }));
}
