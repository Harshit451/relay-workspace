import { visibleConversationAudience } from '../middleware/conversationAccess.js';

export function createNotificationAccess({ Notification, Workspace, Conversation }) {
  const pipeline = (userId, unread = false) => [
    { $match: { userId, ...(unread ? { read: false } : {}) } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $lookup: {
      from: Workspace.collection.name, localField: 'workspaceId', foreignField: '_id',
      pipeline: [{ $match: { 'members.userId': userId } }, { $project: { _id: 1 } }], as: 'workspaceAccess',
    } },
    { $lookup: {
      from: Conversation.collection.name, localField: 'conversationId', foreignField: '_id',
      let: { sourceWorkspace: '$workspaceId' },
      pipeline: [
        { $match: { ...visibleConversationAudience(userId), $expr: { $eq: ['$workspaceId', '$$sourceWorkspace'] } } },
        { $project: { _id: 1 } },
      ], as: 'conversationAccess',
    } },
    { $match: { $or: [
      { sourceType: { $in: [null, 'account'] }, workspaceId: null, conversationId: null, messageId: null },
      { sourceType: 'workspace', 'workspaceAccess.0': { $exists: true }, conversationId: null, messageId: null },
      { sourceType: { $in: ['message', 'mention'] }, 'workspaceAccess.0': { $exists: true }, 'conversationAccess.0': { $exists: true } },
    ] } },
    { $unset: ['workspaceAccess', 'conversationAccess'] },
  ];

  return {
    list: (userId) => Notification.aggregate([...pipeline(userId), { $limit: 20 }]),
    async markAllRead(userId) {
      const cursor = Notification.aggregate([...pipeline(userId, true), { $project: { _id: 1 } }]).cursor({ batchSize: 100 });
      try {
        let batch = [];
        for await (const notice of cursor) {
          batch.push(notice._id);
          if (batch.length === 100) {
            await Notification.updateMany({ userId, _id: { $in: batch }, read: false }, { $set: { read: true } });
            batch = [];
          }
        }
        if (batch.length) await Notification.updateMany({ userId, _id: { $in: batch }, read: false }, { $set: { read: true } });
      } finally {
        await cursor.close();
      }
    },
  };
}
