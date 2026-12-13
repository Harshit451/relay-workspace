import { attachmentDeliveryOptions } from '../utils/attachmentStorage.js';
import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { workspaceMutation } from '../utils/workspaceMembership.js';

export function registerRoutes(router, deps) {
  const { Message, auth, requireWorkspace, canAccess, createMessage, asMessage, audience, cloudinary, text } = deps;
  const error = (res, cause, fallback) => {
    if (cause instanceof WorkspaceAccessError) return res.status(cause.status).json({ message: cause.message, code: cause.code });
    if (cause.code === 'WORKSPACE_TRANSACTIONS_REQUIRED') return res.status(503).json({ message: cause.message, code: cause.code });
    return res.status(400).json({ message: fallback });
  };

  router.post('/api/channels/:channelId/messages', auth, requireWorkspace, async (req, res) => {
    try {
      const result = await createMessage(req.workspace, req.params.channelId, req.user, req.body.body, req.body.replyToId, req.body.attachments, req.body.clientMessageId);
      const message = asMessage(result.message);
      await audience.conversation(result.conversation, 'message:new', message, { actorId: req.user._id, personal: true });
      return res.status(201).json({ message });
    } catch (cause) {
      return error(res, cause, cause.message || 'We could not send that message.');
    }
  });

  const mutate = (change, fallback, { deleteFiles = false } = {}) => async (req, res) => {
    try {
      const { conversation, message } = await workspaceMutation(deps, req.workspace, req.user._id, async (session) => {
        const message = await Message.findById(req.params.messageId).session(session);
        if (!message || (!deleteFiles && message.deletedAt)) throw new WorkspaceAccessError('MESSAGE_UNAVAILABLE', 404, 'That message is not available.');
        const conversation = await canAccess(message.channelId, req.user._id, req.workspace._id, session);
        if (!conversation) throw new WorkspaceAccessError('CONVERSATION_UNAVAILABLE', deleteFiles ? 403 : 404, 'That conversation is not available.');
        change(req, message, conversation);
        await message.save({ session });
        return { conversation, message };
      });
      if (deleteFiles) {
        await Promise.all(message.attachments.filter(({ publicId }) => publicId)
          .map((file) => cloudinary.uploader.destroy(file.publicId, attachmentDeliveryOptions(file)).catch(() => null)));
      }
      const value = asMessage(message);
      await audience.conversation(conversation, 'message:updated', value, { actorId: req.user._id });
      return res.json({ message: value });
    } catch (cause) {
      return error(res, cause, fallback);
    }
  };

  router.patch('/api/messages/:messageId', auth, requireWorkspace, mutate((req, message) => {
    if (String(message.authorId) !== String(req.user._id)) throw new WorkspaceAccessError('MESSAGE_UNAVAILABLE', 404, 'That message is not available to edit.');
    message.body = text(req.body.body, 'Message', 2000);
    message.editedAt = new Date();
  }, 'We could not edit that message.'));

  router.delete('/api/messages/:messageId', auth, requireWorkspace, mutate((req, message, conversation) => {
    const admin = conversation.adminIds.some((id) => String(id) === String(req.user._id));
    if (String(message.authorId) !== String(req.user._id) && !admin) throw new WorkspaceAccessError('MESSAGE_FORBIDDEN', 403, 'You cannot delete that message.');
    message.body = '';
    message.deletedAt = new Date();
  }, 'We could not delete that message.', { deleteFiles: true }));

  router.post('/api/messages/:messageId/reactions', auth, requireWorkspace, mutate((req, message) => {
    const emoji = text(req.body.emoji, 'Reaction', 16);
    const same = (item) => item.emoji === emoji && String(item.userId) === String(req.user._id);
    const reacted = message.reactions.some(same);
    message.reactions = message.reactions.filter((item) => !same(item));
    if (!reacted) message.reactions.push({ emoji, userId: req.user._id });
  }, 'We could not update that reaction.'));

  router.patch('/api/messages/:messageId/pin', auth, requireWorkspace, mutate((_req, message) => {
    message.pinnedAt = message.pinnedAt ? null : new Date();
  }, 'We could not update that pin.'));
}
