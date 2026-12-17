import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMcpToolRunner } from "../src/chat/tools.js";
import { MEASURES, previousRange, suggestMeasures } from "../src/mcp/measures.js";
import { ALL_DOMAINS, TABLES } from "../src/mcp/registry.js";
import { prepareSql } from "../src/mcp/sql.js";
import { fakePool, principal, testCatalog } from "./helpers.js";

const connect = (p = principal(), rows: Record<string, unknown>[] = []) => {
	const { pool, log } = fakePool(rows);
	return createMcpToolRunner(p, undefined, { pool, getCatalog: async () => testCatalog() }).then((r) => ({ r, log }));
};
const parse = (t: { text: string }) => JSON.parse(t.text);
const sqlOf = (log: { text: string; values?: unknown[] }[]) => log.find((l) => /^WITH /.test(l.text));

describe("measure registry", () => {
	it("every measure points at a registry table and has a description and valid shape", () => {
		const names = new Set<string>();
		for (const m of MEASURES) {
			assert.ok(!names.has(m.name), `duplicate ${m.name}`);
			names.add(m.name);
			const t = TABLES.find((x) => x.name === m.table);
			assert.ok(t, `${m.name}: table ${m.table} is not in the registry`);
			assert.equal(t.domain, m.domain, `${m.name}: domain differs from the table's domain`);
			assert.ok(m.description.length > 10);
			if (m.metric !== "count") assert.ok(m.column, `${m.name} needs a column`);
			assert.ok(m.dimensions.length > 0);
		}
	});

	it("previousRange: equal-length previous period and previous year", () => {
		assert.deepEqual(previousRange("2026-03-01", "2026-03-31", "previous_period"), { from: "2026-01-29", to: "2026-02-28" });
		assert.deepEqual(previousRange("2026-03-01", "2026-03-31", "previous_year"), { from: "2025-03-01", to: "2025-03-31" });
		assert.throws(() => previousRange("2026-03-31", "2026-03-01", "previous_period"));
	});

	it("suggests close measure names", () => {
		assert.equal(suggestMeasures("revenue", MEASURES.map((m) => m.name)).length, 0);
		assert.ok(suggestMeasures("order_total", MEASURES.map((m) => m.name)).some((n) => n.startsWith("sales.order")));
	});
});

describe("query_metrics", () => {
	it("is bound to the principal's tenant and never exposes tenant/role in its schema", async () => {
		const { r, log } = await connect(principal({ tenantId: "tenant-X" }), [{ value: "900", row_count: "3" }]);
		const tool = r.tools.find((t) => t.name === "query_metrics")!;
		assert.doesNotMatch(JSON.stringify(tool.input_schema), /tenant|company|role/i);
		const out = parse(await r.call("query_metrics", { measures: ["sales.order_value"], date_from: "2026-03-01", date_to: "2026-03-31" }));
		assert.equal(out.results[0].value, 900);
		assert.equal(out.interpretation.measures[0].definition, "SUM(O2DOrder.totalAmount)");
		assert.ok(out.data_as_of);
		const q = log.find((l) => /FROM "O2DOrder"/.test(l.text))!;
		assert.equal(q.values?.[0], "tenant-X");
		assert.match(q.text, /^SELECT sum\("totalAmount"\)/);
		assert.match(q.text, /"tenantId" = \$1/);
		await r.close();
	});

	it("groups by an allowed dimension and rejects others", async () => {
		const { r, log } = await connect(principal(), [{ grp: "PENDING", value: "5", row_count: "5" }]);
		const ok = parse(await r.call("query_metrics", { measures: ["sales.order_count"], dimension: "status" }));
		assert.deepEqual(ok.results[0].groups[0], { group: "PENDING", value: "5", rows_considered: 5 });
		assert.match(log.find((l) => /GROUP BY/.test(l.text))!.text, /GROUP BY 1/);
		const bad = await r.call("query_metrics", { measures: ["sales.order_count"], dimension: "poDocumentUrl" });
		assert.equal(bad.isError, true);
		assert.match(parse(bad).error, /can be grouped by/);
		await r.close();
	});

	it("compare_to previous_period returns both values and change", async () => {
		let n = 0;
		const vals = [{ value: "150" }, { value: "100" }];
		const client = { query: async (t: string) => ({ rows: /^(BEGIN|SET|ROLLBACK)/.test(t) ? [] : [vals[n++ % 2]] }), release() {} };
		const r = await createMcpToolRunner(principal(), undefined, { pool: { connect: async () => client } as never, getCatalog: async () => testCatalog() });
		const out = parse(await r.call("query_metrics", { measures: ["sales.order_value"], date_from: "2026-03-01", date_to: "2026-03-31", compare_to: "previous_period" }));
		assert.equal(out.results[0].compared_with.change, out.results[0].value - out.results[0].compared_with.value);
		assert.equal(out.results[0].compared_with.range.to, "2026-02-28");
		const needsDates = await r.call("query_metrics", { measures: ["sales.order_value"], compare_to: "previous_year" });
		assert.equal(needsDates.isError, true);
		await r.close();
	});

	it("snapshot measures refuse date ranges; unavailable tables give a clear error", async () => {
		const { r } = await connect();
		const snap = await r.call("query_metrics", { measures: ["hr.employee_count"], date_from: "2026-01-01" });
		assert.match(parse(snap).error, /snapshot/);
		const gone = await r.call("query_metrics", { measures: ["sales.invoice_count"] }); // O2DInvoice not in the test catalog
		assert.match(parse(gone).error, /not available/);
		await r.close();
	});

	it("domain authorization: measures of areas the user lacks are not offered or callable", async () => {
		const { r, log } = await connect(principal({ allowedDomains: new Set(["hr"]) }));
		const tool = r.tools.find((t) => t.name === "query_metrics")!;
		const offered = JSON.stringify(tool.input_schema);
		assert.match(offered, /hr\.employee_count/);
		assert.doesNotMatch(offered, /sales\.order_value/);
		const denied = await r.call("query_metrics", { measures: ["sales.order_value"] }).catch((e) => ({ text: String(e), isError: true }));
		assert.equal(denied.isError, true);
		assert.ok(!log.some((l) => /O2DOrder/.test(l.text)));
		await r.close();
	});
});

