import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { membership } from "../../services/membership.js";
import { getId } from "../../lib/format.js";

const actions = {
  request: ["Request to leave", "Your access remains active until the owner approves your request.", "Leave request sent."],
  cancel: ["Cancel request", "You will stay in the workspace.", "Leave request cancelled."],
  approved: ["Approve", "Approval ends this member’s workspace and private conversation access.", "Leave request approved."],
  rejected: ["Reject", "The member will keep workspace access.", "Leave request rejected."],
  remove: ["Remove member", "Access ends immediately. Only a workspace owner can authorize rejoining.", "Member removed."],
  restore: ["Authorize rejoining", "This restores public workspace access immediately. Previous private conversations and administrative roles stay unavailable.", "Public workspace access restored."],
};

function HistoryEntry({ item, name, children }) {
  return <article>
    <strong>{name}</strong>
    <div>{item.kind === "leave" ? "Leave request" : "Membership"} · {item.status}</div>
    <time>{new Date(item.createdAt).toLocaleString()}</time>
    {item.reason && <p>{item.reason}</p>}
    {item.kind === "leave" && item.decidedAt && <time>Updated {new Date(item.decidedAt).toLocaleString()}</time>}
    {item.decisionReason && <p>Decision · {item.decisionReason}</p>}
    {children}
  </article>;
}

