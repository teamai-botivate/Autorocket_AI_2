/**
 * Database MCP server. One instance is created PER CHAT TURN, bound to the verified principal:
 * tenantId / allowed domains are closed over here and are NOT tool parameters, so the model can
 * neither see nor change them. Reachable in-process (InMemoryTransport, used by the chat service)
 * or over stdio (src/mcp/stdio.ts, for MCP Inspector / Claude Desktop in local development).
 */
import { recordSql } from "./sqltrace.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type pg from "pg";
import { z } from "zod";
import { config } from "../config.js";
import { runReadOnly } from "../db.js";
import { logger } from "../logger.js";
import { describeDefinition, measuresFor, previousRange, resolveFilters, suggestMeasures, type MeasureDef } from "./measures.js";
import {
	BUCKETS, FILTER_OPS, METRICS, ToolInputError, buildAggregate, buildById, buildCount, buildGroup, buildSearch, getColumn, getTable, sanitizeRows,
	type Filter,
} from "./query.js";
import type { Domain } from "./registry.js";
import type { Catalog } from "./schema.js";
import { ALLOWED_FUNCTIONS, planCost, prepareSql } from "./sql.js";

export interface McpContext {
	tenantId: string;
	userId: string;
	/** Verified role from the token + DB re-check. Only ADMIN / SUPERADMIN get the SQL fallback tool. */
	role?: string;
	allowedDomains: Set<Domain>;
	pool: pg.Pool;
	getCatalog: () => Promise<Catalog>;
	/** Optional hook for audit logging of each tool execution (never receives argument values). */
	onToolRun?: (e: { tool: string; ok: boolean; ms: number; rows?: number; table?: string }) => void;
}

const filterSchema = z.object({
	column: z.string().max(80),
	op: z.enum(FILTER_OPS),
	value: z.union([z.string().max(200), z.number(), z.boolean(), z.array(z.union([z.string().max(200), z.number()])).max(50)]).optional(),
	value2: z.union([z.string().max(200), z.number()]).optional(),
}).strict();

const dateRange = {
	date_from: z.string().max(30).optional().describe("Inclusive start date, ISO e.g. 2026-03-01"),
	date_to: z.string().max(30).optional().describe("Inclusive end date, ISO e.g. 2026-03-31"),
	date_column: z.string().max(80).optional().describe("Date column to apply the range to (defaults to the table's main date column)"),
};

const text = (obj: unknown, isError = false) => ({
	content: [{ type: "text" as const, text: JSON.stringify(obj) }],
	...(isError ? { isError: true } : {}),
});

type Payload = { payload: unknown; rows?: number };

