import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api } from "../api";
import { tempPassword, useMe } from "../session";
import type { User } from "../types";
import { ago } from "../util";

/** Admins: who can sign in to the dashboard, and as what. */
export function UsersPage() {
  const me = useMe();
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A temporary password to read out once, after adding a user or resetting one. */
  const [shown, setShown] = useState<{ email: string; password: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setUsers(await api.users());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function act(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function resetPassword(u: User) {
    if (!confirm(`Give ${u.email} a new temporary password? This signs them out.`)) return;
    const password = tempPassword();
    await act(async () => {
      await api.updateUser(u.id, { password });
      setShown({ email: u.email, password });
    });
  }

  return (
    <div className="pad narrow">
      <h1 className="page-head">Users</h1>
      <p className="muted">
        Instructors run rooms. Admins also manage activities, headsets and users, and must use two-step sign-in.
      </p>

      <AddUser
        onAdded={(email, password) => {
          setShown({ email, password });
          void load();
        }}
      />

      {shown && (
        <div className="card password-reveal">
          <p>
            Temporary password for <strong>{shown.email}</strong>:
          </p>
          <p className="mono big">{shown.password}</p>
          <p className="muted small">Give it to them in person. It isn't shown again; they can change it after signing in.</p>
          <div className="row end">
            <button className="ghost" onClick={() => setShown(null)}>
              Done
            </button>
          </div>
        </div>
      )}

      {error && <p className="error">{error}</p>}
      {!users ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="table-wrap">
          <table className="fleet users">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Two-step</th>
                <th>Last sign-in</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const self = u.id === me.user.id;
                return (
                  <tr key={u.id} className={u.disabled ? "dim" : undefined}>
                    <td>
                      <strong>{u.name ?? u.email}</strong>
                      {self && <span className="tag">you</span>}
                      {u.disabled && <span className="tag">disabled</span>}
                      {u.name && <div className="muted small">{u.email}</div>}
                    </td>
                    <td>
                      <select
                        value={u.role}
                        disabled={self}
                        aria-label={`Role for ${u.email}`}
                        onChange={(e) => act(() => api.updateUser(u.id, { role: e.target.value as User["role"] }))}
                      >
                        <option value="instructor">Instructor</option>
                        <option value="admin">Admin</option>
                      </select>
                    </td>
                    <td className="small">
                      {u.totpEnabled ? "On" : <span className="muted">Off</span>}
                      {u.totpEnabled && !self && (
                        <button
                          className="link small"
                          onClick={() =>
                            confirm(`Clear two-step sign-in for ${u.email} (lost phone)? They set it up again at next sign-in.`) &&
                            act(() => api.updateUser(u.id, { resetTotp: true }))
                          }
                        >
                          {" "}
                          Reset
                        </button>
                      )}
                    </td>
                    <td className="small muted">{u.lastLoginAt ? ago(Date.parse(u.lastLoginAt)) : "never"}</td>
                    <td className="nowrap actions">
                      {!self && (
                        <>
                          <button className="ghost" onClick={() => resetPassword(u)}>
                            New password
                          </button>
                          <button className="ghost" onClick={() => act(() => api.updateUser(u.id, { disabled: !u.disabled }))}>
                            {u.disabled ? "Enable" : "Disable"}
                          </button>
                          <button
                            className="ghost danger"
                            onClick={() => confirm(`Delete ${u.email}? Their room history keeps their email.`) && act(() => api.deleteUser(u.id))}
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function AddUser({ onAdded }: { onAdded: (email: string, password: string) => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<User["role"]>("instructor");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const password = tempPassword();
    try {
      await api.createUser({ email: email.trim(), name: name.trim() || null, role, password });
      onAdded(email.trim(), password);
      setEmail("");
      setName("");
      setRole("instructor");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={add} className="card stack">
      <h2>Add a user</h2>
      <div className="row wrap">
        <label className="grow">
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required />
        </label>
        <label className="grow">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Optional" />
        </label>
        <label>
          Role
          <select value={role} onChange={(e) => setRole(e.target.value as User["role"])}>
            <option value="instructor">Instructor</option>
            <option value="admin">Admin</option>
          </select>
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="row end">
        <button className="primary" disabled={busy || !email.trim()}>
          Add and show temporary password
        </button>
      </div>
    </form>
  );
}
