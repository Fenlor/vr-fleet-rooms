import { useState, type FormEvent } from "react";
import { api } from "../api";
import { Modal } from "./Modal";

export function MessageDialog({
  roomId,
  deviceIds,
  count,
  onClose,
}: {
  roomId: string;
  deviceIds?: string[];
  count: number;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [seconds, setSeconds] = useState(8);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.message(roomId, text.trim(), seconds, deviceIds);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal title={`Message ${count} headset${count === 1 ? "" : "s"}`} onClose={onClose}>
      <form onSubmit={send} className="stack">
        <label>
          Text shown in the headset
          <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={200} rows={3} autoFocus required />
        </label>
        <label>
          Show for
          <select value={seconds} onChange={(e) => setSeconds(Number(e.target.value))}>
            {[5, 8, 15, 30, 60].map((s) => (
              <option key={s} value={s}>
                {s} seconds
              </option>
            ))}
          </select>
        </label>
        {error && <p className="error">{error}</p>}
        <div className="row end">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !text.trim()}>
            Send
          </button>
        </div>
      </form>
    </Modal>
  );
}