describe("run_sql (admin-only SQL fallback)", () => {
	it("only ADMIN and SUPERADMIN get the tool", async () => {
		for (const role of ["ADMIN", "SUPERADMIN"]) assert.ok((await connect(principal({ role }))).r.tools.some((t) => t.name === "run_sql"), role);
		const u = await connect(principal({ role: "USER" }));
		assert.ok(!u.r.tools.some((t) => t.name === "run_sql"));
		assert.equal((await u.r.call("run_sql", { sql: 'SELECT 1 FROM "O2DOrder"' }).catch(() => ({ isError: true }))).isError, true);
		assert.ok(!u.log.length);
	});

	it("wraps the query in a tenant-scoped, column-restricted CTE and runs it read-only", async () => {
		const { r, log } = await connect(principal({ tenantId: "tenant-A" }), [{ n: "4" }]);
		const out = parse(await r.call("run_sql", { sql: 'SELECT count(*) AS n FROM "O2DOrder" WHERE "status"::text = \'PENDING\'' }));
		assert.equal(out.rows[0].n, "4");
		assert.deepEqual(out.tables_used, ["O2DOrder"]);
		assert.equal(log[0].text, "BEGIN READ ONLY");
		assert.ok(log.some((l) => /^EXPLAIN \(FORMAT JSON\)/.test(l.text)));
		const q = sqlOf(log)!;
		assert.equal(q.values?.[0], "tenant-A");
		assert.match(q.text, /WITH "O2DOrder" AS \(SELECT .* FROM "O2DOrder" WHERE "tenantId" = \$1 AND "deletedAt" IS NULL\)/);
		assert.match(q.text, /LIMIT 201$/);
		// sensitive / excluded columns are not even selectable
		assert.doesNotMatch(q.text, /poDocumentUrl|"meta"/);
		assert.equal(log[log.length - 1].text, "ROLLBACK");
		await r.close();
	});

	it("cross-tenant: naming another tenant in the SQL cannot widen the scope", async () => {
		const { r, log } = await connect(principal({ tenantId: "tenant-A" }), []);
		// the tenant column is not exposed, so the model cannot even reference it
		await r.call("run_sql", { sql: `SELECT * FROM "O2DOrder" WHERE "tenantId" = 'tenant-B'` });
		const q = sqlOf(log)!;
		assert.equal(q.values?.[0], "tenant-A");
		assert.doesNotMatch(q.text.split(") SELECT * FROM (")[0], /"tenantId",|, "tenantId"/); // not in the CTE select list
		assert.ok(!q.values?.includes("tenant-B"));
		await r.close();
	});

	const cat = testCatalog();
	const rejects: [string, string, RegExp][] = [
		["write statement", `DELETE FROM "O2DOrder"`, /Only SELECT|parsed/],
		["update", `UPDATE "O2DOrder" SET status = 'X'`, /Only SELECT|parsed/],
		["drop", `DROP TABLE "O2DOrder"`, /Only SELECT|parsed/],
		["two statements", `SELECT 1 FROM "O2DOrder"; DROP TABLE "O2DOrder"`, /exactly one/],
		["schema-qualified table", `SELECT * FROM public."O2DOrder"`, /schema/i],
		["system catalog", `SELECT * FROM pg_catalog.pg_tables`, /schema/i],
		["credential table", `SELECT * FROM "User"`, /not available/],
		["unquoted capitals", `SELECT * FROM O2DOrder`, /not available.*double-quoted/s],
		["forbidden function", `SELECT pg_sleep(5) FROM "O2DOrder"`, /not allowed/],
		["file function", `SELECT pg_read_file('/etc/passwd') FROM "O2DOrder"`, /not allowed/],
		["function in FROM", `SELECT * FROM generate_series(1, 1000000000)`, /Functions in FROM/],
		["parameter", `SELECT * FROM "O2DOrder" WHERE id = $1`, /parameters/],
		["row locking", `SELECT * FROM "O2DOrder" FOR UPDATE`, /locking/],
		["cte shadowing a real table", `WITH "O2DOrder" AS (SELECT 1) SELECT * FROM "O2DOrder"`, /clashes/],
		["no table", `SELECT 1`, /at least one/],
		["empty", `   `, /empty/],
		["too long", `SELECT 1 FROM "O2DOrder" WHERE id = '${"a".repeat(4100)}'`, /too long/],
	];
	for (const [label, sql, re] of rejects) {
		it(`rejects: ${label}`, () => assert.throws(() => prepareSql(cat, sql, "tenant-A", 200), re));
	}

	it("a CTE in the user's query is allowed and comments cannot survive re-serialisation", () => {
		const p = prepareSql(cat, `WITH x AS (SELECT "id" FROM "O2DOrder") SELECT count(*) FROM x -- trailing comment ) DROP`, "tenant-A", 200);
		assert.deepEqual(p.tables, ["O2DOrder"]);
		assert.doesNotMatch(p.text, /--|DROP/);
	});

	it("tables of domains the user lacks are rejected before any SQL is issued", async () => {
		const { r, log } = await connect(principal({ allowedDomains: new Set(["sales"]) }));
		const res = await r.call("run_sql", { sql: `SELECT * FROM "HrEmployee"` });
		assert.equal(res.isError, true);
		assert.match(parse(res).error, /not available/);
		assert.equal(log.length, 0);
		await r.close();
	});

	it("refuses queries whose planner cost is above the ceiling", async () => {
		const client = { query: async (t: string) => ({ rows: /^EXPLAIN/.test(t) ? [{ "QUERY PLAN": [{ Plan: { "Total Cost": 9e12 } }] }] : [] }), release() {} };
		const r = await createMcpToolRunner(principal(), undefined, { pool: { connect: async () => client } as never, getCatalog: async () => testCatalog() });
		const res = await r.call("run_sql", { sql: 'SELECT * FROM "O2DOrder"' });
		assert.equal(res.isError, true);
		assert.match(parse(res).error, /too heavy/);
		await r.close();
	});

	it("database errors do not leak driver detail", async () => {
		const client = { query: async (t: string) => { if (/^WITH/.test(t) || /^EXPLAIN/.test(t)) throw Object.assign(new Error('column "secret_col" password=hunter2'), { code: "42703" }); return { rows: [] }; }, release() {} };
		const r = await createMcpToolRunner(principal(), undefined, { pool: { connect: async () => client } as never, getCatalog: async () => testCatalog() });
		const res = await r.call("run_sql", { sql: 'SELECT * FROM "O2DOrder"' });
		assert.equal(res.isError, true);
		assert.doesNotMatch(res.text, /secret_col|hunter2|42703/);
		await r.close();
	});
});

void ALL_DOMAINS;