export function createDbMcpServer(ctx: McpContext): McpServer {
	const server = new McpServer({ name: "autorocket-database", version: "1.0.0" });

	/** Catalog restricted to what this principal's domains allow. */
	const visible = async (): Promise<Catalog> => {
		const full = await ctx.getCatalog();
		const tables = new Map([...full.tables].filter(([, t]) => ctx.allowedDomains.has(t.def.domain)));
		return { tables, fks: full.fks.filter((f) => tables.has(f.table) && tables.has(f.refTable)) };
	};

	/** Wraps a handler with validation-error mapping, timing, audit hook and a hard timeout. */
	// biome-ignore lint/suspicious/noExplicitAny: args are validated by the zod input schema before the handler runs
	const guarded = (tool: string, fn: (a: any, cat: Catalog) => Promise<Payload>) =>
		// biome-ignore lint/suspicious/noExplicitAny: see above
		async (args: any) => {
			const t0 = Date.now();
			const table = typeof args?.table === "string" ? args.table : undefined;
			let timer: NodeJS.Timeout | undefined;
			try {
				const cat = await visible();
				const r = await Promise.race([
					fn(args ?? {}, cat),
					new Promise<never>((_, rej) => {
						timer = setTimeout(() => rej(new ToolInputError("The database took too long. Narrow the filters or date range.")), config.toolTimeoutMs);
					}),
				]);
				ctx.onToolRun?.({ tool, ok: true, ms: Date.now() - t0, rows: r.rows, table });
				return text(r.payload);
			} catch (e) {
				ctx.onToolRun?.({ tool, ok: false, ms: Date.now() - t0, table });
				if (e instanceof ToolInputError) return text({ error: e.message }, true);
				// Never leak driver / SQL detail to the model or the user.
				const code = (e as { code?: string }).code;
				logger.error("mcp tool failed", { tool, code, name: (e as Error).name });
				return text({ error: code === "57014" ? "The query timed out. Narrow the filters or date range." : "The database request failed." }, true);
			} finally {
				clearTimeout(timer);
			}
		};

	const query = (sql: { text: string; values: unknown[] }) => {
		recordSql(sql.text, sql.values);
		return runReadOnly(ctx.pool, (c) => c.query(sql.text, sql.values)).then((r) => r.rows as Record<string, unknown>[]);
	};

	server.registerTool("list_tables", {
		description: "List the business tables you can query (name, domain, what it holds, main date column). Call this first when unsure which table has the data.",
		inputSchema: {},
	}, guarded("list_tables", async (_a, cat) => ({
		payload: {
			tables: [...cat.tables.values()].map((t) => ({ name: t.def.name, domain: t.def.domain, description: t.def.description, date_column: t.def.dateColumn ?? null })),
		},
	})));

	server.registerTool("describe_table", {
		description: "Describe one table: its columns with types, allowed enum values, and the main date column. Use before filtering so column names and status values are exact.",
		inputSchema: { table: z.string().max(80) },
	}, guarded("describe_table", async (a, cat) => {
		const t = getTable(cat, a.table);
		return {
			payload: {
				table: t.def.name,
				description: t.def.description,
				date_column: t.def.dateColumn ?? null,
				columns: [...t.columns.values()].map((c) => ({ name: c.name, type: c.kind, ...(c.enumValues ? { values: c.enumValues } : {}) })),
			},
		};
	}));

	server.registerTool("get_relationships", {
		description: "Foreign-key relationships between queryable tables, to learn how to link records (e.g. O2DOrder.customerId → O2DCustomer.id). Optionally limit to one table.",
		inputSchema: { table: z.string().max(80).optional() },
	}, guarded("get_relationships", async (a, cat) => {
		if (a.table) getTable(cat, a.table);
		const rel = cat.fks.filter((f) => !a.table || f.table === a.table || f.refTable === a.table);
		return { payload: { relationships: rel.map((f) => ({ from: `${f.table}.${f.column}`, to: `${f.refTable}.${f.refColumn}` })) } };
	}));

	server.registerTool("search_records", {
		description: `Search and list rows of a table with filters, optional free-text search, sorting and pagination. Returns at most ${config.mcpMaxRows} rows per call; use offset to page. Dates are ISO strings.`,
		inputSchema: {
			table: z.string().max(80),
			columns: z.array(z.string().max(80)).max(25).optional().describe("Columns to return (default: first 20)"),
			filters: z.array(filterSchema).max(10).optional(),
			search: z.string().max(100).optional().describe("Case-insensitive text matched against text columns"),
			search_columns: z.array(z.string().max(80)).max(8).optional(),
			order_by: z.string().max(80).optional(),
			direction: z.enum(["asc", "desc"]).optional(),
			limit: z.number().int().min(1).max(config.mcpMaxRows).optional(),
			offset: z.number().int().min(0).max(10000).optional(),
			...dateRange,
		},
	}, guarded("search_records", async (a, cat) => {
		const b = buildSearch(cat, a, ctx.tenantId, config.mcpMaxRows);
		const { rows, truncated } = sanitizeRows(await query(b));
		return { rows: rows.length, payload: { table: a.table, returned: rows.length, limit: b.limit, offset: a.offset ?? 0, has_more: rows.length === b.limit || truncated, truncated, rows } };
	}));

	server.registerTool("count_records", {
		description: "Count rows matching filters / a date range.",
		inputSchema: { table: z.string().max(80), filters: z.array(filterSchema).max(10).optional(), ...dateRange },
	}, guarded("count_records", async (a, cat) => {
		const [r] = await query(buildCount(cat, a, ctx.tenantId));
		return { payload: { table: a.table, count: Number(r?.count ?? 0) } };
	}));

	const aggShape = {
		table: z.string().max(80),
		metric: z.enum(METRICS),
		column: z.string().max(80).optional().describe("Numeric column for sum/avg/min/max (not needed for count)"),
		filters: z.array(filterSchema).max(10).optional(),
		...dateRange,
	};

	server.registerTool("aggregate_records", {
		description: "Compute one number over matching rows: count, sum, avg, min or max (e.g. total order value this month).",
		inputSchema: aggShape,
	}, guarded("aggregate_records", async (a, cat) => {
		const [r] = await query(buildAggregate(cat, a, ctx.tenantId));
		return { payload: { table: a.table, metric: a.metric, column: a.column ?? null, value: r?.value ?? null, rows_considered: Number(r?.row_count ?? 0) } };
	}));

	server.registerTool("group_records", {
		description: "Group rows by a column (or a date bucket) and compute a metric per group, e.g. sales by customer, orders per month, stock by group. Top groups first.",
		inputSchema: {
			...aggShape,
			group_by: z.string().max(80),
			bucket: z.enum(BUCKETS).optional().describe("For date group_by: day|week|month|quarter|year"),
			order: z.enum(["value_desc", "value_asc", "group_asc", "group_desc"]).optional(),
			limit: z.number().int().min(1).max(100).optional(),
		},
	}, guarded("group_records", async (a, cat) => {
		const b = buildGroup(cat, a, ctx.tenantId, config.mcpMaxRows);
		const { rows } = sanitizeRows(await query(b));
		return { rows: rows.length, payload: { table: a.table, group_by: a.group_by, metric: a.metric, column: a.column ?? null, groups: rows } };
	}));

	server.registerTool("compare_periods", {
		description: "Compare a metric between two date ranges (e.g. this month vs last month). Returns both values, absolute and percentage change.",
		inputSchema: {
			table: z.string().max(80),
			metric: z.enum(METRICS),
			column: z.string().max(80).optional(),
			filters: z.array(filterSchema).max(10).optional(),
			date_column: z.string().max(80).optional(),
			current_from: z.string().max(30), current_to: z.string().max(30),
			previous_from: z.string().max(30), previous_to: z.string().max(30),
		},
	}, guarded("compare_periods", async (a, cat) => {
		const base = { table: a.table, metric: a.metric, column: a.column, filters: a.filters, date_column: a.date_column };
		const run = async (from: string, to: string) => {
			const [r] = await query(buildAggregate(cat, { ...base, date_from: from, date_to: to }, ctx.tenantId));
			return r?.value === null || r?.value === undefined ? 0 : Number(r.value);
		};
		const [cur, prev] = await Promise.all([run(a.current_from, a.current_to), run(a.previous_from, a.previous_to)]);
		return {
			payload: {
				table: a.table, metric: a.metric, column: a.column ?? null,
				current: { from: a.current_from, to: a.current_to, value: cur },
				previous: { from: a.previous_from, to: a.previous_to, value: prev },
				change: cur - prev,
				change_pct: prev === 0 ? null : Number((((cur - prev) / prev) * 100).toFixed(2)),
			},
		};
	}));

	server.registerTool("get_record_details", {
		description: "Fetch one full record by its id (all exposed columns).",
		inputSchema: { table: z.string().max(80), id: z.union([z.string().max(100), z.number()]) },
	}, guarded("get_record_details", async (a, cat) => {
		const rows = sanitizeRows(await query(buildById(cat, a.table, a.id, ctx.tenantId))).rows;
		return { rows: rows.length, payload: rows[0] ? { table: a.table, record: rows[0] } : { table: a.table, record: null, note: "No record with that id in your company." } };
	}));

	registerMetricsTool(server, ctx, guarded, query);
	if (ctx.role === "ADMIN" || ctx.role === "SUPERADMIN") registerSqlTool(server, ctx);

	return server;
}

