import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { rosterEntry, workspaceMutation } from '../utils/workspaceMembership.js';

export function registerRoutes(router, deps) {
  const { mongoose, Conversation, auth, requireWorkspace, canAccess, audience, safeAsync } = deps;
  const has = (ids, userId) => ids.some((id) => String(id) === String(userId));
  const problem = (status, message) => new WorkspaceAccessError('GROUP_MEMBERSHIP_ERROR', status, message);
  const change = (operation) => async (req, res) => {
    const { updated, added, removed } = await workspaceMutation(deps, req.workspace, req.user._id, async (session, workspace) => {
      const group = await canAccess(req.params.conversationId, req.user._id, req.workspace._id, session);
      if (group?.type !== 'group') throw problem(404, 'That group is not available.');
      return operation(req, group, session, workspace);
    });
    if (added) await audience.conversation(updated, 'conversation:available', updated, {
      actorId: req.user._id, onlyUserId: added, subscribe: true,
    });
    if (removed) await audience.removeFromConversation(updated, removed);
    await audience.conversation(updated, 'conversation:updated', updated, removed ? {} : { actorId: req.user._id });
    return res.json({ conversation: updated });
  };
  const updateGroup = (group, update, session) => Conversation.findOneAndUpdate({
    _id: group._id, workspaceId: group.workspaceId, type: 'group',
  }, update, { returnDocument: 'after', session }).lean();
  const retainsAdmin = (group, workspace, target) => group.adminIds.some((id) =>
    String(id) !== target && has(group.memberIds, id) && rosterEntry(workspace, id));

  router.post('/api/conversations/:conversationId/members', auth, requireWorkspace, safeAsync(change(async (req, group, session, workspace) => {
    if (!has(group.adminIds, req.user._id)) throw problem(403, 'Only group admins can add members.');
    const target = typeof req.body.userId === 'string' ? req.body.userId.toLowerCase() : '';
    if (!mongoose.isObjectIdOrHexString(target) || !rosterEntry(workspace, target)) throw problem(404, 'That person was not found in this workspace.');
    const updated = await updateGroup(group, { $addToSet: { memberIds: target } }, session);
    return { updated, added: target };
  })));

  router.patch('/api/conversations/:conversationId/members/:userId/role', auth, requireWorkspace, safeAsync(change(async (req, group, session, workspace) => {
    const target = req.params.userId.toLowerCase();
    if (!has(group.adminIds, req.user._id)) throw problem(403, 'Only group admins can change roles.');
    if (!has(group.memberIds, target)) throw problem(404, 'That person is not a group member.');
    if (!['admin', 'member'].includes(req.body.role)) throw problem(400, 'Choose admin or member.');
    if (req.body.role === 'admin' && !rosterEntry(workspace, target)) throw problem(404, 'That person was not found in this workspace.');
    if (req.body.role === 'member' && has(group.adminIds, target) && !retainsAdmin(group, workspace, target)) {
      throw problem(400, 'A group must keep at least one admin.');
    }
    const update = req.body.role === 'admin' ? { $addToSet: { adminIds: target } } : { $pull: { adminIds: target } };
    return { updated: await updateGroup(group, update, session) };
  })));

  router.delete('/api/conversations/:conversationId/members/:userId', auth, requireWorkspace, safeAsync(change(async (req, group, session, workspace) => {
    const target = req.params.userId.toLowerCase();
    if (!has(group.adminIds, req.user._id) && target !== String(req.user._id)) throw problem(403, 'You cannot remove that member.');
    if (!has(group.memberIds, target)) throw problem(404, 'That person is not a group member.');
    if (has(group.adminIds, target) && !retainsAdmin(group, workspace, target)) throw problem(400, 'A group must keep at least one admin.');
    const updated = await updateGroup(group, { $pull: { memberIds: target, adminIds: target } }, session);
    return { updated, removed: target };
  })));
}
