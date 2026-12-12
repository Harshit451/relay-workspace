export function registerRoutes(router, dependencies) {
  const { mongoose, Conversation, Workspace, auth, requireWorkspace, canAccess, audience, safeAsync } = dependencies;
  const groupForRequest = async (req) => {
    const conversation = await canAccess(req.params.conversationId, req.user._id, req.workspace._id);
    return conversation?.type === 'group' ? conversation : null;
  };
  const groupFilter = (group) => ({ _id: group._id, workspaceId: group.workspaceId, type: 'group' });
  const has = (ids, userId) => ids.some((id) => String(id) === String(userId));
  const unavailable = (res) => res.status(404).json({ message: 'That group is not available.' });
  const conflict = (res) => res.status(409).json({ message: 'Group membership changed. Try again.' });

  router.post('/api/conversations/:conversationId/members', auth, requireWorkspace, safeAsync(async (req, res) => {
    const group = await groupForRequest(req);
    if (!group) return unavailable(res);
    if (!has(group.adminIds, req.user._id)) return res.status(403).json({ message: 'Only group admins can add members.' });
    const target = typeof req.body.userId === 'string' ? req.body.userId.toLowerCase() : '';
    if (!mongoose.isObjectIdOrHexString(target) || !await Workspace.exists({ _id: req.workspace._id, 'members.userId': target })) {
      return res.status(404).json({ message: 'That person was not found in this workspace.' });
    }
    const updated = await Conversation.findOneAndUpdate(
      { ...groupFilter(group), memberIds: req.user._id, adminIds: req.user._id },
      { $addToSet: { memberIds: target } },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) return conflict(res);
    await audience.conversation(updated, 'conversation:available', updated, { actorId: req.user._id, onlyUserId: target, subscribe: true });
    await audience.conversation(updated, 'conversation:updated', updated, { actorId: req.user._id });
    return res.json({ conversation: updated });
  }));

  router.patch('/api/conversations/:conversationId/members/:userId/role', auth, requireWorkspace, safeAsync(async (req, res) => {
    const group = await groupForRequest(req);
    if (!group) return unavailable(res);
    const target = req.params.userId.toLowerCase();
    if (!has(group.adminIds, req.user._id)) return res.status(403).json({ message: 'Only group admins can change roles.' });
    if (!has(group.memberIds, target)) return res.status(404).json({ message: 'That person is not a group member.' });
    if (!['admin', 'member'].includes(req.body.role)) return res.status(400).json({ message: 'Choose admin or member.' });
    if (req.body.role === 'admin' && !await Workspace.exists({ _id: req.workspace._id, 'members.userId': target })) {
      return res.status(404).json({ message: 'That person was not found in this workspace.' });
    }
    if (req.body.role === 'member' && group.adminIds.length <= 1 && has(group.adminIds, target)) {
      return res.status(400).json({ message: 'A group must keep at least one admin.' });
    }
    const update = req.body.role === 'admin' ? { $addToSet: { adminIds: target } } : { $pull: { adminIds: target } };
    const updated = await Conversation.findOneAndUpdate(
      { ...groupFilter(group), memberIds: { $all: [req.user._id, target] }, adminIds: group.adminIds },
      update,
      { returnDocument: 'after' },
    ).lean();
    if (!updated) return conflict(res);
    await audience.conversation(updated, 'conversation:updated', updated, { actorId: req.user._id });
    return res.json({ conversation: updated });
  }));

  router.delete('/api/conversations/:conversationId/members/:userId', auth, requireWorkspace, safeAsync(async (req, res) => {
    const group = await groupForRequest(req);
    if (!group) return unavailable(res);
    const target = req.params.userId.toLowerCase();
    if (!has(group.adminIds, req.user._id) && target !== String(req.user._id)) return res.status(403).json({ message: 'You cannot remove that member.' });
    if (!has(group.memberIds, target)) return res.status(404).json({ message: 'That person is not a group member.' });
    if (group.adminIds.length <= 1 && has(group.adminIds, target)) {
      return res.status(400).json({ message: 'A group must keep at least one admin.' });
    }
    const updated = await Conversation.findOneAndUpdate(
      { ...groupFilter(group), memberIds: { $all: [req.user._id, target] }, adminIds: group.adminIds },
      { $pull: { memberIds: target, adminIds: target } },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) return conflict(res);
    await audience.removeFromConversation(updated, target);
    await audience.conversation(updated, 'conversation:updated', updated);
    return res.json({ conversation: updated });
  }));
}