type Guarded = (tool: string, fn: (a: any, cat: Catalog) => Promise<Payload>) => (args: any) => Promise<ReturnType<typeof text>>;

/**
 * query_metrics: the flexible tool. Claude picks business measures (fixed definitions, see measures.ts)
 * instead of guessing tables/columns. Runs through the same catalog-validated query builders, so
 * tenant scoping, soft-delete and read-only rules are identical to the other tools.
 */
function registerMetricsTool(server: McpServer, ctx: McpContext, guarded: Guarded, query: (s: { text: string; values: unknown[] }) => Promise<Record<string, unknown>[]>): void {
	const available = measuresFor(ctx.allowedDomains);
	if (available.length === 0) return;
	const names = available.map((m) => m.name) as [string, ...string[]];
	const byName = new Map<string, MeasureDef>(available.map((m) => [m.name, m]));
	const catalogText = available.map((m) => `- ${m.name}: ${m.description}${m.snapshot ? " (current snapshot: no date range)" : ""} [group by: ${m.dimensions.join(", ")}]`).join("\n");

	server.registerTool("query_metrics", {
		description: `PREFERRED tool for business numbers. Pick one or more measures (named metrics with a fixed definition) and optionally a dimension to group by, filters, a date range and a period comparison. Use this BEFORE the table-level tools whenever a measure fits. Measures:\n${catalogText}\nIf no measure fits, use the table-level tools; if those cannot answer either and run_sql is available, use run_sql.`,
		inputSchema: {
			measures: z.array(z.enum(names)).min(1).max(5),
			dimension: z.string().max(80).optional().describe("Column to group by (one of the measure's 'group by' columns), e.g. status or a date column"),
			bucket: z.enum(BUCKETS).optional().describe("For a date dimension: day|week|month|quarter|year"),
			filters: z.array(filterSchema).max(8).optional().describe("Extra filters on the measure's table columns (use describe_table for exact column and enum names)"),
			date_from: z.string().max(30).optional().describe("Inclusive start date, ISO"),
			date_to: z.string().max(30).optional().describe("Inclusive end date, ISO"),
			compare_to: z.enum(["previous_period", "previous_year"]).optional().describe("Also compute the same measure for the previous period of equal length, or the same dates last year (needs date_from and date_to; not with dimension)"),
			order: z.enum(["value_desc", "value_asc", "group_asc", "group_desc"]).optional(),
			limit: z.number().int().min(1).max(100).optional(),
		},
	}, guarded("query_metrics", async (a, cat) => {
		const now = new Date();
		const picked: MeasureDef[] = (a.measures as string[]).map((n) => {
			const m = byName.get(n);
			if (!m) throw new ToolInputError(`unknown measure '${n}', did you mean ${suggestMeasures(n, names).map((s) => `'${s}'`).join(", ") || "one of the listed measures"}?`);
			return m;
		});
		if (a.compare_to && a.dimension) throw new ToolInputError("compare_to cannot be combined with a dimension. Make two calls or drop one of them.");
		if (a.compare_to && !(a.date_from && a.date_to)) throw new ToolInputError("compare_to needs both date_from and date_to.");
		const prev = a.compare_to ? previousRange(a.date_from, a.date_to, a.compare_to) : undefined;

		const results = await Promise.all(picked.map(async (m) => {
			if (!cat.tables.has(m.table)) throw new ToolInputError(`Measure ${m.name} is not available (its data is not exposed for your access).`);
			if (m.snapshot && (a.date_from || a.date_to)) throw new ToolInputError(`${m.name} is a current snapshot; date ranges do not apply. Remove date_from/date_to.`);
			const t = getTable(cat, m.table);
			if (m.column) getColumn(t, m.column);
			const filters: Filter[] = [...resolveFilters(m, now), ...((a.filters as Filter[] | undefined) ?? [])];
			const base = { table: m.table, metric: m.metric, column: m.column, filters, date_column: m.dateColumn };
			if (a.dimension) {
				if (!m.dimensions.includes(a.dimension)) throw new ToolInputError(`${m.name} can be grouped by: ${m.dimensions.join(", ")}.`);
				const b = buildGroup(cat, { ...base, date_from: a.date_from, date_to: a.date_to, group_by: a.dimension, bucket: a.bucket, order: a.order, limit: a.limit }, ctx.tenantId, config.mcpMaxRows);
				const { rows } = sanitizeRows(await query(b));
				return { measure: m.name, groups: rows.map((r) => ({ group: r.grp, value: r.value, rows_considered: Number(r.row_count) })) };
			} else {
				const one = async (from?: string, to?: string) => {
					const [r] = await query(buildAggregate(cat, { ...base, date_from: from, date_to: to }, ctx.tenantId));
					return r?.value === null || r?.value === undefined ? 0 : Number(r.value);
				};
				const value = await one(a.date_from, a.date_to);
				if (!prev) return { measure: m.name, value };
				const before = await one(prev.from, prev.to);
				return {
					measure: m.name, value,
					compared_with: { range: prev, value: before, change: value - before, change_pct: before === 0 ? null : Number((((value - before) / before) * 100).toFixed(2)) },
				};
			}
		}));
		return {
			rows: results.length,
			payload: {
				results,
				interpretation: {
					measures: picked.map((m) => ({ name: m.name, meaning: m.description, definition: describeDefinition(m, now) })),
					extra_filters: a.filters ?? [],
					date_range: a.date_from || a.date_to ? { from: a.date_from ?? null, to: a.date_to ?? null } : "none (all time / current snapshot)",
					group_by: a.dimension ? { column: a.dimension, bucket: a.bucket ?? null } : null,
					compare_to: a.compare_to ?? null,
				},
				data_as_of: now.toISOString(),
			},
		};
	}));
}

