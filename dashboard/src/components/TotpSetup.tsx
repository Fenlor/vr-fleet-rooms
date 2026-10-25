import QRCode from "qrcode";
import { useEffect, useState, type FormEvent } from "react";
import { auth } from "../api";

/** Scan a QR code into an authenticator app, then confirm with a code. */
export function TotpSetup({ onDone }: { onDone: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void auth.totpSetup().then(
      async (s) => live && setSetup({ secret: s.secret, qr: await QRCode.toDataURL(s.uri, { margin: 1, width: 220 }) }),
      (e) => live && setError((e as Error).message),
    );
    return () => {
      live = false;
    };
  }, []);

  async function confirm(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await auth.totpEnable(code);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={confirm} className="stack">
      <ol className="steps">
        <li>Open an authenticator app on your phone (Microsoft Authenticator, Google Authenticator, 1Password…).</li>
        <li>Add an account and scan this code.</li>
        <li>Type the 6-digit code it shows.</li>
      </ol>
      {setup ? (
        <div className="totp-qr">
          <img src={setup.qr} alt="QR code for your authenticator app" width={220} height={220} />
          <details>
            <summary className="small">Can't scan? Enter this key instead</summary>
            <code className="mono totp-secret">{setup.secret.match(/.{1,4}/g)!.join(" ")}</code>
          </details>
        </div>
      ) : (
        !error && <p className="muted">Preparing…</p>
      )}
      <label>
        Code
        <input
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          className="code-input"
          required
        />
      </label>
      {error && <p className="error">{error}</p>}
      <div className="row end">
        <button className="primary" disabled={busy || !setup || code.length !== 6}>
          Turn on two-step sign-in
        </button>
      </div>
    </form>
  );
}
