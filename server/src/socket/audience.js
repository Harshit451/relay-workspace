const idsOf = (values) => values.map(String);

export function createSocketAudience({ io, Workspace, Conversation, room, userRoom, workspaceRoom }) {
  const workspaceRoster = async (workspaceId) => {
    const workspace = await Workspace.findById(workspaceId).select('members').lean();
    return workspace?.members || [];
  };
  const generations = (members) => new Map(members.map(({ userId, accessId }) => [String(userId), String(accessId || '')]));

  async function conversationMembers(conversation) {
    const [roster, current] = await Promise.all([
      workspaceRoster(conversation.workspaceId),
      Conversation.findOne({ _id: conversation._id, workspaceId: conversation.workspaceId }).select('type memberIds').lean(),
    ]);
    const access = generations(roster);
    if (!current) return { recipients: new Set(), personal: [], access };
    const workspace = new Set(access.keys());
    const personal = idsOf(current.memberIds || []).filter((id) => workspace.has(id));
    return { recipients: current.type === 'channel' ? workspace : new Set(personal), personal, access };
  }

  async function withAudience(action) {
    try { await action(); }
    catch (error) {
      console.error('Protected socket delivery skipped', error.name);
    }
  }

  async function deliver(rooms, recipients, event, payload, options = {}) {
    if (rooms.length === 0 || recipients.size === 0) return;
    const sockets = (await io.in(rooms).fetchSockets()).filter((socket) =>
      recipients.has(String(socket.data.user?._id)) &&
      socket.id !== options.excludeSocketId &&
      (!options.access || options.access.get(String(socket.data.user?._id)) === String(socket.data.workspaceAccessId || '')) &&
      (!options.workspaceId || String(socket.data.workspaceId) === String(options.workspaceId)),
    );
    if (options.joinRoom) await Promise.all(sockets.map((socket) => socket.join(options.joinRoom)));
    if (sockets.length) io.to(sockets.map((socket) => socket.id)).emit(event, payload);
  }

  return {
    conversationMembers,
    conversation(conversation, event, payload, { actorId, personal = false, onlyUserId, subscribe = false, excludeSocketId } = {}) {
      return withAudience(async () => {
        const { recipients, personal: participants, access } = await conversationMembers(conversation);
        if (actorId && !recipients.has(String(actorId))) return;
        const conversationRoom = room(conversation._id);
        const rooms = onlyUserId ? [userRoom(onlyUserId)] : [conversationRoom];
        if (onlyUserId) {
          const id = String(onlyUserId);
          if (!recipients.has(id)) return;
          recipients.clear();
          recipients.add(id);
        } else if (personal) {
          rooms.push(...participants.map(userRoom));
        }
        await deliver(rooms, recipients, event, payload, {
          workspaceId: conversation.workspaceId,
          access,
          excludeSocketId,
          joinRoom: subscribe ? conversationRoom : null,
        });
      });
    },
    workspace(workspaceId, event, payload, { accountWide = false, subjectId } = {}) {
      return withAudience(async () => {
        const access = generations(await workspaceRoster(workspaceId));
        const recipients = new Set(access.keys());
        if (subjectId && !recipients.has(String(subjectId))) return;
        const rooms = accountWide ? [...recipients].map(userRoom) : [workspaceRoom(workspaceId)];
        await deliver(rooms, recipients, event, payload, { workspaceId: accountWide ? null : workspaceId, access: accountWide ? null : access });
      });
    },
    lifecycleNotifications(notifications, workspaceId) {
      return withAudience(async () => {
        const owners = notifications.some((notice) => notice.sourceType === 'workspace-owner')
          ? new Set((await workspaceRoster(workspaceId)).filter(({ role }) => role === 'owner').map(({ userId }) => String(userId)))
          : new Set();
        for (const notice of notifications) {
          const id = String(notice.userId);
          if (notice.sourceType !== 'account' && !(notice.sourceType === 'workspace-owner' && owners.has(id))) continue;
          await deliver([userRoom(id)], new Set([id]), 'notification:new', notice);
        }
      });
    },
    removeWorkspaceAccess(workspaceId, userId, accessId) {
      return withAudience(async () => {
        const id = String(userId);
        const sockets = (await io.in(userRoom(id)).fetchSockets()).filter((socket) => String(socket.data.user?._id) === id);
        if (!sockets.length) return;
        const affected = sockets.filter((socket) => String(socket.data.workspaceId) !== String(workspaceId) ||
          String(socket.data.workspaceAccessId || '') === String(accessId || ''));
        const prefix = room('');
        const candidateIds = [...new Set(affected.flatMap((socket) => [...socket.rooms]
          .filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
          .filter((value) => /^[a-f0-9]{24}$/i.test(value))))];
        const conversations = candidateIds.length
          ? await Conversation.find({ workspaceId, _id: { $in: candidateIds } }).select('_id').lean() : [];
        const conversationRooms = new Set(conversations.map((conversation) => room(conversation._id)));
        for (const socket of affected) {
          await Promise.all([...socket.rooms].filter((name) => name === workspaceRoom(workspaceId) || conversationRooms.has(name))
            .map((name) => socket.leave(name)));
        }
        // A later reauthorization keeps new sessions and the current client selection intact.
        if (!(await workspaceRoster(workspaceId)).some((member) => String(member.userId) === id)) {
          io.to(sockets.map((socket) => socket.id)).emit('workspace:membership-removed', { workspaceId: String(workspaceId) });
        }
      });
    },
    notifications(conversation, messageId, notifications, authorId) {
      return withAudience(async () => {
        const { recipients } = await conversationMembers(conversation);
        if (!recipients.has(String(authorId))) return;
        const byUser = new Map(notifications.filter((notice) =>
          ['mention', 'message'].includes(notice.sourceType) &&
          String(notice.workspaceId) === String(conversation.workspaceId) &&
          String(notice.conversationId) === String(conversation._id) &&
          String(notice.messageId) === String(messageId),
        ).map((notice) => [String(notice.userId), notice]));
        const rooms = [...byUser.keys()].filter((id) => recipients.has(id)).map(userRoom);
        if (!rooms.length) return;
        for (const socket of await io.in(rooms).fetchSockets()) {
          const id = String(socket.data.user?._id);
          if (recipients.has(id) && byUser.has(id)) io.to(socket.id).emit('notification:new', byUser.get(id));
        }
      });
    },
    removeFromConversation(conversation, userId) {
      return withAudience(async () => {
        const conversationId = conversation._id;
        const sockets = (await io.in(userRoom(userId)).fetchSockets())
          .filter((socket) => String(socket.data.user?._id) === String(userId));
        if (!sockets.length) return;
        // A newer authorized addition supersedes an older removal notice.
        if (await Conversation.exists({ _id: conversationId, workspaceId: conversation.workspaceId, memberIds: userId })) return;
        await Promise.all(sockets.map((socket) => socket.leave(room(conversationId))));
        io.to(sockets.map((socket) => socket.id)).emit('conversation:removed', { conversationId: String(conversationId) });
      });
    },
  };
}
