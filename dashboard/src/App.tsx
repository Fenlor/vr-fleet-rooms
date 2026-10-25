import { useCallback, useEffect, useState } from "react";
import { auth, setSignedOutHandler } from "./api";
import { AccountDialog } from "./components/AccountDialog";
import { TotpSetup } from "./components/TotpSetup";
import { MeContext } from "./session";
import { connect, disconnect, useStore } from "./store";
import type { Me } from "./types";
import { useHashRoute } from "./util";
import { Login } from "./pages/Login";
import { RoomsPage } from "./pages/RoomsPage";
import { RoomPage } from "./pages/RoomPage";
import { FleetPage } from "./pages/FleetPage";
import { ActivitiesPage } from "./pages/ActivitiesPage";
import { SessionsPage } from "./pages/SessionsPage";
import { UsersPage } from "./pages/UsersPage";

const NAV = [
  ["rooms", "Rooms"],
  ["fleet", "Fleet"],
  ["activities", "Activities"],
  ["sessions", "Sessions"],
] as const;

type AuthState = { kind: "checking" } | { kind: "error" } | { kind: "signedOut" } | { kind: "signedIn"; me: Me };

export function App() {
  const [state, setState] = useState<AuthState>({ kind: "checking" });
  const connection = useStore((s) => s.connection);

  const refresh = useCallback(async () => {
    try {
      const me = await auth.me();
      setState(me ? { kind: "signedIn", me } : { kind: "signedOut" });
    } catch {
      setState({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    setSignedOutHandler(() => setState({ kind: "signedOut" }));
    void refresh();
  }, [refresh]);

  const ready = state.kind === "signedIn" && !state.me.totpSetupRequired;
  useEffect(() => {
    if (!ready) return;
    connect();
    return disconnect;
  }, [ready]);

  useEffect(() => {
    if (connection === "unauthorised") setState({ kind: "signedOut" });
  }, [connection]);

  async function signOut() {
    disconnect();
    await auth.logout().catch(() => {});
    setState({ kind: "signedOut" });
  }

  switch (state.kind) {
    case "checking":
      return <p className="muted pad">Loading…</p>;
    case "error":
      return (
        <div className="login">
          <div className="card stack">
            <p>Can't reach the control server.</p>
            <button onClick={() => void refresh()}>Try again</button>
          </div>
        </div>
      );
    case "signedOut":
      return <Login onSignedIn={() => void refresh()} />;
  }
  const me = state.me;
  return (
    <MeContext.Provider value={me}>
      {me.totpSetupRequired ? (
        <div className="login">
          <div className="card stack">
            <h1>Set up two-step sign-in</h1>
            <p className="muted">Admin accounts need a code from an authenticator app as well as the password.</p>
            <TotpSetup onDone={() => void refresh()} />
            <button className="ghost" onClick={signOut}>
              Sign out
            </button>
          </div>
        </div>
      ) : (
        <Shell me={me} onSignOut={signOut} onAccountChanged={() => void refresh()} />
      )}
    </MeContext.Provider>
  );
}

function Shell({ me, onSignOut, onAccountChanged }: { me: Me; onSignOut: () => void; onAccountChanged: () => void }) {
  const route = useHashRoute();
  const connection = useStore((s) => s.connection);
  const loaded = useStore((s) => s.loaded);
  const [account, setAccount] = useState(false);
  const section = route[0] ?? "rooms";
  const admin = me.user.role === "admin";
  const nav = admin ? [...NAV, ["users", "Users"] as const] : NAV;

  let page;
  if (!loaded) page = <p className="muted pad">Connecting to the control server…</p>;
  else if (section === "rooms" && route[1]) page = <RoomPage roomId={route[1]} />;
  else if (section === "fleet") page = <FleetPage />;
  else if (section === "activities") page = <ActivitiesPage />;
  else if (section === "sessions") page = <SessionsPage roomId={route[1]} />;
  else if (section === "users" && admin) page = <UsersPage />;
  else page = <RoomsPage />;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/rooms">
          VR Fleet Rooms
        </a>
        <nav>
          {nav.map(([key, label]) => (
            <a key={key} href={`#/${key}`} className={section === key ? "active" : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <span className={`conn conn-${connection}`} title="Connection to the control server">
          {connection === "open" ? "Live" : connection === "connecting" ? "Connecting" : "Reconnecting"}
        </span>
        <button className="ghost topbar-account" onClick={() => setAccount(true)} title="Your account">
          {me.user.name ?? me.user.email}
        </button>
        <button className="ghost" onClick={onSignOut}>
          Sign out
        </button>
      </header>
      <main>{page}</main>
      {account && (
        <AccountDialog
          onClose={() => setAccount(false)}
          onChanged={() => {
            setAccount(false);
            onAccountChanged();
          }}
        />
      )}
    </div>
  );
}
