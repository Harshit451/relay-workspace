import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { grantWorkspaceMembership, rejoinBlocked, rosterEntry } from './workspaceMembership.js';
import { transactionWriteOptions } from './databaseDeadline.js';

export const lifecycleError = (status, code, message) => new WorkspaceAccessError(code, status, message);

export async function removeWorkspaceMember(models, workspace, actorId, userId, reason, session, requestId) {
  const { MembershipDecision, Workspace, User, Conversation, Invite } = models;
  const member = rosterEntry(workspace, userId);
  if (!member) throw lifecycleError(409, 'MEMBERSHIP_UNCHANGED', 'That account is no longer a member.');
  if (workspace.members.some((row) => row.role === 'owner' && String(row.userId) === String(userId))) {
    throw lifecycleError(409, 'OWNER_PROTECTED', 'A workspace owner cannot be removed.');
  }
  const user = await User.findById(userId).session(session);
  if (!user) throw lifecycleError(404, 'MEMBER_NOT_FOUND', 'That account is unavailable.');

  const eligible = new Set(workspace.members.filter((row) => String(row.userId) !== String(userId)).map((row) => String(row.userId)));
  const administered = await Conversation.find({ workspaceId: workspace._id, type: 'group', adminIds: userId })
    .select('adminIds memberIds').session(session).lean();
  for (const group of administered) {
    const remaining = new Set(group.memberIds.map(String).filter((id) => eligible.has(id)));
    if (remaining.size && !group.adminIds.some((id) => remaining.has(String(id)))) {
      throw lifecycleError(409, 'GROUP_ADMIN_REQUIRED', 'An existing group admin must appoint another eligible admin before removal.');
    }
  }

  const now = new Date();
  await Workspace.updateOne({ _id: workspace._id }, {
    $pull: { members: { userId } }, $addToSet: { rejoinBlockedUserIds: userId },
  }, { session });
  const profile = {};
  if (!user.workspaceId || String(user.workspaceId) === String(workspace._id) ||
      !await Workspace.exists({ _id: user.workspaceId, 'members.userId': userId }).session(session)) {
    const remaining = await Workspace.findOne({ _id: { $ne: workspace._id }, 'members.userId': userId })
      .sort({ createdAt: 1, _id: 1 }).select('name').session(session);
    profile.workspaceId = remaining?._id || null;
    profile.workspaceName = remaining?.name || 'My workspace';
  }
  await User.updateOne({ _id: userId }, {
    $pull: { workspaceIds: workspace._id }, ...(Object.keys(profile).length ? { $set: profile } : {}),
  }, { session });

  await Conversation.updateMany({
    workspaceId: workspace._id, type: { $in: ['dm', 'group'] }, memberIds: userId,
  }, { $addToSet: { formerMemberIds: userId } }, { session, timestamps: false });
  await Conversation.updateMany({
    workspaceId: workspace._id, $or: [{ memberIds: userId }, { adminIds: userId }],
  }, { $pull: { memberIds: userId, adminIds: userId } }, { session, timestamps: false });

  await Invite.updateMany({
    workspaceId: workspace._id, acceptedAt: null, revokedAt: null,
    $or: [{ email: user.email }, { invitedBy: userId }],
  }, { $set: { revokedAt: now } }, { session });

  const [record] = await MembershipDecision.create([{
    workspaceId: workspace._id, userId, kind: 'removal', status: 'removed', reason,
    decidedBy: actorId, decidedAt: now,
  }], { session });
  await MembershipDecision.updateMany({
    workspaceId: workspace._id, userId, kind: 'leave', status: 'pending', ...(requestId ? { _id: { $ne: requestId } } : {}),
  }, { $set: { status: 'removed', decidedBy: actorId, decidedAt: now, decisionReason: reason } }, { session });
  return { record, accessId: member.accessId || null };
}

export async function authorizeRejoin(models, workspace, actorId, userId, reason, session) {
  if (!rejoinBlocked(workspace, userId) || rosterEntry(workspace, userId)) {
    throw lifecycleError(409, 'MEMBERSHIP_UNCHANGED', 'That account has no current rejoin restriction.');
  }
  if (!await models.User.exists({ _id: userId }).session(session)) {
    throw lifecycleError(404, 'MEMBER_NOT_FOUND', 'That account is unavailable.');
  }
  await grantWorkspaceMembership(models, workspace, userId, session, new models.mongoose.Types.ObjectId());
  const [record] = await models.MembershipDecision.create([{
    workspaceId: workspace._id, userId, kind: 'reauthorization', status: 'authorized',
    reason, decidedBy: actorId, decidedAt: new Date(),
  }], { session });
  return record;
}

export async function lifecycleNotices(Notification, record, workspace, session) {
  const ownerNotice = record.status === 'pending' || record.status === 'cancelled';
  const titles = {
    pending: 'A member requested to leave your workspace',
    cancelled: 'A member cancelled a leave request',
    approved: 'Your workspace leave request was approved',
    rejected: 'Your workspace leave request was declined',
    removed: 'Your workspace membership was removed',
    authorized: 'A workspace owner restored your membership',
  };
  const recipients = ownerNotice
    ? workspace.members.filter((member) => member.role === 'owner').map((member) => member.userId)
    : [record.userId];
  if (!recipients.length) return [];
  return Notification.insertMany(recipients.map((userId) => ({
    userId, title: titles[record.status], body: 'See your membership history for the decision.',
    sourceType: ownerNotice ? 'workspace-owner' : 'account',
    ...(ownerNotice ? { workspaceId: workspace._id } : {}),
  })), transactionWriteOptions(session));
}
