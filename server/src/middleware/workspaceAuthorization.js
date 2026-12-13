const objectIdPattern = /^[a-f\d]{24}$/i;

export class WorkspaceAccessError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function createWorkspaceResolver(Workspace) {
  return async (user, requestedId) => {
    const explicit = requestedId !== undefined;
    if (explicit && (typeof requestedId !== 'string' || !objectIdPattern.test(requestedId))) {
      throw new WorkspaceAccessError('INVALID_WORKSPACE', 400, 'The workspace identifier is invalid.');
    }

    const id = explicit ? requestedId : String(user.workspaceId ?? '');
    const workspace = objectIdPattern.test(id)
      ? await Workspace.findOne({ _id: id, 'members.userId': user._id })
        .select({ _id: 1, name: 1, members: { $elemMatch: { userId: user._id } } }).lean()
      : null;

    if (workspace) return { _id: workspace._id, name: workspace.name, accessId: workspace.members?.[0]?.accessId || null };
    if (explicit) {
      throw new WorkspaceAccessError('WORKSPACE_FORBIDDEN', 403, 'That workspace is not available to you.');
    }
    throw new WorkspaceAccessError('WORKSPACE_REQUIRED', 403, 'Choose an available workspace to continue.');
  };
}

export function createWorkspaceMiddleware(resolveWorkspace) {
  return async (req, res, next) => {
    try {
      req.workspace = await resolveWorkspace(req.user, req.headers['x-workspace-id']);
      return next();
    } catch (error) {
      if (error instanceof WorkspaceAccessError) {
        return res.status(error.status).json({ code: error.code, message: error.message });
      }
      return next(error);
    }
  };
}
