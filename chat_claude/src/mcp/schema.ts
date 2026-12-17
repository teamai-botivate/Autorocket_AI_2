import type pg from "pg";
import { runReadOnly } from "../db.js";
import { GLOBAL_COLUMN_DENY, type TableDef, TABLES } from "./registry.js";

export type ColumnKind = "text" | "number" | "date" | "boolean" | "enum";

export interface ColumnInfo {
	name: string;
	kind: ColumnKind;
	pgType: string;
	enumValues?: string[];
}

export interface TableInfo {
	def: TableDef;
	columns: Map<string, ColumnInfo>;
}

export interface ForeignKey {
	table: string;
	column: string;
	refTable: string;
	refColumn: string;
}

export interface Catalog {
	tables: Map<string, TableInfo>;
	fks: ForeignKey[];
}

export interface RawColumn {
	table_name: string;
	column_name: string;
	data_type: string;
	udt_name: string;
}
export interface RawEnum {
	typname: string;
	enumlabel: string;
}
export interface RawFk {
	src_table: string;
	src_col: string;
	dst_table: string;
	dst_col: string;
}

const NUMBER_TYPES = new Set(["integer", "bigint", "smallint", "numeric", "double precision", "real"]);

/** Returns null for columns we refuse to expose (json, arrays, binary, unknown). */
function kindOf(c: RawColumn, enums: Map<string, string[]>): ColumnInfo | null {
	const base = { name: c.column_name, pgType: c.data_type };
	if (NUMBER_TYPES.has(c.data_type)) return { ...base, kind: "number" };
	if (c.data_type === "boolean") return { ...base, kind: "boolean" };
	if (c.data_type === "date" || c.data_type.startsWith("timestamp")) return { ...base, kind: "date" };
	if (c.data_type === "text" || c.data_type === "character varying") return { ...base, kind: "text" };
	if (c.data_type === "USER-DEFINED" && enums.has(c.udt_name)) {
		return { ...base, kind: "enum", enumValues: enums.get(c.udt_name) };
	}
	return null;
}

/** Pure and unit-tested: turns raw information_schema rows into the safe, registry-limited catalog. */
export function buildCatalog(cols: RawColumn[], rawEnums: RawEnum[], fks: RawFk[], defs: TableDef[] = TABLES): Catalog {
	const enums = new Map<string, string[]>();
	for (const e of rawEnums) enums.set(e.typname, [...(enums.get(e.typname) ?? []), e.enumlabel]);

	const byTable = new Map<string, RawColumn[]>();
	for (const c of cols) byTable.set(c.table_name, [...(byTable.get(c.table_name) ?? []), c]);

	const tables = new Map<string, TableInfo>();
	for (const def of defs) {
		const raw = byTable.get(def.name);
		if (!raw) continue; // table missing in this database
		// Tenant isolation: a table without tenantId can never be exposed, unless the registry scopes it
		// through a parent table that has one (and every piece of that chain really exists).
		if (!raw.some((c) => c.column_name === "tenantId")) {
			const via = def.tenantVia;
			const parentDef = via && defs.find((d) => d.name === via.parent);
			const parentCols = via && byTable.get(via.parent);
			const ok = via && parentDef && !parentDef.tenantVia
				&& raw.some((c) => c.column_name === via.column)
				&& parentCols?.some((c) => c.column_name === "tenantId")
				&& parentCols.some((c) => c.column_name === (via.parentColumn ?? "id"));
			if (!ok) continue;
		}
		const hidden = new Set(def.exclude ?? []);
		const columns = new Map<string, ColumnInfo>();
		for (const c of raw) {
			if (c.column_name === "tenantId") continue; // injected by the server, never selectable/filterable
			if (hidden.has(c.column_name) || GLOBAL_COLUMN_DENY.test(c.column_name)) continue;
			const k = kindOf(c, enums);
			if (k) columns.set(k.name, k);
		}
		const resolved: TableDef = { ...def };
		if (resolved.dateColumn && columns.get(resolved.dateColumn)?.kind !== "date") resolved.dateColumn = undefined;
		if (resolved.softDelete && !raw.some((c) => c.column_name === resolved.softDelete)) resolved.softDelete = undefined;
		tables.set(def.name, { def: resolved, columns });
	}

	const exposed = (n: string) => tables.has(n);
	const visibleFks = fks.filter(
		(f) =>
			exposed(f.src_table) &&
			exposed(f.dst_table) &&
			tables.get(f.src_table)?.columns.has(f.src_col) &&
			tables.get(f.dst_table)?.columns.has(f.dst_col),
	);
	return {
		tables,
		fks: visibleFks.map((f) => ({ table: f.src_table, column: f.src_col, refTable: f.dst_table, refColumn: f.dst_col })),
	};
}

export async function loadCatalog(pool: pg.Pool): Promise<Catalog> {
	const names = TABLES.map((t) => t.name);
	return runReadOnly(pool, async (c) => {
		const cols = await c.query<RawColumn>(
			`SELECT table_name, column_name, data_type, udt_name
			   FROM information_schema.columns
			  WHERE table_schema = 'public' AND table_name = ANY($1)
			  ORDER BY table_name, ordinal_position`,
			[names],
		);
		const enums = await c.query<RawEnum>(
			`SELECT t.typname, e.enumlabel
			   FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
			   JOIN pg_namespace n ON n.oid = t.typnamespace AND n.nspname = 'public'
			  ORDER BY t.typname, e.enumsortorder`,
		);
		const fks = await c.query<RawFk>(
			`SELECT src.relname AS src_table, sa.attname AS src_col, dst.relname AS dst_table, da.attname AS dst_col
			   FROM pg_constraint c
			   JOIN pg_class src ON src.oid = c.conrelid
			   JOIN pg_namespace n ON n.oid = src.relnamespace AND n.nspname = 'public'
			   JOIN pg_class dst ON dst.oid = c.confrelid
			   JOIN LATERAL unnest(c.conkey, c.confkey) AS k(sc, dc) ON true
			   JOIN pg_attribute sa ON sa.attrelid = c.conrelid AND sa.attnum = k.sc
			   JOIN pg_attribute da ON da.attrelid = c.confrelid AND da.attnum = k.dc
			  WHERE c.contype = 'f' AND src.relname = ANY($1)`,
			[names],
		);
		return buildCatalog(cols.rows, enums.rows, fks.rows);
	});
}

let cached: { at: number; catalog: Catalog } | undefined;
export async function getCatalog(pool: pg.Pool, ttlMs = 10 * 60_000): Promise<Catalog> {
	if (cached && Date.now() - cached.at < ttlMs) return cached.catalog;
	const catalog = await loadCatalog(pool);
	cached = { at: Date.now(), catalog };
	return catalog;
}
