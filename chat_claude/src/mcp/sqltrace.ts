import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Collects, per tool call, the SQL that ran - so ADMIN / SUPERADMIN users can see "how was this answered".
 * Scoped with AsyncLocalStorage because the agent runs several tool calls at once (Promise.all).
 * It records the query TEXT with its values inlined (so the tenant / filters are visible). It never records result rows.
 */
const store = new AsyncLocalStorage<string[]>();

const lit = (v: unknown): string => {
	if (v === null || v === undefined) return "NULL";
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (Array.isArray(v)) return `ARRAY[${v.map(lit).join(", ")}]`;
	return `'${String(v).replace(/'/g, "''")}'`;
};

/** Pure: "WHERE a = $1" + ["x"] -> "WHERE a = 'x'" (display only, never executed). */
export function inlineParams(text: string, values: unknown[]): string {
	return text.replace(/\$(\d+)/g, (m, n) => (Number(n) >= 1 && Number(n) <= values.length ? lit(values[Number(n) - 1]) : m)).replace(/\s+/g, " ").trim();
}

export function recordSql(text: string, values: unknown[] = []): void {
	const bucket = store.getStore();
	if (bucket && bucket.length < 20) bucket.push(inlineParams(text, values).slice(0, 3000));
}

export async function captureSql<T>(fn: () => Promise<T>): Promise<{ result: T; sql: string[] }> {
	const bucket: string[] = [];
	const result = await store.run(bucket, fn);
	return { result, sql: bucket };
}
