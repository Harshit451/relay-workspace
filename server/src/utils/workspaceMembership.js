import { createHash } from 'node:crypto';
import { generateWorkspaceCode } from '../models/Workspace.js';
import { seedStarterChannels, starterChannelNames } from './seed.js';
import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { databaseDeadlineMs, registerTransactionDeadline } from './databaseDeadline.js';

export const rosterMember = (userId, role) => ({
  members: { $elemMatch: role ? { userId, role } : { userId } },
});

const activeTransactions = new Set();
let acceptingTransactions = true;

export const transactionOutcomeUnknown = 'TRANSACTION_OUTCOME_UNKNOWN';

function unknownCommit(error, mongo) {
  return error.hasErrorLabel?.('UnknownTransactionCommitResult') ||
    error.hasErrorLabel?.('RetryableWriteError') ||
    error.code === 50 ||
    error instanceof mongo.MongoNetworkError ||
    error instanceof mongo.MongoOperationTimeoutError ||
    error instanceof mongo.MongoWriteConcernError;
}

export async function stopMembershipTransactions() {
  acceptingTransactions = false;
  await Promise.allSettled(activeTransactions);
}

export async function membershipTransaction(mongoose, operation, deadlineMs = databaseDeadlineMs) {
  if (!acceptingTransactions) throw new Error('Workspace transactions are shutting down');
  const transaction = runMembershipTransaction(mongoose, operation, deadlineMs);
  activeTransactions.add(transaction);
  try {
    return await transaction;
  } finally {
    activeTransactions.delete(transaction);
  }
}

async function runMembershipTransaction(mongoose, operation, deadlineMs) {
  const signal = AbortSignal.timeout(deadlineMs);
  const deadline = performance.now() + deadlineMs;
  const session = await mongoose.connection.startSession();
  const unregister = registerTransactionDeadline(session, signal);
  let invitationCollisions = 0;
  let commitOutcomeUncertain = false;

  function remainingTime() {
    signal.throwIfAborted();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new DOMException('Workspace transaction deadline expired', 'TimeoutError');
    return remaining;
  }

  async function commit() {
    // The budget controls admission. Await a sent commit under the driver's
    // transport limits so shutdown continues to track its real settlement.
    for (let attempt = 0; ; attempt++) {
      try {
        return await session.commitTransaction();
      } catch (error) {
        const unknown = unknownCommit(error, mongoose.mongo);
        commitOutcomeUncertain ||= Boolean(unknown);
        if (!unknown || error.code === 50 ||
            attempt >= 2 || signal.aborted || performance.now() >= deadline) throw error;
      }
    }
  }

  try {
    for (;;) {
      const remaining = remainingTime();
      commitOutcomeUncertain = false;
      session.startTransaction({
        readPreference: 'primary',
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority', wtimeoutMS: remaining },
        maxCommitTimeMS: remaining,
      });
      let result;
      try {
        result = await operation(session);
        remainingTime();
      } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        if (error.hasErrorLabel?.('TransientTransactionError')) continue;
        if (error.code === 11000 && error.keyPattern?.inviteCode) {
          if (++invitationCollisions < 3) continue;
          throw new Error('Could not allocate an invitation code.');
        }
        throw error;
      }

      try {
        await commit();
        return result;
      } catch (error) {
        if (commitOutcomeUncertain) {
          throw new WorkspaceAccessError(transactionOutcomeUnknown, 503,
            'The change may have been saved. Check the current state before retrying.');
        }
        if (error.hasErrorLabel?.('TransientTransactionError')) continue;
        throw error;
      }
    }
  } catch (error) {
    if (error.code === 20 || error.originalError?.code === 20) {
      throw Object.assign(new Error('Workspace changes are temporarily unavailable.'), { code: 'WORKSPACE_TRANSACTIONS_REQUIRED' });
    }
    throw error;
  } finally {
    unregister();
    await session.endSession();
  }
}

export const lockWorkspace = (Workspace, filter, session) =>
  Workspace.findOneAndUpdate(filter, { $inc: { membershipVersion: 1 } }, { session, timestamps: false, projection: '+rejoinBlockedUserIds' });

