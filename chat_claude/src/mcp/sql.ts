/**
 * SQL fallback (admins only). Used ONLY when the structured tools / query_metrics cannot answer.
 *
 * Claude's SQL is never trusted and never run as written:
 *  1. it is PARSED (pgsql-ast-parser); exactly one SELECT / UNION / WITH-SELECT is accepted;
 *  2. every table must be a registry table visible to this user's domains, unqualified (no schema);
 *     functions come from an allowlist; no parameters, no FOR UPDATE, no set-returning functions in FROM;
 *  3. the validated AST is RE-SERIALISED (comments and odd syntax cannot survive), and wrapped so that
 *     each referenced table name is shadowed by a tenant-scoped, column-restricted CTE:
 *        WITH "O2DOrder" AS (SELECT <exposed columns> FROM "O2DOrder" WHERE "tenantId" = $1 AND ...)
 *        SELECT * FROM (<validated query>) AS "_q" LIMIT n
 *     so the tenant filter, soft-delete rule and sensitive-column removal are applied by the server,
 *     not by the model;
 *  4. it runs through runReadOnly (READ ONLY transaction, statement timeout, rolled back) after an
 *     EXPLAIN cost check.
 */
import { parse, toSql, type Statement } from "pgsql-ast-parser";
import { ToolInputError, tenantPredicate, type Built } from "./query.js";
import type { Catalog } from "./schema.js";

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

export const MAX_SQL_CHARS = 4000;

/** Functions the model may call. Anything else (pg_*, set_config, dblink, lo_*, …) is rejected. */
export const ALLOWED_FUNCTIONS = new Set([
	"count", "sum", "avg", "min", "max", "coalesce", "nullif", "greatest", "least", "abs", "round", "ceil", "ceiling", "floor", "trunc", "power", "sqrt", "mod",
	"date_trunc", "date_part", "extract", "to_char", "age", "now", "current_date", "current_timestamp",
	"lower", "upper", "length", "trim", "ltrim", "rtrim", "substr", "substring", "left", "right", "replace", "concat", "concat_ws", "initcap", "split_part", "position",
	"string_agg", "array_agg", "bool_or", "bool_and", "stddev", "variance", "percentile_cont", "percentile_disc",
	"row_number", "rank", "dense_rank", "lag", "lead", "first_value", "last_value", "ntile",
	"to_date", "to_timestamp", "make_date",
]);

export interface PreparedSql extends Built {
	tables: string[];
	limit: number;
}

/** Collects every `with` CTE name declared anywhere in the AST (they are not table references). */
function cteNames(node: unknown, out = new Set<string>()): Set<string> {
	if (Array.isArray(node)) for (const n of node) cteNames(n, out);
	else if (node && typeof node === "object") {
		const o = node as Record<string, unknown>;
		if ((o.type === "with" || o.type === "with recursive") && Array.isArray(o.bind)) {
			for (const b of o.bind as { alias?: { name?: string } }[]) if (b.alias?.name) out.add(b.alias.name);
		}
		for (const v of Object.values(o)) cteNames(v, out);
	}
	return out;
}

/** Walks the AST generically; calls `visit` on every object node. Avoids depending on visitor hook names. */
function walk(node: unknown, visit: (n: Record<string, unknown>) => void): void {
	if (Array.isArray(node)) for (const n of node) walk(n, visit);
	else if (node && typeof node === "object") {
		const o = node as Record<string, unknown>;
		visit(o);
		for (const v of Object.values(o)) walk(v, visit);
	}
}

