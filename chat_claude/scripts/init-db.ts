/**
 * Applies every sql/NNN_*.sql in order (additive: schema `chat_claude` only; all statements are idempotent).
 * Refuses to run without --yes, and prints only the host/database (never credentials).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config.js";
import { closePools, getAppPool } from "../src/db.js";

if (!process.argv.includes("--yes")) {
	console.error("This will CREATE SCHEMA chat_claude (additive) in the configured database.\nRe-run with --yes after reviewing the files in sql/.");
	process.exit(1);
}
const u = new URL(config.databaseUrl);
console.log(`Target: ${u.hostname}:${u.port || 5432}${u.pathname}`);
if (config.isProd) console.log("NODE_ENV=production — make sure this is intended.");
const pool = getAppPool();
for (const f of readdirSync(join(process.cwd(), "sql")).filter((n) => /^\d+_.*\.sql$/.test(n)).sort()) {
	await pool.query(readFileSync(join(process.cwd(), "sql", f), "utf8"));
	console.log(`applied ${f}`);
}
console.log("chat_claude schema is ready.");
await closePools();
