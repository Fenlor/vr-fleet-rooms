import { existsSync, rmSync } from "node:fs";
import { loadConfig } from "./config.js";
import { startServer } from "./server.js";

const cfg = loadConfig();
const server = await startServer(cfg, { logger: false });
console.log(`VR Fleet control server on ${server.url}`);
console.log(`  database: ${cfg.databaseUrl ? "Postgres (DATABASE_URL)" : cfg.pgliteDir ? `embedded PGlite at ${cfg.pgliteDir}` : "embedded PGlite in memory"}`);
console.log(`  dashboard: ${cfg.dashboardDir ? `served from ${cfg.dashboardDir}` : "not built (run npm run build in dashboard/), API only"}`);
console.log(`  admins need two-step sign-in: ${cfg.auth.adminTotp === "required" ? "yes" : "no (ADMIN_TOTP=optional)"}`);
if (cfg.auth.off) console.log("  SIGN-IN OFF (AUTH=off): anyone who can reach this server has full admin control");
if (process.env.NODE_ENV !== "production") console.log("  dev secrets and first admin sign-in: data/dev-secrets.json");

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await server.close();
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void stop());

// A Windows service can't be sent Ctrl+C. STOP_FILE names a file whose appearance asks for the same
// clean stop (the database closed properly); deploy/windows/vrfleet.ps1 uses it.
const stopFile = process.env.STOP_FILE;
if (stopFile) {
  rmSync(stopFile, { force: true });
  setInterval(() => {
    if (existsSync(stopFile)) {
      rmSync(stopFile, { force: true });
      console.log("stop requested");
      void stop();
    }
  }, 1000).unref();
}
