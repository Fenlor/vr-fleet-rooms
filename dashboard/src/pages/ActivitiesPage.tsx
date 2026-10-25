import { useState, type FormEvent } from "react";
import { api } from "../api";
import { useIsAdmin } from "../session";
import { useStore } from "../store";
import type { Activity } from "../types";

const TYPE_TEXT: Record<Activity["type"], string> = { app: "App", url: "Web / WebXR", video: "Video" };

export function ActivitiesPage() {
  const activities = useStore((s) => s.activities);
  const admin = useIsAdmin();
  const [type, setType] = useState<Activity["type"]>("app");
  const [label, setLabel] = useState("");
  const [target, setTarget] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const t = target.trim();
    try {
      await api.createActivity({
        type,
        label: label.trim(),
        ...(type === "app" ? { packageName: t } : type === "url" ? { url: t } : { videoPath: t }),
      });
      setLabel("");
      setTarget("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(a: Activity) {
    if (confirm(`Remove "${a.label}" from the catalogue?`)) await api.deleteActivity(a.id);
  }

  return (
    <div className="pad narrow">
      <h1 className="page-head">Activities</h1>
      <p className="muted">
        What instructors can launch. Apps must already be installed and enabled on the headsets through Meta HMS.
        {!admin && " Ask an admin to add or remove activities."}
      </p>

      {admin && (
        <form onSubmit={add} className="card stack">
          <h2>Add an activity</h2>
          <div className="row wrap">
            <label>
              Type
              <select value={type} onChange={(e) => setType(e.target.value as Activity["type"])}>
                <option value="app">App</option>
                <option value="url">Web / WebXR</option>
                <option value="video">Video</option>
              </select>
            </label>
            <label className="grow">
              Name shown to instructors
              <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} required />
            </label>
          </div>
          <label>
            {type === "app" ? "Android package name" : type === "url" ? "Web address" : "Video file path or URL on the headset"}
            <input
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={type === "app" ? "com.example.app" : type === "url" ? "https://…" : "/sdcard/Movies/intro.mp4"}
              className="mono"
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <div className="row end">
            <button className="primary" disabled={busy || !label.trim() || !target.trim()}>
              Add
            </button>
          </div>
        </form>
      )}

      {activities.length === 0 ? (
        <p className="empty">No activities yet.</p>
      ) : (
        <ul className="list">
          {activities.map((a) => (
            <li key={a.id}>
              <div>
                <strong>{a.label}</strong> <span className="tag">{TYPE_TEXT[a.type]}</span>
                <div className="mono small muted">{a.packageName ?? a.url ?? a.videoPath}</div>
              </div>
              {admin && (
                <button className="ghost danger" onClick={() => remove(a)}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
