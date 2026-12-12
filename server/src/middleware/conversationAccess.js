const privateTypes = ['dm', 'group'];

export const visibleConversationFilter = (workspaceId, userId) => ({
  workspaceId,
  $or: [{ type: 'channel' }, { type: { $in: privateTypes }, memberIds: userId }],
});

export const createConversationAccess = ({ mongoose, Conversation }) => async (id, userId, workspaceId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  if (!workspaceId || !mongoose.isValidObjectId(workspaceId)) return null;
  return Conversation.findOne({ _id: id, ...visibleConversationFilter(workspaceId, userId) });
};
