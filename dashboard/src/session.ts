import { createContext, useContext } from "react";
import type { Me } from "./types";

/** The signed-in user, provided by App once sign-in is complete. */
export const MeContext = createContext<Me | null>(null);

export function useMe(): Me {
  const me = useContext(MeContext);
  if (!me) throw new Error("useMe outside a signed-in page");
  return me;
}

export const useIsAdmin = () => useMe().user.role === "admin";

/**
 * A temporary password for a new user or a reset, easy to read out (no 0/o, 1/l/i): three groups
 * of four from 31 characters, about 59 bits. They change it after signing in.
 */
export function tempPassword(): string {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const rnd = new Uint32Array(12);
  crypto.getRandomValues(rnd);
  const s = [...rnd].map((n) => chars[n % chars.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
