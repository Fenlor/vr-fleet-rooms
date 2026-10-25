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

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await server.close();
    process.exit(0);
  });
}
