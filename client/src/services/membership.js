import { request } from "./api.js";

const current = "/api/workspaces/current";
const send = (path, workspaceId, method, body) =>
  request(path, { method, workspaceId, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const segment = (id) => encodeURIComponent(id);
const page = ({ before, limit, status, workspaceId } = {}) => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ before, limit, status, workspaceId })) {
    if (value !== undefined) query.set(key, value);
  }
  return query.size ? "?" + query : "";
};

export const membership = {
  ownHistory: (options) => send("/api/membership/history" + page(options), null, "GET"),
  workspaceHistory: (workspaceId, options) => send(current + "/membership/history" + page(options), workspaceId, "GET"),
  requestLeave: (workspaceId, reason) => send(current + "/leave-requests", workspaceId, "POST", { reason }),
  cancelLeave: (workspaceId, id) => send(current + "/leave-requests/" + segment(id) + "/cancel", workspaceId, "POST"),
  decideLeave: (workspaceId, id, status, reason) =>
    send(current + "/leave-requests/" + segment(id) + "/decision", workspaceId, "POST", { status, reason }),
  remove: (workspaceId, id, reason) => send(current + "/members/" + segment(id), workspaceId, "DELETE", { reason }),
  reauthorize: (workspaceId, id, reason) => send(current + "/members/" + segment(id) + "/reauthorize", workspaceId, "POST", { reason }),
};
