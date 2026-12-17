/**
 * Controlled query builder. For these tools Claude never writes SQL: it supplies structured arguments which are
 * validated against the catalog, and this module turns them into parameterised SQL.
 *
 *  - identifiers come ONLY from the catalog (quoted), never from user/LLM text;
 *  - every value is a bind parameter;
 *  - "tenantId" = $1 is ALWAYS the first predicate (and soft-deleted rows are always hidden);
 *  - limits are clamped.
 */
import type { Catalog, ColumnInfo, TableInfo } from "./schema.js";

export class ToolInputError extends Error {}

export const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "contains", "starts_with", "is_null", "not_null", "between"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
export interface Filter {
	column: string;
	op: FilterOp;
	value?: unknown;
	value2?: unknown;
}
export interface Built {
	text: string;
	values: unknown[];
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
const MAX_FILTERS = 10;
const MAX_IN = 50;

export function getTable(catalog: Catalog, name: string): TableInfo {
	const t = catalog.tables.get(name);
	if (!t) throw new ToolInputError(`Unknown table "${name}". Call list_tables to see the available tables.`);
	return t;
}

export function getColumn(t: TableInfo, name: string): ColumnInfo {
	const c = t.columns.get(name);
	if (!c) {
		throw new ToolInputError(`Unknown column "${name}" on ${t.def.name}. Call describe_table to see the available columns.`);
	}
	return c;
}

/** Coerces one raw value to what the column needs; throws a model-readable error otherwise. */
export function coerce(c: ColumnInfo, v: unknown): string | number | boolean {
	switch (c.kind) {
		case "number": {
			const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
			if (!Number.isFinite(n)) throw new ToolInputError(`Column ${c.name} needs a number.`);
			return n;
		}
		case "boolean": {
			if (typeof v === "boolean") return v;
			if (v === "true") return true;
			if (v === "false") return false;
			throw new ToolInputError(`Column ${c.name} needs true or false.`);
		}
		case "date": {
			if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v) || Number.isNaN(Date.parse(v))) {
				throw new ToolInputError(`Column ${c.name} needs an ISO date like 2026-03-31.`);
			}
			return v;
		}
		case "enum": {
			const hit = c.enumValues?.find((e) => e.toLowerCase() === String(v).toLowerCase());
			if (!hit) throw new ToolInputError(`Column ${c.name} must be one of: ${c.enumValues?.join(", ")}.`);
			return hit;
		}
		default: {
			if (typeof v !== "string" && typeof v !== "number") throw new ToolInputError(`Column ${c.name} needs text.`);
			const s = String(v);
			if (s.length > 200) throw new ToolInputError(`Value for ${c.name} is too long.`);
			return s;
		}
	}
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Column expression used in comparisons: enums compare as text so bind params need no enum cast. */
const colExpr = (c: ColumnInfo) => (c.kind === "enum" ? `${q(c.name)}::text` : q(c.name));
const paramCast = (c: ColumnInfo) => (c.kind === "date" ? "::timestamp" : c.kind === "number" ? "::numeric" : c.kind === "boolean" ? "::boolean" : "::text");

function clause(c: ColumnInfo, f: Filter, values: unknown[]): string {
	const push = (v: unknown) => {
		values.push(v);
		return `$${values.length}${paramCast(c)}`;
	};
	const col = colExpr(c);
	const ordered = c.kind === "number" || c.kind === "date" || c.kind === "text";
	switch (f.op) {
		case "is_null": return `${col} IS NULL`;
		case "not_null": return `${col} IS NOT NULL`;
		case "eq": return `${col} = ${push(coerce(c, f.value))}`;
		case "neq": return `${col} <> ${push(coerce(c, f.value))}`;
		case "gt": case "gte": case "lt": case "lte": {
			if (!ordered) throw new ToolInputError(`Operator ${f.op} is not valid for ${c.kind} column ${c.name}.`);
			const sym = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[f.op];
			return `${col} ${sym} ${push(coerce(c, f.value))}`;
		}
		case "between": {
			if (!ordered) throw new ToolInputError(`between is not valid for ${c.kind} column ${c.name}.`);
			return `${col} BETWEEN ${push(coerce(c, f.value))} AND ${push(coerce(c, f.value2))}`;
		}
		case "in": {
			if (!Array.isArray(f.value) || f.value.length === 0 || f.value.length > MAX_IN) {
				throw new ToolInputError(`"in" needs a non-empty list of at most ${MAX_IN} values.`);
			}
			values.push(f.value.map((v) => String(coerce(c, v))));
			return `${col}::text = ANY($${values.length}::text[])`;
		}
		case "contains": case "starts_with": {
			if (c.kind !== "text" && c.kind !== "enum") throw new ToolInputError(`${f.op} only works on text columns.`);
			const s = String(coerce({ ...c, kind: "text" }, f.value));
			if (s.length < 1) throw new ToolInputError("Search text is empty.");
			values.push(f.op === "contains" ? `%${likeEscape(s)}%` : `${likeEscape(s)}%`);
			return `${col}::text ILIKE $${values.length} ESCAPE '\\'`;
		}
	}
}

