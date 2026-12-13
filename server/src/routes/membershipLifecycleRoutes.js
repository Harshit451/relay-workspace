import { lifecycleError, lifecycleNotices, removeWorkspaceMember, authorizeRejoin } from '../utils/membershipLifecycle.js';
import { workspaceMutation } from '../utils/workspaceMembership.js';

export function registerRoutes(router, deps) {
  const { mongoose, MembershipDecision, Notification, Workspace, auth, requireWorkspace, safeAsync, audience, attachmentStreams } = deps;
  const invalidId = () => lifecycleError(400, 'INVALID_MEMBERSHIP_ID', 'Choose a valid membership record.');
  const id = (value) => {
    if (!mongoose.isObjectIdOrHexString(value)) throw invalidId();
    return value;
  };
  const reason = (value = '') => {
    if (typeof value !== 'string' || value.trim().length > 500) {
      throw lifecycleError(400, 'INVALID_MEMBERSHIP_REASON', 'Use a reason of at most 500 characters.');
    }
    return value.trim();
  };
  const save = async (values, session) => (await MembershipDecision.create([values], { session }))[0];
  const run = (req, operation, role) => workspaceMutation(deps, req.workspace, req.user._id, operation, role);
  const notify = (record, workspace, session) => lifecycleNotices(Notification, record, workspace, session);
  const pendingError = () => lifecycleError(409, 'REQUEST_NOT_PENDING', 'This leave request is no longer pending.');

  async function publish(workspace, result) {
    if (result.removal) {
      attachmentStreams.revoke({ _id: workspace._id, accessId: result.removal.accessId }, result.removal.record.userId);
      await audience.removeWorkspaceAccess(workspace._id, result.removal.record.userId, result.removal.accessId);
    }
    await audience.lifecycleNotifications(result.notices, workspace._id);
    if (result.removal || result.record.kind === 'reauthorization') {
      const refreshed = await Workspace.findById(workspace._id).select('-inviteCode -inviteCodeDisabled')
        .populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
      if (refreshed) await audience.workspace(workspace._id, 'workspace:updated', {
        workspace: refreshed, membershipChange: result.removal ? 'removed' : 'reauthorized',
      }, { accountWide: true });
    }
  }

  const history = async (req, filter, privateView = false) => {
    if (req.query.before !== undefined) filter._id = { $lt: id(req.query.before) };
    if (req.query.status === 'pending') filter.status = 'pending';
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const query = MembershipDecision.find(filter).sort({ _id: -1 }).limit(limit + 1);
    if (privateView) query.select('-decidedBy -__v');
    const items = await query.lean();
    return { decisions: items.slice(0, limit), nextCursor: items.length > limit ? String(items[limit - 1]._id) : null };
  };

  router.get('/api/membership/history', auth, safeAsync(async (req, res) => {
    res.set('Cache-Control', 'private, no-store').json(await history(req, {
      userId: req.user._id, ...(req.query.workspaceId ? { workspaceId: id(req.query.workspaceId) } : {}),
    }, true));
  }));

  router.get('/api/workspaces/current/membership/history', auth, requireWorkspace, safeAsync(async (req, res) => {
    const owner = await Workspace.exists({
      _id: req.workspace._id, members: { $elemMatch: { userId: req.user._id, role: 'owner' } },
    });
    if (!owner) throw lifecycleError(403, 'WORKSPACE_FORBIDDEN', 'Only a current workspace owner can view this history.');
    res.set('Cache-Control', 'private, no-store').json(await history(req, { workspaceId: req.workspace._id }));
  }));

  router.post('/api/workspaces/current/leave-requests', auth, requireWorkspace, safeAsync(async (req, res) => {
    const text = reason(req.body.reason);
    const result = await run(req, async (session, workspace) => {
      const pending = { workspaceId: workspace._id, userId: req.user._id, kind: 'leave', status: 'pending' };
      if (await MembershipDecision.exists(pending).session(session)) {
        throw lifecycleError(409, 'LEAVE_ALREADY_PENDING', 'You already have a pending leave request.');
      }
      const record = await save({ ...pending, reason: text }, session);
      return { record, notices: await notify(record, workspace, session) };
    }, 'member');
    await publish(req.workspace, result);
    res.status(201).json({ decision: result.record });
  }));

  async function settle(req, status) {
    const requestId = id(req.params.requestId);
    const text = reason(req.body?.reason);
    const cancellation = status === 'cancelled';
    return run(req, async (session, workspace) => {
      const filter = {
        _id: requestId, workspaceId: workspace._id, kind: 'leave', status: 'pending',
        ...(cancellation ? { userId: req.user._id } : {}),
      };
      const pending = await MembershipDecision.findOne(filter).session(session);
      if (!pending) throw pendingError();
      const removal = status === 'approved'
        ? await removeWorkspaceMember(deps, workspace, req.user._id, pending.userId, text, session, requestId)
        : null;
      const record = await MembershipDecision.findOneAndUpdate(filter, {
        $set: { status, decidedAt: new Date(), decidedBy: req.user._id, decisionReason: text },
      }, { returnDocument: 'after', session });
      if (!record) throw pendingError();
      return { record, removal, notices: await notify(record, workspace, session) };
    }, cancellation ? 'member' : 'owner');
  }

  router.post('/api/workspaces/current/leave-requests/:requestId/cancel', auth, requireWorkspace, safeAsync(async (req, res) => {
    const result = await settle(req, 'cancelled');
    await publish(req.workspace, result);
    res.json({ decision: result.record });
  }));
  router.post('/api/workspaces/current/leave-requests/:requestId/decision', auth, requireWorkspace, safeAsync(async (req, res) => {
    if (!['approved', 'rejected'].includes(req.body.status)) {
      throw lifecycleError(400, 'INVALID_LEAVE_DECISION', 'Choose approval or rejection.');
    }
    const result = await settle(req, req.body.status);
    await publish(req.workspace, result);
    res.json({ decision: result.record });
  }));

  router.delete('/api/workspaces/current/members/:userId', auth, requireWorkspace, safeAsync(async (req, res) => {
    const target = id(req.params.userId);
    const text = reason(req.body?.reason);
    const result = await run(req, async (session, workspace) => {
      const removal = await removeWorkspaceMember(deps, workspace, req.user._id, target, text, session);
      return { record: removal.record, removal, notices: await notify(removal.record, workspace, session) };
    }, 'owner');
    await publish(req.workspace, result);
    res.json({ decision: result.record });
  }));
  router.post('/api/workspaces/current/members/:userId/reauthorize', auth, requireWorkspace, safeAsync(async (req, res) => {
    const target = id(req.params.userId);
    const text = reason(req.body?.reason);
    const result = await run(req, async (session, workspace) => {
      const record = await authorizeRejoin(deps, workspace, req.user._id, target, text, session);
      return { record, notices: await notify(record, workspace, session) };
    }, 'owner');
    await publish(req.workspace, result);
    res.json({ decision: result.record });
  }));
}
