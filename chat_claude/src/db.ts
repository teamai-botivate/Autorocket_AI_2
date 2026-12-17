import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export type Queryable = Pick<pg.Pool, "query">;

export function createPool(connectionString: string, max = 5): pg.Pool {
	if (!connectionString) throw new Error("Database connection string is not configured");
	const pool = new Pool({
		connectionString,
		max,
		idleTimeoutMillis: 30_000,
		connectionTimeoutMillis: 10_000,
		ssl: connectionString.includes("rds.amazonaws.com") ? { rejectUnauthorized: false } : undefined,
	});
	pool.on("error", () => {
		/* idle client error: logged by pg consumers; never include the URL */
	});
	return pool;
}

/**
 * Runs fn inside a READ ONLY transaction with a statement timeout, then ALWAYS rolls back.
 * Even if the connected role could write, Postgres rejects writes in this transaction, so the
 * MCP layer stays read-only independent of the role's grants (defence in depth).
 */
export async function runReadOnly<T>(
	pool: pg.Pool,
	fn: (client: pg.PoolClient) => Promise<T>,
	timeoutMs = config.mcpStatementTimeoutMs,
): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN READ ONLY");
		await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
		await client.query("SET LOCAL idle_in_transaction_session_timeout = 30000");
		return await fn(client);
	} finally {
		try {
			await client.query("ROLLBACK");
		} catch {
			/* connection already broken */
		}
		client.release();
	}
}

let appPool: pg.Pool | undefined;
export const getAppPool = (): pg.Pool => (appPool ??= createPool(config.databaseUrl, 5));

let mcpPool: pg.Pool | undefined;
export const getMcpPool = (): pg.Pool => {
	if (!config.mcpDatabaseUrl) {
		throw new Error("MCP_DATABASE_URL is not configured (required in production)");
	}
	return (mcpPool ??= createPool(config.mcpDatabaseUrl, 5));
};

export async function closePools(): Promise<void> {
	await Promise.allSettled([appPool?.end(), mcpPool?.end()]);
}