/**
 * The tenant predicate for a table; ALWAYS uses bind parameter $1. Tables with their own tenantId use it
 * directly; child tables declared with `tenantVia` are scoped through their parent. All identifiers come
 * from the registry (never from the model).
 */
export function tenantPredicate(t: TableInfo): string {
	const via = t.def.tenantVia;
	if (!via) return `${q("tenantId")} = $1`;
	return `${q(via.column)} IN (SELECT ${q(via.parentColumn ?? "id")} FROM ${q(via.parent)} WHERE ${q("tenantId")} = $1)`;
}

/** WHERE clause: tenant first (always), then soft-delete, then validated filters. values[0] is the tenant id. */
export function buildWhere(t: TableInfo, tenantId: string, filters: Filter[] = [], extra?: { dateColumn?: string; from?: string; to?: string }): Built {
	if (!tenantId) throw new Error("tenantId is required");
	if (filters.length > MAX_FILTERS) throw new ToolInputError(`At most ${MAX_FILTERS} filters are allowed.`);
	const values: unknown[] = [tenantId];
	const parts = [tenantPredicate(t)];
	if (t.def.softDelete) parts.push(`${q(t.def.softDelete)} IS NULL`);
	for (const f of filters) parts.push(clause(getColumn(t, f.column), f, values));
	if (extra?.from || extra?.to) {
		const dc = extra.dateColumn ?? t.def.dateColumn;
		if (!dc) throw new ToolInputError(`${t.def.name} has no date column; pass filters instead.`);
		const c = getColumn(t, dc);
		if (c.kind !== "date") throw new ToolInputError(`${dc} is not a date column.`);
		if (extra.from) parts.push(`${q(dc)} >= $${values.push(coerce(c, extra.from))}::timestamp`);
		// `to` is inclusive of the whole day: < next day
		if (extra.to) parts.push(`${q(dc)} < ($${values.push(coerce(c, extra.to))}::timestamp + interval '1 day')`);
	}
	return { text: parts.join(" AND "), values };
}

export const clampLimit = (n: unknown, max: number, dflt = 20): number => {
	const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : dflt;
	return Math.min(Math.max(v, 1), max);
};

export interface SearchArgs {
	table: string;
	columns?: string[];
	filters?: Filter[];
	search?: string;
	search_columns?: string[];
	order_by?: string;
	direction?: "asc" | "desc";
	limit?: number;
	offset?: number;
	date_from?: string;
	date_to?: string;
	date_column?: string;
}

export function buildSearch(catalog: Catalog, a: SearchArgs, tenantId: string, maxRows: number): Built & { limit: number } {
	const t = getTable(catalog, a.table);
	const cols = a.columns?.length ? a.columns.map((c) => getColumn(t, c).name) : [...t.columns.keys()].slice(0, 20);
	const filters = [...(a.filters ?? [])];
	const where = buildWhere(t, tenantId, filters, { dateColumn: a.date_column, from: a.date_from, to: a.date_to });
	let text = where.text;
	if (a.search) {
		const textCols = (a.search_columns?.length ? a.search_columns : [...t.columns.values()].filter((c) => c.kind === "text").map((c) => c.name).slice(0, 6))
			.map((n) => getColumn(t, n)).filter((c) => c.kind === "text" || c.kind === "enum");
		if (!textCols.length) throw new ToolInputError(`${t.def.name} has no text columns to search.`);
		const s = coerce({ name: "search", kind: "text", pgType: "text" }, a.search);
		where.values.push(`%${likeEscape(String(s))}%`);
		text += ` AND (${textCols.map((c) => `${colExpr(c)}::text ILIKE $${where.values.length} ESCAPE '\\'`).join(" OR ")})`;
	}
	const order = a.order_by ? getColumn(t, a.order_by).name : (t.def.dateColumn ?? undefined);
	const limit = clampLimit(a.limit, maxRows);
	const offset = Math.min(Math.max(Math.floor(a.offset ?? 0), 0), 10_000);
	const sql = `SELECT ${cols.map(q).join(", ")} FROM ${q(t.def.name)} WHERE ${text}${order ? ` ORDER BY ${q(order)} ${a.direction === "asc" ? "ASC" : "DESC"} NULLS LAST` : ""} LIMIT ${limit} OFFSET ${offset}`;
	return { text: sql, values: where.values, limit };
}

export function buildCount(catalog: Catalog, a: Pick<SearchArgs, "table" | "filters" | "date_from" | "date_to" | "date_column">, tenantId: string): Built {
	const t = getTable(catalog, a.table);
	const w = buildWhere(t, tenantId, a.filters, { dateColumn: a.date_column, from: a.date_from, to: a.date_to });
	return { text: `SELECT count(*)::bigint AS count FROM ${q(t.def.name)} WHERE ${w.text}`, values: w.values };
}

