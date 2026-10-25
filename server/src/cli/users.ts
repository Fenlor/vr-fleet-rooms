/**
 * Manage dashboard users from the server machine (also the way back in if every admin is locked
 * out). Uses the same database settings as the server.
 *
 *   npm run users -- list
 *   npm run users -- add <email> <admin|instructor> [name...]   prints a temporary password
 *   npm run users -- password <email>                          new temporary password, signs them out
 *   npm run users -- reset-totp <email>                        clears two-step sign-in, signs them out
 *   npm run users -- disable <email> | enable <email>
 */
import { randomBytes } from "node:crypto";
import { Auth, type Role } from "../auth.js";
import { loadConfig } from "../config.js";
import { openDb } from "../db.js";

const [cmd, email, ...rest] = process.argv.slice(2);
const cfg = loadConfig();
const db = await openDb(cfg);
const auth = new Auth(db, cfg.auth);
const tempPassword = () => randomBytes(12).toString("base64url");

async function find(e: string | undefined) {
  if (!e) throw new Error("give the user's email");
  const u = await auth.userByEmail(e);
  if (!u) throw new Error(`no user ${e}`);
  return u;
}

try {
  switch (cmd) {
    case "list": {
      const users = await auth.listUsers();
      if (!users.length) console.log("no users");
      for (const u of users) {
        const flags = [u.totpEnabled ? "two-step" : "", u.disabled ? "DISABLED" : ""].filter(Boolean).join(", ");
        console.log(`${u.email.padEnd(32)} ${u.role.padEnd(10)} ${u.name ?? ""}${flags ? `  (${flags})` : ""}`);
      }
      break;
    }
    case "add": {
      const role = rest[0] as Role;
      if (!email || (role !== "admin" && role !== "instructor")) throw new Error("usage: add <email> <admin|instructor> [name]");
      const pw = tempPassword();
      await auth.createUser({ email, role, name: rest.slice(1).join(" ") || null, password: pw });
      console.log(`added ${email} (${role}); temporary password: ${pw}`);
      console.log("ask them to change it after signing in (top bar, their name).");
      break;
    }
    case "password": {
      const u = await find(email);
      const pw = tempPassword();
      await auth.updateUser(u.id, { password: pw });
      console.log(`new temporary password for ${u.email}: ${pw}`);
      break;
    }
    case "reset-totp": {
      const u = await find(email);
      await auth.updateUser(u.id, { resetTotp: true });
      console.log(`two-step sign-in cleared for ${u.email}; ${u.role === "admin" ? "they will be asked to set it up again" : "done"}`);
      break;
    }
    case "disable":
    case "enable": {
      const u = await find(email);
      await auth.updateUser(u.id, { disabled: cmd === "disable" });
      console.log(`${u.email} ${cmd}d`);
      break;
    }
    default:
      console.log("commands: list | add <email> <admin|instructor> [name] | password <email> | reset-totp <email> | disable <email> | enable <email>");
      process.exitCode = cmd ? 1 : 0;
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}
