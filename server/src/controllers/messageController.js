import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { workspaceMutation } from '../utils/workspaceMembership.js';
import { transactionWriteOptions } from '../utils/databaseDeadline.js';

export const createMessageController = (deps) => async (workspace, conversationId, user, body, replyToId = null, attachmentIds = [], clientMessageId = '') => {
  const { mongoose, Message, Upload, User, Notification, audience, canAccess } = deps;
  const clientId = String(clientMessageId || '').slice(0, 100);
  const result = await workspaceMutation(deps, workspace, user._id, async (session, current) => {
    const conversation = await canAccess(conversationId, user._id, workspace._id, session);
    if (!conversation) throw new WorkspaceAccessError('CONVERSATION_UNAVAILABLE', 404, 'That conversation is not available.');
    if (clientId) {
      const previous = await Message.findOne({ channelId: conversation._id, authorId: user._id, clientMessageId: clientId }).session(session);
      if (previous) return { conversation, message: previous, notifications: [] };
    }
    if (replyToId && (!mongoose.isValidObjectId(replyToId) ||
        !await Message.exists({ _id: replyToId, channelId: conversation._id, deletedAt: null }).session(session))) {
      throw new Error('The reply target is not available in this conversation.');
    }
    const ids = Array.isArray(attachmentIds) ? attachmentIds : [];
    if (ids.length > 5 || !ids.every(mongoose.isObjectIdOrHexString)) throw new Error('Choose up to five valid attachments.');
    const messageBody = String(body || '').trim();
    if (messageBody.length > 2000) throw new Error('Message is too long.');
    if (!messageBody && !ids.length) throw new Error('Add a message or an attachment.');

    const pending = { _id: { $in: ids }, ownerId: user._id, attachedAt: null };
    const owned = ids.length ? await Upload.find(pending).session(session) : [];
    if (owned.length !== ids.length) throw new Error('One or more attachments are no longer available.');
    const attachments = owned.map(({ _id, url, deliveryType, publicId, resourceType, format, name, mimeType, size }) => ({
      uploadId: _id, url, deliveryType, publicId, resourceType, format, name, mimeType, size,
    }));
    const [message] = await Message.create([{
      channelId: conversation._id, authorId: user._id, authorName: user.name,
      authorInitials: user.initials, avatarColor: user.avatarColor,
      body: messageBody, attachments, ...(clientId ? { clientMessageId: clientId } : {}),
      replyToId: replyToId || null, readBy: [user._id],
    }], { session });
    if (ids.length) {
      const claimed = await Upload.updateMany(pending, { $set: { attachedAt: message.createdAt } }, { session });
      if (claimed.modifiedCount !== ids.length) throw new Error('One or more attachments are no longer available.');
    }
    conversation.lastMessageAt = message.createdAt;
    await conversation.save({ session });

    const messageText = String(body || '');
    const mentionedEmails = new Set([...messageText.matchAll(/@([\w.+-]+@[\w.-]+\.\w+)/g)].map((match) => match[1].toLowerCase()));
    const filters = [];
    if (conversation.type !== 'channel') filters.push({ presence: { $ne: 'online' } });
    if (mentionedEmails.size) filters.push({ email: { $in: [...mentionedEmails] } });
    if (!filters.length) return { conversation, message, notifications: [] };
    const participants = new Set(conversation.memberIds.map(String));
    const recipients = current.members.map((member) => member.userId).filter((id) =>
      String(id) !== String(user._id) && (conversation.type === 'channel' || participants.has(String(id))));
    const people = await User.find({ _id: { $in: recipients }, $or: filters }).select('_id email').session(session).lean();
    const notifications = await Notification.insertMany(people.map((person) => {
      const mention = mentionedEmails.has(person.email);
      return {
        userId: person._id, workspaceId: workspace._id, conversationId: conversation._id, messageId: message._id,
        sourceType: mention ? 'mention' : 'message',
        title: (mention ? 'You were mentioned by ' : 'New message from ') + user.name, body: messageText.slice(0, 500),
      };
    }), transactionWriteOptions(session));
    return { conversation, message, notifications };
  });
  if (result.notifications.length) await audience.notifications(result.conversation, result.message._id, result.notifications, user._id);
  return result;
};
