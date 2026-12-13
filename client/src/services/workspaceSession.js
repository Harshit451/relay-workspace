export function createWorkspaceSession() {
  let current = { account: null, workspaceId: "" };
  return {
    get current() { return current; },
    start(accountId) {
      current = { account: accountId ? { id: accountId } : null, workspaceId: "" };
    },
    select(workspaceId) {
      if (workspaceId === current.workspaceId) return false;
      current = { account: current.account, workspaceId };
      return true;
    },
    isCurrent(view) { return view === current; },
    isSameAccount(view) { return Boolean(view.account && view.account === current.account); },
  };
}

export function selectAvailableWorkspace(workspaces, savedId, defaultId) {
  return workspaces.find((workspace) => String(workspace._id) === savedId)
    || workspaces.find((workspace) => String(workspace._id) === String(defaultId))
    || workspaces[0];
}

export function isWorkspaceSelectionError(error) {
  return ["INVALID_WORKSPACE", "WORKSPACE_FORBIDDEN", "WORKSPACE_REQUIRED"]
    .includes(error?.code || error?.data?.code);
}

export async function sendWorkspaceMessage({ payload, workspaceId, sendOverSocket, request, isSameAccount, canRetry = () => true }) {
  if (sendOverSocket) {
    try {
      return (await sendOverSocket(payload)).message;
    } catch (error) {
      if (isWorkspaceSelectionError(error)) throw error;
    }
  }
  if (!isSameAccount()) throw new Error("The account changed before the message could be sent.");
  if (!canRetry()) throw new Error("Your workspace membership ended before the message could be sent.");
  const { conversationId, ...message } = payload;
  return (await request('/api/channels/' + conversationId + '/messages', {
    workspaceId, method: "POST", body: JSON.stringify(message),
  })).message;
}