export default function MembershipModal({ workspace, workspaces, userId, socket, onClose, onRefresh }) {
  const dialog = useRef(null);
  const workspaceId = workspace?._id;
  const roster = new Map(workspace?.members.map((row) => [getId(row.userId), row]));
  const role = roster.get(userId)?.role;
  const owner = role === "owner";
  const historyScope = workspace || workspaces;
  const [items, setItems] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [action, setAction] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const reload = () => setRevision((value) => value + 1);

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  useEffect(() => {
    const node = dialog.current;
    node.scrollTop = 0;
    (node.querySelector("textarea") || node.querySelector("h2")).focus();
  }, [action]);

  useEffect(() => {
    const notice = ({ sourceType }) => {
      if (sourceType === "workspace-owner" || sourceType === "account") reload();
    };
    socket?.on("notification:new", notice);
    socket?.on("connect", reload);
    window.addEventListener("focus", reload);
    return () => {
      socket?.off("notification:new", notice);
      socket?.off("connect", reload);
      window.removeEventListener("focus", reload);
    };
  }, [socket]);

  useEffect(() => {
    let current = true;
    async function load() {
      // A pending leave or a still-blocked removal can predate the first page.
      const records = [];
      let before;
      do {
        const options = { limit: 50, before };
        const page = owner
          ? await membership.workspaceHistory(workspaceId, options)
          : await membership.ownHistory({ ...options, workspaceId });
        if (!current) return;
        records.push(...page.decisions);
        before = page.nextCursor;
      } while (before);
      setItems(records);
      setLoadError("");
    }
    load().catch((err) => {
      if (current) {
        setItems(null);
        setLoadError(err.message);
      }
    });
    return () => { current = false; };
  }, [historyScope, workspaceId, owner, revision, socket]);

  const pending = items?.filter((item) => item.status === "pending") || [];
  const removed = new Map();
  // Newest first. Only the latest access change for each account matters.
  for (const item of items || []) {
    if (item.kind !== "leave" && !removed.has(item.userId)) removed.set(item.userId, item);
  }
  const blocked = [...removed.values()].filter((item) => item.kind === "removal" && !roster.has(item.userId));
  const available = action && items && (
    action.type === "remove" ? owner && roster.get(action.id)?.role === "member" :
    action.type === "restore" ? owner && blocked.some((item) => item.userId === action.id) :
    action.type === "request" ? role === "member" && !pending.length :
    pending.some((item) => item._id === action.id)
  );
  const person = (id) => roster.get(id)?.userId?.name || `Account ${id}`;
  const label = (item) => owner ? person(item.userId)
    : workspaces.find((entry) => entry._id === item.workspaceId)?.name || `Workspace ${item.workspaceId}`;
  const button = (type, id, name) => <button className="secondary-button" type="button" onClick={() => {
    setSuccess("");
    setError("");
    setAction({ type, id, name });
  }}>{actions[type][0]}</button>;

  async function submit(event) {
    event.preventDefault();
    if (busy || !available) return;
    const { type, id } = action;
    const reason = String(new FormData(event.currentTarget).get("reason") || "").trim();
    if (type === "request" && !reason) return setError("Enter a reason for leaving.");
    setBusy(true);
    setError("");
    try {
      if (type === "request") await membership.requestLeave(workspaceId, reason);
      else if (type === "cancel") await membership.cancelLeave(workspaceId, id);
      else if (type === "remove") await membership.remove(workspaceId, id, reason);
      else if (type === "restore") await membership.reauthorize(workspaceId, id, reason);
      else await membership.decideLeave(workspaceId, id, type, reason);
      setSuccess(actions[type][2]);
      setItems(null);
      setAction(null);
      reload();
      onRefresh();
    } catch (err) {
      setError(err.code === "GROUP_ADMIN_REQUIRED"
        ? "Ask the current private group admin to promote another eligible group member to admin, then try again."
        : err.message);
      reload();
      if (err.status === 403 || err.status === 409) onRefresh();
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    if (busy) return;
    if (action) setAction(null);
    else onClose();
  };
  return <dialog ref={dialog} className="modal-card membership-dialog" aria-labelledby="membership-title"
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <header className="modal-header">
      <h2 id="membership-title" tabIndex={-1}>{action ? actions[action.type][0] : workspace ? "Workspace membership" : "My membership history"}</h2>
      <button className="icon-button" disabled={busy} aria-label="Close" onClick={close}><X size={18} /></button>
    </header>
    {workspace && <p>{workspace.name} · {owner ? "Owner" : "Member"}</p>}
    {action ? <form className="modal-form" onSubmit={submit}>
      <strong>{action.name}</strong>
      <p>{actions[action.type][1]}</p>
      {action.type !== "cancel" && <label>Reason {action.type !== "request" && "(optional)"}
        <textarea name="reason" rows={3} maxLength={500} required={action.type === "request"} disabled={busy} />
      </label>}
      {error && <div className="form-error" role="alert">{error}</div>}
      {!available && !busy && <p role="alert">{loadError || "Membership changed. Go back to review the latest status."}</p>}
      <div className="membership-actions">
        <button className="secondary-button" type="button" disabled={busy} onClick={close}>Back</button>
        <button className="primary-button" disabled={busy || !available}>{busy ? "Saving…" : actions[action.type][0]}</button>
      </div>
    </form> : <>
      {success && <p role="status" className="success-message">{success}</p>}
      {loadError ? <div className="form-error" role="alert">{loadError} <button className="secondary-button" onClick={reload}>Retry</button></div>
        : !items ? <p role="status">Loading membership history…</p> : <>
          {role === "member" && <>
            <p>{actions.request[1]}</p>
            {!pending.length && button("request")}
          </>}
          {workspace && <>
            <h3>Pending leave requests ({pending.length})</h3>
            {pending.map((item) => <HistoryEntry key={item._id} item={item} name={label(item)}>
              <div className="membership-actions">
                {owner ? <>{button("approved", item._id, label(item))}{button("rejected", item._id, label(item))}</>
                  : button("cancel", item._id, label(item))}
              </div>
            </HistoryEntry>)}
          </>}
          {owner && <>
            <h3>Members</h3>
            {[...roster].map(([id, row]) => id && <article key={id}>
              <strong>{person(id)} · {row.role === "owner" ? "Owner" : "Member"}</strong>
              <p>{row.userId.email}</p>
              {row.role === "member" && id !== userId && button("remove", id, row.userId.name + " · " + row.userId.email)}
            </article>)}
            <h3>Removed members ({blocked.length})</h3>
            {blocked.map((item) => <HistoryEntry key={item._id} item={item} name={label(item)}>
              {button("restore", item.userId, label(item))}
            </HistoryEntry>)}
          </>}
          <h3>History</h3>
          {!items.length && <p>No membership activity yet.</p>}
          {items.map((item) => <HistoryEntry key={item._id} item={item} name={label(item)} />)}
        </>}
    </>}
  </dialog>;
}
