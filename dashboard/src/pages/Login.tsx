import { useState, type FormEvent } from "react";
import { ApiError, auth } from "../api";

/** Email and password, then the authenticator code when the account has two-step sign-in. */
export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await auth.login(email.trim(), password, needCode ? code.trim() : undefined);
      onSignedIn();
    } catch (err) {
      if (err instanceof ApiError && err.data?.needCode) {
        // Password accepted; the code is missing or wrong.
        if (needCode) setError(err.message);
        setNeedCode(true);
        setCode("");
      } else if (err instanceof ApiError) {
        setError(err.message);
        setNeedCode(false);
      } else setError("Can't reach the control server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form onSubmit={submit} className="card stack">
        <h1>VR Fleet Rooms</h1>
        {!needCode ? (
          <>
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus autoComplete="username" required />
            </label>
            <label>
              Password
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </label>
          </>
        ) : (
          <>
            <p className="muted">Enter the 6-digit code from your authenticator app.</p>
            <label>
              Code
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                className="code-input"
                required
              />
            </label>
          </>
        )}
        {error && <p className="error">{error}</p>}
        <div className="row between">
          {needCode ? (
            <button type="button" className="ghost" onClick={() => (setNeedCode(false), setError(null))}>
              Back
            </button>
          ) : (
            <span />
          )}
          <button className="primary" disabled={busy || (needCode ? code.length !== 6 : !email.trim() || !password)}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </div>
      </form>
    </div>
  );
}
