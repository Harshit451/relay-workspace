import { visibleConversationAudience } from '../middleware/conversationAccess.js';
import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { workspaceMutation } from './workspaceMembership.js';

export function createNotificationAccess(deps) {
  const { Notification, Workspace, Conversation } = deps;
  const unscoped = { sourceType: { $in: [null, 'account'] }, workspaceId: null, conversationId: null, messageId: null };
  const pipeline = (userId, filter = {}) => [
    { $match: { userId, ...filter } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $lookup: {
      from: Workspace.collection.name, localField: 'workspaceId', foreignField: '_id',
      pipeline: [
        { $match: { 'members.userId': userId } },
        { $project: { _id: 1, owner: { $in: [userId, { $map: {
          input: { $filter: { input: '$members', cond: { $eq: ['$$this.role', 'owner'] } } },
          in: '$$this.userId',
        } }] } } },
      ], as: 'workspaceAccess',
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
      unscoped,
      { sourceType: 'workspace', 'workspaceAccess.0': { $exists: true }, conversationId: null, messageId: null },
      { sourceType: 'workspace-owner', 'workspaceAccess.owner': true, conversationId: null, messageId: null },
      { sourceType: { $in: ['message', 'mention'] }, 'workspaceAccess.0': { $exists: true }, 'conversationAccess.0': { $exists: true } },
    ] } },
    { $unset: ['workspaceAccess', 'conversationAccess'] },
    { $set: {
      title: { $cond: [{ $eq: [{ $ifNull: ['$sourceType', null] }, null] }, 'Historical notification', '$title'] },
      body: { $cond: [{ $eq: [{ $ifNull: ['$sourceType', null] }, null] }, 'Historical notification details are unavailable.', '$body'] },
    } },
  ];

  return {
    list: (userId) => Notification.aggregate([...pipeline(userId), { $limit: 20 }]),
    async markAllRead(userId) {
      const cursor = Notification.aggregate([...pipeline(userId, { read: false }), { $project: { _id: 1, workspaceId: 1 } }]).cursor({ batchSize: 100 });
      const mark = async (batch) => {
        const grouped = new Map();
        for (const notice of batch) {
          const key = String(notice.workspaceId || '');
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(notice._id);
        }
        for (const [workspaceId, ids] of grouped) {
          const filter = { userId, _id: { $in: ids }, read: false };
          if (!workspaceId) {
            await Notification.updateMany({ ...filter, ...unscoped }, { $set: { read: true } });
            continue;
          }
          try {
            await workspaceMutation(deps, { _id: workspaceId }, userId, async (session) => {
              const accessible = await Notification.aggregate([...pipeline(userId, { _id: filter._id, read: false }), { $project: { _id: 1 } }]).session(session);
              await Notification.updateMany({ ...filter, _id: { $in: accessible.map(({ _id }) => _id) } }, { $set: { read: true } }, { session });
            });
          } catch (error) {
            if (!(error instanceof WorkspaceAccessError && error.code === 'WORKSPACE_FORBIDDEN')) throw error;
          }
        }
      };
      try {
        let batch = [];
        for await (const notice of cursor) {
          batch.push(notice);
          if (batch.length === 100) {
            await mark(batch);
            batch = [];
          }
        }
        if (batch.length) await mark(batch);
      } finally {
        await cursor.close();
      }
    },
  };
}