export const rosterEntry = (workspace, userId) => workspace?.members.find((member) => String(member.userId) === String(userId));
export const rejoinBlocked = (workspace, userId) => (workspace.rejoinBlockedUserIds || []).some((value) => String(value) === String(userId));
export const workspaceMutation = ({ mongoose, Workspace }, workspace, userId, operation, role) =>
  membershipTransaction(mongoose, async (session) => {
    const authorization = rosterMember(userId, role);
    if (workspace.accessId !== undefined) authorization.members.$elemMatch.accessId = workspace.accessId;
    const current = await lockWorkspace(Workspace, { _id: workspace._id, ...authorization }, session);
    if (!current || (role === 'member' && current.members.some((row) =>
      row.role === 'owner' && String(row.userId) === String(userId)))) {
      throw new WorkspaceAccessError('WORKSPACE_FORBIDDEN', 403, 'That workspace is not available to you.');
    }
    return operation(session, current);
  });

export const codeCollation = { locale: 'en', strength: 2 };
export const retiredCodeHash = (code) => createHash('sha256').update(code.toUpperCase()).digest('hex');

export async function unusedInviteCode(Workspace, session) {
  for (let attempts = 0; attempts < 4; attempts++) {
    const code = generateWorkspaceCode();
    if (!await Workspace.exists({ $or: [{ inviteCode: code }, { retiredInviteCodeHashes: retiredCodeHash(code) }] })
      .collation(codeCollation).session(session)) return code;
  }
  throw new Error('Could not allocate an invitation code.');
}

// Call only after acquiring the workspace write lock with the operation's authorization predicate.
export async function grantWorkspaceMembership({ Workspace, User, Conversation }, workspace, userId, session, accessId) {
  if (rejoinBlocked(workspace, userId) && !accessId) {
    throw new WorkspaceAccessError('WORKSPACE_REJOIN_REQUIRED', 403, 'A workspace owner must authorize rejoining.');
  }
  const existing = workspace.members.some((member) => String(member.userId) === String(userId));
  if (!existing) {
    const update = { $push: { members: { userId, role: 'member', ...(accessId ? { accessId } : {}) } } };
    if (accessId) update.$pull = { rejoinBlockedUserIds: userId };
    await Workspace.updateOne({ _id: workspace._id }, update, { session });
  }
  const mirror = await User.updateOne({ _id: userId }, { $addToSet: { workspaceIds: workspace._id } }, { session, timestamps: false });
  if (!mirror.matchedCount) throw new Error('Workspace recipient no longer exists.');
  await seedStarterChannels(Conversation, workspace._id, session);
  const starters = await Conversation.updateMany(
    { workspaceId: workspace._id, type: 'channel', name: { $in: starterChannelNames }, memberIds: { $ne: userId } },
    { $addToSet: { memberIds: userId } }, { session },
  );
  return !existing || Boolean(mirror.modifiedCount || starters.modifiedCount);
}

export async function findOrCreateDirectConversation(Conversation, workspaceId, actorId, peerId, session) {
  const memberIds = [actorId, peerId];
  const existing = await Conversation.findOne({
    workspaceId, type: 'dm', memberIds: { $all: memberIds, $size: memberIds.length },
  }).session(session);
  if (existing) return { dm: existing, created: false };
  const [dm] = await Conversation.create([{ workspaceId, type: 'dm', memberIds, createdBy: actorId }], { session });
  return { dm, created: true };
}

export async function pendingInvitation({ Invite, Workspace }, email, session, userId) {
  const pending = await Invite.find({ email, acceptedAt: null, revokedAt: null, workspaceId: { $ne: null } })
    .sort({ createdAt: -1, _id: -1 }).session(session);
  for (const invitation of pending) {
    const workspace = await lockWorkspace(Workspace, {
      _id: invitation.workspaceId, ...rosterMember(invitation.invitedBy),
    }, session);
    if (workspace && (!userId || !rejoinBlocked(workspace, userId))) return { invitation, workspace };
  }
  return null;
}

export async function markInvitationAccepted(Invite, invitation, session) {
  const result = await Invite.updateOne({ _id: invitation._id, acceptedAt: null, revokedAt: null }, {
    $set: { acceptedAt: new Date() },
  }, { session });
  if (!result.modifiedCount) throw new Error('The pending invitation changed.');
  await Invite.updateMany({
    email: invitation.email, workspaceId: invitation.workspaceId, acceptedAt: null, revokedAt: null,
  }, { $set: { acceptedAt: new Date() } }, { session });
}