export const METRICS = ["count", "sum", "avg", "min", "max"] as const;
export type Metric = (typeof METRICS)[number];

function metricExpr(t: TableInfo, metric: Metric, column?: string): string {
	// Defence in depth: the SQL keyword is interpolated below, so it must be one of the fixed set
	// even if a caller bypasses the MCP input schema.
	if (!(METRICS as readonly string[]).includes(metric)) throw new ToolInputError(`metric must be one of ${METRICS.join(", ")}.`);
	if (metric === "count") return "count(*)::bigint";
	if (!column) throw new ToolInputError(`${metric} needs a "column".`);
	const c = getColumn(t, column);
	if (metric === "min" || metric === "max") {
		if (c.kind !== "number" && c.kind !== "date") throw new ToolInputError(`${metric} needs a numeric or date column.`);
		return `${metric}(${q(c.name)})`;
	}
	if (c.kind !== "number") throw new ToolInputError(`${metric} needs a numeric column; ${c.name} is ${c.kind}.`);
	return `${metric}(${q(c.name)})`;
}

export interface AggregateArgs extends Pick<SearchArgs, "table" | "filters" | "date_from" | "date_to" | "date_column"> {
	metric: Metric;
	column?: string;
}

export function buildAggregate(catalog: Catalog, a: AggregateArgs, tenantId: string): Built {
	const t = getTable(catalog, a.table);
	const w = buildWhere(t, tenantId, a.filters, { dateColumn: a.date_column, from: a.date_from, to: a.date_to });
	return { text: `SELECT ${metricExpr(t, a.metric, a.column)} AS value, count(*)::bigint AS row_count FROM ${q(t.def.name)} WHERE ${w.text}`, values: w.values };
}

export const BUCKETS = ["day", "week", "month", "quarter", "year"] as const;
export interface GroupArgs extends AggregateArgs {
	group_by: string;
	bucket?: (typeof BUCKETS)[number];
	order?: "value_desc" | "value_asc" | "group_asc" | "group_desc";
	limit?: number;
}

export function buildGroup(catalog: Catalog, a: GroupArgs, tenantId: string, maxRows: number): Built & { limit: number } {
	const t = getTable(catalog, a.table);
	const g = getColumn(t, a.group_by);
	let groupExpr: string;
	if (g.kind === "date") {
		const b = a.bucket ?? "month";
		if (!BUCKETS.includes(b)) throw new ToolInputError(`bucket must be one of ${BUCKETS.join(", ")}.`);
		groupExpr = `to_char(date_trunc('${b}', ${q(g.name)}), 'YYYY-MM-DD')`;
	} else if (a.bucket) {
		throw new ToolInputError("bucket only applies to date columns.");
	} else {
		groupExpr = g.kind === "enum" ? `${q(g.name)}::text` : q(g.name);
	}
	const w = buildWhere(t, tenantId, a.filters, { dateColumn: a.date_column, from: a.date_from, to: a.date_to });
	const limit = clampLimit(a.limit, Math.max(maxRows, 100), 20);
	const orderBy = ({ value_desc: "value DESC NULLS LAST", value_asc: "value ASC NULLS LAST", group_asc: "grp ASC", group_desc: "grp DESC" } as Record<string, string>)[a.order ?? (g.kind === "date" ? "group_asc" : "value_desc")];
	if (!orderBy) throw new ToolInputError("order must be value_desc, value_asc, group_asc or group_desc.");
	return {
		text: `SELECT ${groupExpr} AS grp, ${metricExpr(t, a.metric, a.column)} AS value, count(*)::bigint AS row_count FROM ${q(t.def.name)} WHERE ${w.text} GROUP BY 1 ORDER BY ${orderBy} LIMIT ${limit}`,
		values: w.values,
		limit,
	};
}

export function buildById(catalog: Catalog, table: string, id: unknown, tenantId: string): Built {
	const t = getTable(catalog, table);
	getColumn(t, "id");
	const w = buildWhere(t, tenantId, [{ column: "id", op: "eq", value: id }]);
	return { text: `SELECT ${[...t.columns.keys()].map(q).join(", ")} FROM ${q(t.def.name)} WHERE ${w.text} LIMIT 1`, values: w.values };
}

/** Makes rows JSON-safe and bounded: Dates → ISO, bigint → string, long text truncated. */
export function sanitizeRows(rows: Record<string, unknown>[], maxChars = 30_000): { rows: Record<string, unknown>[]; truncated: boolean } {
	const out: Record<string, unknown>[] = [];
	let size = 0;
	let truncated = false;
	for (const r of rows) {
		const clean: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(r)) {
			if (v instanceof Date) clean[k] = v.toISOString();
			else if (typeof v === "bigint") clean[k] = v.toString();
			else if (typeof v === "string" && v.length > 400) clean[k] = `${v.slice(0, 400)}…`;
			else clean[k] = v;
		}
		size += JSON.stringify(clean).length;
		if (size > maxChars) {
			truncated = true;
			break;
		}
		out.push(clean);
	}
	return { rows: out, truncated };
}