export function prepareSql(catalog: Catalog, userSql: string, tenantId: string, maxRows: number): PreparedSql {
	if (!tenantId) throw new Error("tenantId is required");
	const raw = (userSql ?? "").trim().replace(/;+\s*$/, "");
	if (!raw) throw new ToolInputError("The SQL is empty.");
	if (raw.length > MAX_SQL_CHARS) throw new ToolInputError(`The SQL is too long (max ${MAX_SQL_CHARS} characters). Simplify it.`);

	let stmts: Statement[];
	try {
		stmts = parse(raw);
	} catch {
		throw new ToolInputError('The SQL could not be parsed. Use plain PostgreSQL SELECT syntax and double-quote table/column names that contain capitals, e.g. "O2DOrder"."totalAmount".');
	}
	if (stmts.length !== 1) throw new ToolInputError("Send exactly one SELECT statement.");
	const st = stmts[0];
	if (!["select", "union", "union all", "with"].includes(st.type)) throw new ToolInputError("Only SELECT queries are allowed.");

	const ctes = cteNames(st);
	for (const n of ctes) {
		if (catalog.tables.has(n)) throw new ToolInputError(`Do not name a CTE "${n}": it clashes with a real table. Pick another name.`);
	}

	const used = new Set<string>();
	walk(st, (n) => {
		switch (n.type) {
			case "with recursive":
				throw new ToolInputError("Recursive queries are not allowed.");
			case "parameter":
				throw new ToolInputError("Query parameters ($1…) are not allowed; write literal values.");
			case "call": {
				const fn = n.function as { name?: string; schema?: string } | undefined;
				if (fn?.schema) throw new ToolInputError("Schema-qualified function calls are not allowed.");
				if (!fn?.name || !ALLOWED_FUNCTIONS.has(fn.name.toLowerCase())) {
					throw new ToolInputError(`Function "${fn?.name}" is not allowed. Allowed: ${[...ALLOWED_FUNCTIONS].join(", ")}.`);
				}
				break;
			}
			case "select":
				if (n.for) throw new ToolInputError("Row locking (FOR UPDATE/SHARE) is not allowed.");
				// A function used as a FROM item (generate_series, pg_sleep, …) is a set-returning call.
				for (const f of (n.from as { type?: string }[] | undefined) ?? []) {
					if (f.type === "call") throw new ToolInputError("Functions in FROM are not allowed.");
				}
				break;
			default:
		}
		// FROM item types: table (checked below), statement (sub-select), call (set-returning function), values
		if (n.type === "table" && n.name && typeof n.name === "object" && "name" in (n.name as object)) {
			const nm = n.name as { name: string; schema?: string };
			if (nm.schema) throw new ToolInputError(`Do not use schema names (${nm.schema}.${nm.name}); use plain table names.`);
			if (ctes.has(nm.name)) return;
			if (!catalog.tables.has(nm.name)) {
				const near = [...catalog.tables.keys()].find((t) => t.toLowerCase() === nm.name.toLowerCase());
				const hint = near ? ` Table names with capitals must be double-quoted, e.g. "${near}".` : "";
				throw new ToolInputError(`Table "${nm.name}" is not available to you.${hint} Call list_tables to see what you can query.`);
			}
			used.add(nm.name);
		}
	});
	if (used.size === 0) throw new ToolInputError("The query must read from at least one available table.");

	const values: unknown[] = [tenantId];
	const withParts: string[] = [];
	for (const name of used) {
		const t = catalog.tables.get(name);
		if (!t) continue;
		const cols = [...t.columns.keys()].map(q).join(", ");
		const where = [tenantPredicate(t)];
		if (t.def.softDelete) where.push(`${q(t.def.softDelete)} IS NULL`);
		withParts.push(`${q(name)} AS (SELECT ${cols} FROM ${q(name)} WHERE ${where.join(" AND ")})`);
	}
	const limit = Math.max(1, Math.floor(maxRows));
	// Re-serialised from the AST: comments / tricks in the original text cannot reach the database.
	const inner = toSql.statement(st);
	return {
		text: `WITH ${withParts.join(", ")} SELECT * FROM (${inner}) AS "_q" LIMIT ${limit + 1}`,
		values,
		tables: [...used],
		limit,
	};
}

/** Reads the planner's total cost from `EXPLAIN (FORMAT JSON)` output. */
export function planCost(explainRows: Record<string, unknown>[]): number {
	const plan = explainRows[0]?.["QUERY PLAN"] as { Plan?: { "Total Cost"?: number } }[] | undefined;
	const c = plan?.[0]?.Plan?.["Total Cost"];
	return typeof c === "number" ? c : 0;
}
