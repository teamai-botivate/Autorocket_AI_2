/**
 * Minimal JSON logger. Callers must never pass secrets, connection strings,
 * message bodies or tool argument VALUES: log identifiers, names and timings only.
 */
type Level = "debug" | "info" | "warn" | "error";
const SENSITIVE = /(authorization|password|secret|token|api[_-]?key|connection|database_?url)/i;

function scrub(v: unknown): unknown {
	if (!v || typeof v !== "object") return v;
	if (v instanceof Error) return { name: v.name, message: v.message };
	return Object.fromEntries(
		Object.entries(v as Record<string, unknown>).map(([k, val]) => [
			k,
			SENSITIVE.test(k) ? "[redacted]" : scrub(val),
		]),
	);
}

function write(level: Level, msg: string, ctx?: Record<string, unknown>) {
	if (process.env.NODE_ENV === "test") return;
	const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...(scrub(ctx) as object) });
	(level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
}

export const logger = {
	debug: (m: string, c?: Record<string, unknown>) => write("debug", m, c),
	info: (m: string, c?: Record<string, unknown>) => write("info", m, c),
	warn: (m: string, c?: Record<string, unknown>) => write("warn", m, c),
	error: (m: string, c?: Record<string, unknown>) => write("error", m, c),
};
