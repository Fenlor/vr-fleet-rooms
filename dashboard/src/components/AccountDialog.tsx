import { useState, type FormEvent } from "react";
import { auth } from "../api";
import { useMe } from "../session";
import { Modal } from "./Modal";
import { TotpSetup } from "./TotpSetup";

/** The signed-in user's own account: password and two-step sign-in. */
export function AccountDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const me = useMe();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const canTurnOff = me.user.totpEnabled && !(me.user.role === "admin" && me.adminTotp === "required");

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNote(null);
    if (next !== again) return setError("The new passwords don't match.");
    setBusy(true);
    try {
      await auth.changePassword(current, next);
      setCurrent("");
      setNext("");
      setAgain("");
      setNote("Password changed. Your other sign-ins have been ended.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    const pw = prompt("Your password, to turn off two-step sign-in:");
    if (!pw) return;
    try {
      await auth.totpDisable(pw);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <Modal title="Your account" onClose={onClose}>
      <div className="stack">
        <p>
          <strong>{me.user.name ?? me.user.email}</strong>
          <span className="muted"> · {me.user.email} · </span>
          <span className="tag">{me.user.role === "admin" ? "Admin" : "Instructor"}</span>
        </p>

        <h3>Two-step sign-in</h3>
        {settingUp ? (
          <TotpSetup onDone={() => (setSettingUp(false), onChanged())} />
        ) : me.user.totpEnabled ? (
          <div className="row between">
            <span>On. You enter a code from your authenticator app when you sign in.</span>
            {canTurnOff && (
              <button className="ghost" onClick={turnOff}>
                Turn off
              </button>
            )}
          </div>
        ) : (
          <div className="row between">
            <span className="muted">Off.</span>
            <button onClick={() => setSettingUp(true)}>Set up</button>
          </div>
        )}

        <h3>Change password</h3>
        <form onSubmit={changePassword} className="stack">
          <label>
            Current password
            <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
          </label>
          <label>
            New password <span className="muted small">(at least 10 characters)</span>
            <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={10} required />
          </label>
          <label>
            New password again
            <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required />
          </label>
          {error && <p className="error">{error}</p>}
          {note && <p className="muted">{note}</p>}
          <div className="row end">
            <button className="primary" disabled={busy || !current || next.length < 10 || !again}>
              Change password
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}
