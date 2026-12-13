import RelayScene from "./RelayScene.jsx";
import { useState } from "react";
import { request } from "../services/api.js";

function AuthScreen({ onAuthenticated }) {
  const [mode, setMode] = useState("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [waitingForServer, setWaitingForServer] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event) => {
    event?.preventDefault();
    setBusy(true);
    setError("");
    setWaitingForServer(false);
    const wakeTimer = window.setTimeout(() => setWaitingForServer(true), 1800);
    try {
      const data = await request(
        `/api/auth/${mode === "login" ? "login" : "signup"}`,
        { method: "POST", body: JSON.stringify({ name, email, password }), timeoutMs: 70000 },
      );
      localStorage.setItem("relay_token", data.token);
      onAuthenticated(data.user);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      window.clearTimeout(wakeTimer);
      setBusy(false);
      setWaitingForServer(false);
    }
  };

  return (
    <div className="auth-shell">
      <div className="auth-visual">
        <div className="auth-brand">
          <span className="brand-mark" aria-hidden="true" />
          <span>relay</span>
        </div>
        <RelayScene />
        <div className="auth-quote">
          <h1>One space. <span>Every thread.</span></h1>
          <p>Bring your team’s channels, messages and files together.</p>
        </div>
      </div>
      <div className="auth-card">
        <div className="auth-card-inner">
          <p className="eyebrow">Relay workspace</p>
          <h2>
            {mode === "login"
              ? "Welcome back"
              : "Create your account"}
          </h2>
          <p className="auth-subtitle">
            {mode === "login"
              ? "Sign in to pick up where your team left off."
              : "Bring your team conversations into one clear place."}
          </p>
          <form onSubmit={submit} className="auth-form">
            {mode === "signup" && (
              <label>
                Name
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Your name"
                  autoComplete="name"
                  required
                />
              </label>
            )}
            <label>
              Email
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@company.com"
                autoComplete="email"
                required
              />
            </label>
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="At least 8 characters"
                autoComplete={
                  mode === "login" ? "current-password" : "new-password"
                }
                minLength={8}
                required
              />
            </label>
            {error && (
              <>
                <div className="form-error" role="alert">{error}</div>
                <button className="secondary-button auth-retry" type="button" onClick={() => void submit()}>Retry connection</button>
              </>
            )}
            <button className="primary-button" type="submit" disabled={busy}>
              {busy
                ? waitingForServer ? "Waking server…" : "Connecting…"
                : mode === "login"
                  ? "Sign in"
                  : "Create account"}
              <span aria-hidden="true">→</span>
            </button>
          </form>
          <div className="auth-switch">
            <span>
              {mode === "login" ? "New to relay?" : "Already have an account?"}
            </span>
            <button
              type="button"
              onClick={() => {
                setMode(mode === "login" ? "signup" : "login");
                setError("");
              }}
            >
              {mode === "login" ? "Create an account" : "Sign in instead"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default AuthScreen;
