export const createMessageController = ({ mongoose, Message, Upload, User, Notification, audience }) => async (conversation, user, body, replyToId = null, attachmentIds = [], clientMessageId = '') => {
  const clientId = String(clientMessageId || '').slice(0, 100);
  if (clientId) {
    const previous = await Message.findOne({ channelId: conversation._id, authorId: user._id, clientMessageId: clientId });
    if (previous) return previous;
  }
  if (replyToId) {
    if (!mongoose.isValidObjectId(replyToId) || !await Message.exists({ _id: replyToId, channelId: conversation._id, deletedAt: null })) {
      throw new Error('The reply target is not available in this conversation.');
    }
  }
  const ids = Array.isArray(attachmentIds) ? attachmentIds : [];
  if (ids.length > 5 || !ids.every(mongoose.isObjectIdOrHexString)) throw new Error('Choose up to five valid attachments.');
  const messageBody = String(body || '').trim();
  if (messageBody.length > 2000) throw new Error('Message is too long.');
  if (!messageBody && !ids.length) throw new Error('Add a message or an attachment.');
  const pending = { _id: { $in: ids }, ownerId: user._id, attachedAt: null };
  const clientFilter = { channelId: conversation._id, authorId: user._id, clientMessageId: clientId };
  const persist = async (session) => {
    if (clientId && session) {
      const previous = await Message.findOne(clientFilter).session(session);
      if (previous) return { message: previous, created: false };
    }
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
    return { message, created: true };
  };
  let result;
  try {
    result = ids.length ? await mongoose.connection.transaction(persist) : await persist(null);
  } catch (error) {
    if (error.code === 11000 && clientId) {
      const existing = await Message.findOne(clientFilter);
      if (existing) return existing;
    }
    throw error;
  }
  const { message, created } = result;
  if (!created) return message;
  conversation.lastMessageAt = message.createdAt;
  await conversation.save();
  const messageText = String(body || '');
  const mentionedEmails = new Set([...messageText.matchAll(/@([\w.+-]+@[\w.-]+\.\w+)/g)].map((match) => match[1].toLowerCase()));
  const recipientFilters = [];
  if (conversation.type !== 'channel') recipientFilters.push({ presence: { $ne: 'online' } });
  if (mentionedEmails.size) recipientFilters.push({ email: { $in: [...mentionedEmails] } });
  if (recipientFilters.length) {
    try {
      const { recipients } = await audience.conversationMembers(conversation);
      if (recipients.delete(String(user._id)) && recipients.size) {
        const people = await User.find({ _id: { $in: [...recipients] }, $or: recipientFilters }).select('_id email').lean();
        if (people.length) {
          const notifications = await Notification.insertMany(people.map((person) => ({
            userId: person._id,
            workspaceId: conversation.workspaceId,
            conversationId: conversation._id,
            messageId: message._id,
            sourceType: mentionedEmails.has(person.email) ? 'mention' : 'message',
            title: mentionedEmails.has(person.email)
              ? 'You were mentioned by ' + user.name
              : 'New message from ' + user.name,
            body: messageText.slice(0, 500),
          })));
          await audience.notifications(conversation, message._id, notifications, user._id);
        }
      }
    } catch (error) {
      console.error('Message notification skipped', error.name);
    }
  }
  return message;
};
