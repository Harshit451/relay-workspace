import { useEffect, useState } from "react";
import { Copy, UserPlus } from "lucide-react";
import Modal from "../Modal.jsx";
import { request } from "../../services/api.js";

function InviteModal({ workspaceId, onClose, onInvited }) {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [codeState, setCodeState] = useState(null);
  const [savingCode, setSavingCode] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let active = true;
    request("/api/workspaces/current", { workspaceId })
      .then(({ workspace }) => { if (active) setCodeState(workspace); })
      .catch((requestError) => { if (active) setError(requestError.message); });
    return () => { active = false; };
  }, [workspaceId]);

  const updateCode = async (action) => {
    if (action === "rotate" && !window.confirm("Replace this invite code? The old code will stop working.")) return;
    if (action === "revoke" && !window.confirm("Disable joining by code for this workspace?")) return;
    setError("");
    setMessage("");
    setSavingCode(true);
    try {
      const { invitation } = await request("/api/workspaces/current/invite-code", {
        workspaceId, method: "PATCH", body: JSON.stringify({ action }),
      });
      setCodeState(invitation);
      setCopied(false);
      setMessage(action === "revoke" ? "Joining by code is disabled." : "New invite code is ready.");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSavingCode(false);
    }
  };
  const inviteCode = codeState?.inviteCode || "";
  const submit = async (event) => {
    event.preventDefault();
    setError("");
    setMessage("");
    try {
      const data = await request("/api/invites", {
        workspaceId,
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setMessage(data.message);
      if (data.person) onInvited?.(data);
      setEmail("");
    } catch (requestError) {
      setError(requestError.message);
    }
  };
  return (
    <Modal title="Invite a teammate" onClose={onClose}>
      <form className="modal-form" onSubmit={submit}>
        <p className="modal-copy">
          Invite by email, or share this code so they can join right away.
        </p>
        <label>
          Workspace invite code
          <div className="invite-code-row"><input readOnly value={inviteCode} /><button className="secondary-button" type="button" disabled={!inviteCode || savingCode} onClick={async () => {
            try { await navigator.clipboard.writeText(inviteCode); setCopied(true); }
            catch { setError("Could not copy the invite code."); }
          }}>{copied ? "Copied" : <><Copy size={15} /> Copy</>}</button></div>
        </label>
        {codeState && <p className="modal-copy">Joining by code is {codeState.inviteCodeEnabled ? "enabled" : "disabled"}.</p>}
        {codeState?.canManageInviteCode && (
          <div className="invite-code-row">
            {codeState.inviteCodeEnabled ? <>
              <button type="button" className="secondary-button" disabled={savingCode} onClick={() => updateCode("rotate")}>Rotate code</button>
              <button type="button" className="secondary-button" disabled={savingCode} onClick={() => updateCode("revoke")}>Disable code</button>
            </> : <button type="button" className="secondary-button" disabled={savingCode} onClick={() => updateCode("enable")}>Generate code</button>}
          </div>
        )}
        <label>
          Email address
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="teammate@company.com"
            required
          />
        </label>
        {message && <div className="success-message">{message}</div>}
        {error && <div className="form-error">{error}</div>}
        <button className="primary-button" type="submit">
          Invite teammate <UserPlus size={16} />
        </button>
      </form>
    </Modal>
  );
}
export default InviteModal;
