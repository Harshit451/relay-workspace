import { WorkspaceAccessError } from '../middleware/workspaceAuthorization.js';
import { seedStarterChannels } from '../utils/seed.js';
import { grantWorkspaceMembership, markInvitationAccepted, membershipTransaction, pendingInvitation, transactionOutcomeUnknown, unusedInviteCode } from '../utils/workspaceMembership.js';

export function registerRoutes(router, dependencies) {
  const { mongoose, bcrypt, jwt, secret, User, Workspace, Conversation, Invite, asUser, text, email, initials, colors, auth, resolveWorkspace, safeAsync, audience } = dependencies;
  const models = { User, Workspace, Invite, Conversation };
  router.get('/api/health', (_req, res) => res.json({ ok: true, database: mongoose.connection.readyState === 1 }));
  router.post('/api/auth/signup', async (req, res) => {
    try {
      const name = text(req.body.name, 'Name', 80);
      const userEmail = email(req.body.email);
      const password = String(req.body.password || '');
      if (!/^\S+@\S+\.\S+$/.test(userEmail) || password.length < 8) {
        return res.status(400).json({ message: 'Use a valid email and a password with at least 8 characters.' });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const user = await membershipTransaction(mongoose, async (session) => {
        const pending = await pendingInvitation(models, userEmail, session);
        const userId = new mongoose.Types.ObjectId();
        const workspaceId = pending?.workspace._id || userId;
        const [account] = await User.create([{
          _id: userId, name, email: userEmail, passwordHash, initials: initials(name),
          avatarColor: colors[(await User.countDocuments().session(session)) % colors.length],
          workspaceId, workspaceName: pending?.workspace.name || name + "'s workspace",
          workspaceIds: pending ? [] : [workspaceId],
        }], { session });
        if (pending) {
          await grantWorkspaceMembership(models, pending.workspace, userId, session);
          await markInvitationAccepted(Invite, pending.invitation, session);
        } else {
          const inviteCode = await unusedInviteCode(Workspace, session);
          await Workspace.create([{ _id: workspaceId, name: account.workspaceName, createdBy: userId,
            inviteCode, members: [{ userId, role: 'owner' }] }], { session });
          await seedStarterChannels(Conversation, workspaceId, session);
        }
        return account;
      });
      return res.status(201).json({ user: asUser(user), token: jwt.sign({ sub: String(user._id) }, secret, { expiresIn: '7d' }) });
    } catch (error) {
      if (error.code === 'WORKSPACE_TRANSACTIONS_REQUIRED' || error.code === transactionOutcomeUnknown) {
        return res.status(503).json({ message: error.message, code: error.code });
      }
      if (error.code === 11000 && error.keyPattern?.email) return res.status(409).json({ message: 'An account already uses that email.' });
      return res.status(400).json({ message: 'We could not create that account.' });
    }
  });
  router.post('/api/auth/login', async (req, res) => {
    try {
      const user = await User.findOne({ email: email(req.body.email) });
      if (!user || !await bcrypt.compare(String(req.body.password || ''), user.passwordHash)) {
        return res.status(401).json({ message: 'Email or password is incorrect.' });
      }
      const hasPending = await Invite.exists({ email: user.email, acceptedAt: null, revokedAt: null, workspaceId: { $ne: null } });
      const pending = hasPending && await membershipTransaction(mongoose, async (session) => {
        const pending = await pendingInvitation(models, user.email, session, user._id);
        if (!pending) return null;
        await grantWorkspaceMembership(models, pending.workspace, user._id, session);
        await markInvitationAccepted(Invite, pending.invitation, session);
        return pending;
      });
      if (pending) {
        const workspace = await Workspace.findById(pending.workspace._id).select('-inviteCode -inviteCodeDisabled')
          .populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
        if (workspace) await audience.workspace(workspace._id, 'workspace:updated', { workspace }, { accountWide: true });
      }
      return res.json({ user: asUser(user), token: jwt.sign({ sub: String(user._id) }, secret, { expiresIn: '7d' }) });
    } catch (error) {
      if (error.code === 'WORKSPACE_TRANSACTIONS_REQUIRED' || error.code === transactionOutcomeUnknown) {
        return res.status(503).json({ message: error.message, code: error.code });
      }
      return res.status(500).json({ message: 'We could not sign you in right now.' });
    }
  });
  router.get('/api/me', auth, (req, res) => res.json({ user: asUser(req.user) }));
  router.patch('/api/me', auth, safeAsync(async (req, res) => {
    let workspace;
    try {
      workspace = await resolveWorkspace(req.user, req.headers['x-workspace-id']);
    } catch (error) {
      if (!(error instanceof WorkspaceAccessError)) throw error;
    }
    if (req.body.name !== undefined) req.user.name = text(req.body.name, 'Name', 80);
    if (req.body.status !== undefined) req.user.status = String(req.body.status).trim().slice(0, 120);
    if (req.body.avatarUrl !== undefined) req.user.avatarUrl = String(req.body.avatarUrl).trim().slice(0, 1000);
    await req.user.save();
    if (workspace) await audience.workspace(workspace._id, 'presence:update', asUser(req.user), { subjectId: req.user._id });
    return res.json({ user: asUser(req.user) });
  }));
}
