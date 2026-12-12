export function registerRoutes(router, dependencies) {
  const { User, Workspace, Conversation, Notification, Invite, auth, requireWorkspace, safeAsync, email, asUser, seedStarterChannels, audience } = dependencies;
  const populatedWorkspace = (id) => Workspace.findById(id).populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
  const emitWorkspaceUpdated = async (workspace) => {
    const populated = await populatedWorkspace(workspace._id);
    if (populated) await audience.workspace(workspace._id, 'workspace:updated', { workspace: populated }, { accountWide: true });
    return populated;
  };
  router.get('/api/workspaces', auth, safeAsync(async (req, res) => {
    const workspaces = await Workspace.find({ 'members.userId': req.user._id }).sort({ createdAt: 1, _id: 1 }).populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
    res.json({ workspaces });
  }));
  router.get('/api/people', auth, requireWorkspace, safeAsync(async (req, res) => {
    const workspace = await Workspace.findOne({ _id: req.workspace._id, 'members.userId': req.user._id }).select('members.userId').lean();
    if (!workspace) return res.status(403).json({ code: 'WORKSPACE_FORBIDDEN', message: 'That workspace is not available to you.' });
    const people = await User.find({ _id: { $in: workspace.members.map(({ userId }) => userId) } }).sort({ name: 1 }).lean();
    res.json({ people: people.map(asUser) });
  }));
  router.get('/api/notifications', auth, safeAsync(async (req, res) => {
    res.json({ notifications: await Notification.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(20).lean() });
  }));
  router.get('/api/workspaces/current', auth, requireWorkspace, safeAsync(async (req, res) => {
    const workspace = await Workspace.findOne({ _id: req.workspace._id, 'members.userId': req.user._id });
    if (!workspace) return res.status(403).json({ code: 'WORKSPACE_FORBIDDEN', message: 'That workspace is not available to you.' });
    if (!workspace.inviteCode?.trim()) {
      workspace.inviteCode = Math.random().toString(36).slice(2, 12).toUpperCase();
      await workspace.save();
    }
    const populated = await populatedWorkspace(workspace._id);
    res.json({ workspace: populated });
  }));
  router.patch('/api/notifications/read-all', auth, safeAsync(async (req, res) => {
    await Notification.updateMany({ userId: req.user._id, read: false }, { $set: { read: true } });
    return res.json({ ok: true });
  }));
  router.post('/api/invites', auth, requireWorkspace, safeAsync(async (req, res) => {
    const inviteEmail = email(req.body.email);
    if (!/^\S+@\S+\.\S+$/.test(inviteEmail)) return res.status(400).json({ message: 'Enter a valid email address.' });
    if (inviteEmail === req.user.email) return res.status(400).json({ message: 'You are already in this workspace.' });
    const targetUser = await User.findOne({ email: inviteEmail });
    if (targetUser) {
      const workspace = await Workspace.findOne({ _id: req.workspace._id, 'members.userId': req.user._id });
      if (!workspace) return res.status(403).json({ code: 'WORKSPACE_FORBIDDEN', message: 'That workspace is not available to you.' });
      if (workspace.members.some((member) => String(member.userId?._id || member.userId) === String(targetUser._id))) return res.status(409).json({ message: 'They are already in this workspace.' });
      workspace.members.push({ userId: targetUser._id, role: 'member' });
      await workspace.save();
      await User.updateOne({ _id: targetUser._id }, { $addToSet: { workspaceIds: workspace._id } });
      await seedStarterChannels(Conversation, req.workspace._id);
      await Conversation.updateMany({ workspaceId: req.workspace._id, type: 'channel', name: { $in: ['general', 'design-lab', 'build-room'] } }, { $addToSet: { memberIds: targetUser._id } });
      const dmMembers = [String(req.user._id), String(targetUser._id)].sort();
      let dm = await Conversation.findOne({ workspaceId: req.workspace._id, type: 'dm', memberIds: { $all: dmMembers, $size: dmMembers.length } });
      if (!dm) dm = await Conversation.create({ workspaceId: req.workspace._id, type: 'dm', memberIds: dmMembers, createdBy: req.user._id });
      const person = asUser(targetUser);
      if (dm) await audience.conversation(dm, 'conversation:new', dm, { actorId: req.user._id, personal: true, subscribe: true });
      const populated = await emitWorkspaceUpdated(workspace);
      await audience.workspace(req.workspace._id, 'presence:update', person, { subjectId: targetUser._id });
      return res.status(200).json({ message: 'Teammate added to workspace', status: 'added', person, workspace: populated, members: populated.members });
    }
    await Invite.create({ email: inviteEmail, invitedBy: req.user._id, workspaceId: req.workspace._id });
    return res.status(201).json({ message: 'Invitation sent — they can accept it in their Workspace menu', status: 'pending' });
  }));
  router.post('/api/workspaces/join', auth, safeAsync(async (req, res) => {
    const code = String(req.body.code ?? req.body.inviteCode ?? '').trim().toUpperCase();
    if (!code) return res.status(400).json({ message: 'Enter an invite code.' });
    let workspace = await Workspace.findOne({ inviteCode: { $regex: `^${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
    if (!workspace) return res.status(404).json({ message: 'That invite code was not found.' });
    if (workspace.members.some((member) => String(member.userId?._id || member.userId) === String(req.user._id))) return res.status(409).json({ message: 'You are already in this workspace.' });
    workspace.members.push({ userId: req.user._id, role: 'member' });
    await workspace.save();
    await User.updateOne({ _id: req.user._id }, { $addToSet: { workspaceIds: workspace._id } });
    await seedStarterChannels(Conversation, workspace._id);
    await Conversation.updateMany({ workspaceId: workspace._id, type: 'channel', name: { $in: ['general', 'design-lab', 'build-room'] } }, { $addToSet: { memberIds: req.user._id } });
    const populated = await emitWorkspaceUpdated(workspace);
    const workspaces = await Workspace.find({ 'members.userId': req.user._id }).sort({ createdAt: 1, _id: 1 }).populate('members.userId', 'name email initials avatarColor avatarUrl status presence lastSeenAt').lean();
    return res.json({ message: 'Joined workspace', user: asUser(req.user), workspace: populated, workspaces });
  }));
}