/** run_sql: admin-only fallback. See sql.ts for how the query is validated and tenant-scoped. */
function registerSqlTool(server: McpServer, ctx: McpContext): void {
	server.registerTool("run_sql", {
		description: `LAST RESORT, admins only. Run ONE read-only PostgreSQL SELECT when query_metrics and the table-level tools cannot answer (e.g. joins, ratios between columns, custom grouping). Rules: only tables returned by list_tables, unqualified and double-quoted when they contain capitals ("O2DOrder"); columns exactly as in describe_table (double-quote camelCase, e.g. "totalAmount"); no schema names, no parameters, no comments. The company filter is added automatically; do not add one. Allowed functions: ${[...ALLOWED_FUNCTIONS].join(", ")}. At most ${config.sqlMaxRows} rows are returned. Use describe_table first so names are exact. Say in your answer that a custom query was used.`,
		inputSchema: { sql: z.string().min(1).max(4000) },
	}, async (args: { sql: string }) => {
		const t0 = Date.now();
		let timer: NodeJS.Timeout | undefined;
		try {
			const full = await ctx.getCatalog();
			const tables = new Map([...full.tables].filter(([, t]) => ctx.allowedDomains.has(t.def.domain)));
			const cat: Catalog = { tables, fks: [] };
			const prepared = prepareSql(cat, args.sql, ctx.tenantId, config.sqlMaxRows);
			recordSql(`${args.sql} /* company filter added automatically */`);
			const out = await Promise.race([
				runReadOnly(ctx.pool, async (c) => {
					const cost = planCost((await c.query(`EXPLAIN (FORMAT JSON) ${prepared.text}`, prepared.values)).rows);
					if (cost > config.sqlMaxCost) throw new ToolInputError("That query is too heavy to run interactively. Narrow it with date filters or fewer joins.");
					return (await c.query(prepared.text, prepared.values)).rows as Record<string, unknown>[];
				}),
				new Promise<never>((_, rej) => {
					timer = setTimeout(() => rej(new ToolInputError("The database took too long. Narrow the filters or date range.")), config.toolTimeoutMs);
				}),
			]);
			const { rows, truncated } = sanitizeRows(out.slice(0, prepared.limit));
			const more = truncated || out.length > prepared.limit;
			ctx.onToolRun?.({ tool: "run_sql", ok: true, ms: Date.now() - t0, rows: rows.length });
			return text({ tables_used: prepared.tables, returned: rows.length, has_more: more, rows, note: "Result of a custom read-only query; this is not a predefined measure." });
		} catch (e) {
			ctx.onToolRun?.({ tool: "run_sql", ok: false, ms: Date.now() - t0 });
			if (e instanceof ToolInputError) return text({ error: e.message }, true);
			const code = (e as { code?: string }).code;
			logger.error("run_sql failed", { code, name: (e as Error).name });
			// 42xxx = syntax / unknown column or type: safe, useful for one self-correction retry. Never echo driver text.
			if (code?.startsWith("42")) return text({ error: "The query was rejected by the database (check column names, types and quoting against describe_table)." }, true);
			return text({ error: code === "57014" ? "The query timed out. Narrow the filters or date range." : "The database request failed." }, true);
		} finally {
			clearTimeout(timer);
		}
	});
}
