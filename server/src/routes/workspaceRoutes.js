import { findOrCreateDirectConversation, grantWorkspaceMembership, lockWorkspace, membershipTransaction, retiredCodeHash, rosterMember, unusedInviteCode } from '../utils/workspaceMembership.js';
import { createNotificationAccess } from '../utils/notificationAccess.js';

export function registerRoutes(router, dependencies) {
  const { mongoose, User, Workspace, Conversation, Notification, Invite, auth, requireWorkspace, safeAsync, email, asUser, audience } = dependencies;
  const models = { User, Workspace, Conversation };
  const notifications = createNotificationAccess({ Notification, Workspace, Conversation });
  const publicFields = '-inviteCode -inviteCodeDisabled';
  const populatedWorkspace = (id) => Workspace.findById(id).select(publicFields).populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
  const emitWorkspaceUpdated = async (workspace) => {
    const populated = await populatedWorkspace(workspace._id);
    if (populated) await audience.workspace(workspace._id, 'workspace:updated', { workspace: populated }, { accountWide: true });
    return populated;
  };
  router.get('/api/workspaces', auth, safeAsync(async (req, res) => {
    const workspaces = await Workspace.find({ 'members.userId': req.user._id }).select(publicFields).sort({ createdAt: 1, _id: 1 }).populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
    res.json({ workspaces });
  }));
  router.get('/api/people', auth, requireWorkspace, safeAsync(async (req, res) => {
    const workspace = await Workspace.findOne({ _id: req.workspace._id, 'members.userId': req.user._id }).select('members.userId').lean();
    if (!workspace) return res.status(403).json({ code: 'WORKSPACE_FORBIDDEN', message: 'That workspace is not available to you.' });
    const people = await User.find({ _id: { $in: workspace.members.map(({ userId }) => userId) } }).sort({ name: 1 }).lean();
    res.json({ people: people.map(asUser) });
  }));
  router.get('/api/notifications', auth, safeAsync(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ notifications: await notifications.list(req.user._id) });
  }));
  const codeState = (workspace) => {
    const inviteCodeEnabled = workspace.inviteCodeDisabled !== true && Boolean(workspace.inviteCode?.trim());
    return { inviteCodeEnabled, inviteCode: inviteCodeEnabled ? workspace.inviteCode : '' };
  };
  router.get('/api/workspaces/current', auth, requireWorkspace, safeAsync(async (req, res) => {
    const workspace = await Workspace.findOne({ _id: req.workspace._id, ...rosterMember(req.user._id) })
      .populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
    if (!workspace) return res.status(403).json({ code: 'WORKSPACE_FORBIDDEN', message: 'That workspace is not available to you.' });
    const canManageInviteCode = workspace.members.some(({ userId, role }) => String(userId?._id) === String(req.user._id) && role === 'owner');
    res.json({ workspace: { ...workspace, ...codeState(workspace), canManageInviteCode } });
  }));
  router.patch('/api/workspaces/current/invite-code', auth, requireWorkspace, safeAsync(async (req, res) => {
    const action = req.body.action;
    if (!['rotate', 'revoke', 'enable'].includes(action)) return res.status(400).json({ message: 'Choose a valid invite code action.' });
    const result = await membershipTransaction(mongoose, async (session) => {
      const workspace = await lockWorkspace(Workspace, { _id: req.workspace._id, ...rosterMember(req.user._id, 'owner') }, session);
      if (!workspace) return null;
      const enabled = codeState(workspace).inviteCodeEnabled;
      if ((action === 'enable' && enabled) || (action === 'rotate' && !enabled)) return { conflict: true };
      if (action === 'revoke' && workspace.inviteCodeDisabled) {
        return { inviteCodeEnabled: false, inviteCode: '', canManageInviteCode: true };
      }
      const inviteCode = await unusedInviteCode(Workspace, session);
      const inviteCodeDisabled = action === 'revoke';
      const update = { $set: { inviteCode, inviteCodeDisabled } };
      if (workspace.inviteCode) update.$addToSet = { retiredInviteCodeHashes: retiredCodeHash(workspace.inviteCode) };
      await Workspace.updateOne({ _id: workspace._id }, update, { session });
      return { ...codeState({ inviteCode, inviteCodeDisabled }), canManageInviteCode: true };
    });
    if (!result) return res.status(403).json({ message: 'Only a current workspace owner can manage its invite code.' });
    if (result.conflict) return res.status(409).json({ message: 'The invite code state changed. Refresh and try again.' });
    return res.json({ invitation: result });
  }));
  router.patch('/api/notifications/read-all', auth, safeAsync(async (req, res) => {
    await notifications.markAllRead(req.user._id);
    return res.json({ ok: true });
  }));
  router.post('/api/invites', auth, requireWorkspace, safeAsync(async (req, res) => {
    const inviteEmail = email(req.body.email);
    if (!/^\S+@\S+\.\S+$/.test(inviteEmail)) return res.status(400).json({ message: 'Enter a valid email address.' });
    if (inviteEmail === req.user.email) return res.status(400).json({ message: 'You are already in this workspace.' });
    const result = await membershipTransaction(mongoose, async (session) => {
      const workspace = await lockWorkspace(Workspace, { _id: req.workspace._id, ...rosterMember(req.user._id) }, session);
      if (!workspace) return { forbidden: true };
      const target = await User.findOne({ email: inviteEmail }).session(session);
      const pending = { email: inviteEmail, workspaceId: workspace._id, acceptedAt: null, revokedAt: null };
      if (!target) {
        // A valid pending invitation can be reused. A stale inviter's entry does not suppress a new invitation.
        const activeInviters = workspace.members.map(({ userId }) => userId);
        if (!await Invite.exists({ ...pending, invitedBy: { $in: activeInviters } }).session(session)) {
          await Invite.create([{ email: inviteEmail, workspaceId: workspace._id, invitedBy: req.user._id }], { session });
        }
        return { pending: true };
      }
      const changed = await grantWorkspaceMembership(models, workspace, target._id, session);
      const { dm, created } = await findOrCreateDirectConversation(Conversation, workspace._id, req.user._id, target._id, session);
      const accepted = await Invite.updateMany(pending, { $set: { acceptedAt: new Date() } }, { session });
      return { workspace, target, dm, changed: changed || created || Boolean(accepted.modifiedCount) };
    });
    if (result.forbidden) return res.status(403).json({ code: 'WORKSPACE_FORBIDDEN', message: 'That workspace is not available to you.' });
    if (result.pending) return res.status(201).json({ message: 'Invitation sent — they can accept it in their Workspace menu', status: 'pending' });
    if (!result.changed) return res.status(409).json({ message: 'They are already in this workspace.' });
    const { dm, target, workspace } = result;
    const person = asUser(target);
    await audience.conversation(dm, 'conversation:new', dm, { actorId: req.user._id, personal: true, subscribe: true });
    const populated = await emitWorkspaceUpdated(workspace);
    await audience.workspace(req.workspace._id, 'presence:update', person, { subjectId: target._id });
    return res.status(200).json({ message: 'Teammate added to workspace', status: 'added', person, workspace: populated, members: populated.members });
  }));
  router.post('/api/workspaces/join', auth, safeAsync(async (req, res) => {
    const code = String(req.body.code ?? req.body.inviteCode ?? '').trim().toUpperCase();
    if (!code) return res.status(400).json({ message: 'Enter an invite code.' });
    const invalid = () => res.status(404).json({ message: 'That invite code was not found.' });
    if (code.length > 256) return invalid();
    const matchCode = new RegExp('^' + code.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&') + '$', 'i');
    const result = await membershipTransaction(mongoose, async (session) => {
      const active = { inviteCodeDisabled: { $ne: true } };
      const candidates = await Workspace.find({ ...active, inviteCode: matchCode }).select('_id inviteCode').limit(2).session(session);
      if (candidates.length !== 1) return null;
      const candidate = candidates[0];
      const workspace = await lockWorkspace(Workspace, { _id: candidate._id, inviteCode: candidate.inviteCode, ...active }, session);
      if (!workspace) return null;
      return { workspace, changed: await grantWorkspaceMembership(models, workspace, req.user._id, session) };
    });
    if (!result) return invalid();
    if (!result.changed) return res.status(409).json({ message: 'You are already in this workspace.' });
    const workspace = await emitWorkspaceUpdated(result.workspace);
    const workspaces = await Workspace.find({ 'members.userId': req.user._id }).select(publicFields).sort({ createdAt: 1, _id: 1 }).populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
    return res.json({ message: 'Joined workspace', user: asUser(req.user), workspace, workspaces });
  }));
}
