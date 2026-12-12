export const createConversationAccess = ({ mongoose, Conversation }) => async (id, userId, workspaceId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  if (!workspaceId || !mongoose.isValidObjectId(workspaceId)) return null;
  const conversation = await Conversation.findOne({ _id: id, workspaceId });
  if (!conversation) return null;
  if (conversation.type !== 'channel' && !conversation.memberIds.some((member) => String(member) === String(userId))) return null;
  return conversation;
};
