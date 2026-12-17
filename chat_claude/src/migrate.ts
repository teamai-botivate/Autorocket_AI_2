import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAppPool } from "./db.js";
import { logger } from "./logger.js";

/**
 * Applies sql/NNN_*.sql at startup so no shell access is needed (same files `npm run db:init` uses).
 * Additive and idempotent only: creates schema `chat_claude` and its tables IF NOT EXISTS; never touches other schemas.
 * Disable with AUTO_DB_INIT=0. A pg advisory lock keeps two starting instances from racing.
 * Never throws: on failure it logs (no credentials) and the service still starts.
 */
export async function ensureSchema(): Promise<void> {
	if (process.env.AUTO_DB_INIT === "0") return logger.info("db init skipped (AUTO_DB_INIT=0)");
	const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "sql");
	const client = await getAppPool()
		.connect()
		.catch((e: Error) => {
			logger.error("db init: cannot connect", { message: e.message });
			return null;
		});
	if (!client) return;
	try {
		await client.query("SELECT pg_advisory_lock(7270011)");
		for (const f of readdirSync(dir).filter((n) => /^\d+_.*\.sql$/.test(n)).sort()) {
			await client.query(readFileSync(join(dir, f), "utf8"));
			logger.info("db init: applied", { file: f });
		}
	} catch (e) {
		logger.error("db init failed", { message: (e as Error).message });
	} finally {
		await client.query("SELECT pg_advisory_unlock(7270011)").catch(() => undefined);
		client.release();
	}
}
