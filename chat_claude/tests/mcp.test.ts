import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMcpToolRunner } from "../src/chat/tools.js";
import { ALL_DOMAINS } from "../src/mcp/registry.js";
import { fakePool, principal, testCatalog } from "./helpers.js";

const connect = (p = principal(), rows: Record<string, unknown>[] = [], events: unknown[] = []) => {
	const { pool, log } = fakePool(rows);
	return createMcpToolRunner(p, { onToolRun: (e) => events.push(e) }, { pool, getCatalog: async () => testCatalog() }).then((r) => ({ r, log, events }));
};
const parse = (t: { text: string }) => JSON.parse(t.text);

describe("Database MCP server (real MCP client ⇄ server, fake pool)", () => {
	it("exposes the planned tool inventory with JSON schemas", async () => {
		const { r } = await connect();
		assert.deepEqual(r.tools.map((t) => t.name).sort(), ["aggregate_records", "compare_periods", "count_records", "describe_table", "get_record_details", "get_relationships", "group_records", "list_tables", "query_metrics", "run_sql", "search_records"]);
		for (const t of r.tools) assert.equal((t.input_schema as { type: string }).type, "object");
		// the tenant is NOT a model-controllable parameter anywhere
		for (const t of r.tools) assert.doesNotMatch(JSON.stringify(t.input_schema), /tenant/i);
		await r.close();
	});

	it("schema discovery: list_tables, describe_table, get_relationships", async () => {
		const { r } = await connect();
		const tables = parse(await r.call("list_tables", {})).tables.map((t: { name: string }) => t.name).sort();
		assert.deepEqual(tables, ["HrEmployee", "O2DCustomer", "O2DOrder"]);
		const d = parse(await r.call("describe_table", { table: "O2DOrder" }));
		assert.ok(d.columns.some((c: { name: string; values?: string[] }) => c.name === "status" && c.values?.includes("PENDING")));
		assert.ok(!d.columns.some((c: { name: string }) => c.name === "tenantId" || c.name === "poDocumentUrl"));
		const rel = parse(await r.call("get_relationships", { table: "O2DOrder" }));
		assert.equal(rel.relationships[0].from, "O2DOrder.customerId");
		await r.close();
	});

	it("every query runs in a READ ONLY transaction, is rolled back, and is bound to the principal's tenant", async () => {
		const { r, log } = await connect(principal({ tenantId: "tenant-X" }), [{ count: "7" }]);
		const out = parse(await r.call("count_records", { table: "O2DOrder" }));
		assert.equal(out.count, 7);
		assert.equal(log[0].text, "BEGIN READ ONLY");
		assert.match(log[1].text, /^SET LOCAL statement_timeout = \d+$/);
		const q = log.find((l) => /FROM "O2DOrder"/.test(l.text))!;
		assert.equal(q.values?.[0], "tenant-X");
		assert.equal(log[log.length - 1].text, "ROLLBACK");
		assert.ok(!log.some((l) => /^(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|COMMIT)/i.test(l.text)));
		await r.close();
	});

	it("tenant isolation: two principals produce queries bound to their own tenant only", async () => {
		const a = await connect(principal({ tenantId: "tenant-A" }), [{ value: "1", row_count: "1" }]);
		const b = await connect(principal({ tenantId: "tenant-B" }), [{ value: "1", row_count: "1" }]);
		await a.r.call("aggregate_records", { table: "O2DOrder", metric: "sum", column: "totalAmount" });
		await b.r.call("aggregate_records", { table: "O2DOrder", metric: "sum", column: "totalAmount" });
		const tv = (l: typeof a.log) => l.find((x) => /FROM "O2DOrder"/.test(x.text))!.values![0];
		assert.equal(tv(a.log), "tenant-A");
		assert.equal(tv(b.log), "tenant-B");
		await a.r.close(); await b.r.close();
	});

	it("authorization: domains the user lacks are invisible and unqueryable", async () => {
		const { r, log } = await connect(principal({ allowedDomains: new Set(["sales"]) }));
		const names = parse(await r.call("list_tables", {})).tables.map((t: { name: string }) => t.name);
		assert.ok(names.includes("O2DOrder") && !names.includes("HrEmployee"));
		const denied = await r.call("search_records", { table: "HrEmployee" });
		assert.equal(denied.isError, true);
		assert.match(parse(denied).error, /Unknown table/);
		assert.ok(!log.some((l) => /HrEmployee/.test(l.text)), "no SQL may be issued for a forbidden table");
		await r.close();
	});

	it("argument validation: bad enum, unknown column, SQL-ish strings and schema violations", async () => {
		const { r, log } = await connect();
		assert.equal((await r.call("search_records", { table: "O2DOrder", filters: [{ column: "status", op: "eq", value: "BOGUS" }] })).isError, true);
		assert.equal((await r.call("search_records", { table: "O2DOrder", filters: [{ column: "x; DROP TABLE a", op: "eq", value: "1" }] })).isError, true);
		const schemaViolation = await r.call("search_records", { table: "O2DOrder", limit: 100000 }).catch((e) => ({ isError: true, text: String(e) }));
		assert.equal(schemaViolation.isError, true);
		const unknownOp = await r.call("search_records", { table: "O2DOrder", filters: [{ column: "orderNo", op: "regex", value: "a" }] }).catch(() => ({ isError: true }));
		assert.equal(unknownOp.isError, true);
		assert.ok(!log.some((l) => /DROP/.test(l.text)));
		await r.close();
	});

	it("search returns rows, caps the limit and reports paging", async () => {
		const rows = Array.from({ length: 50 }, (_, i) => ({ id: `o${i}`, orderNo: `SO-${i}` }));
		const { r, log } = await connect(principal(), rows);
		const out = parse(await r.call("search_records", { table: "O2DOrder", columns: ["id", "orderNo"], limit: 50 }));
		assert.equal(out.returned, 50);
		assert.equal(out.has_more, true);
		assert.match(log.find((l) => /FROM "O2DOrder"/.test(l.text))!.text, /LIMIT 50 OFFSET 0/);
		await r.close();
	});

	it("compare_periods computes change and percentage", async () => {
		const vals = [{ value: "150" }, { value: "100" }];
		const { pool } = fakePool();
		let n = 0;
		const client = { query: async (t: string) => ({ rows: /^(BEGIN|SET|ROLLBACK)/.test(t) ? [] : [vals[n++ % 2]] }), release() {} };
		const runner = await createMcpToolRunner(principal(), undefined, { pool: { connect: async () => client } as never, getCatalog: async () => testCatalog() });
		void pool;
		const out = parse(await runner.call("compare_periods", { table: "O2DOrder", metric: "sum", column: "totalAmount", current_from: "2026-03-01", current_to: "2026-03-31", previous_from: "2026-02-01", previous_to: "2026-02-28" }));
		assert.equal(out.change, out.current.value - out.previous.value);
		assert.equal(Math.abs(out.change), 50);
		assert.ok(out.change_pct === 50 || out.change_pct === -33.33);
		await runner.close();
	});

	it("get_record_details: found and not-found", async () => {
		const found = await connect(principal(), [{ id: "o1", orderNo: "SO-1" }]);
		assert.equal(parse(await found.r.call("get_record_details", { table: "O2DOrder", id: "o1" })).record.orderNo, "SO-1");
		const none = await connect(principal(), []);
		assert.equal(parse(await none.r.call("get_record_details", { table: "O2DOrder", id: "zzz" })).record, null);
		await found.r.close(); await none.r.close();
	});

	it("database failures never leak driver/SQL details to the model", async () => {
		const client = { query: async (t: string) => { if (/FROM/.test(t)) throw Object.assign(new Error('relation "secret_tbl" does not exist at password=hunter2'), { code: "42P01" }); return { rows: [] }; }, release() {} };
		const runner = await createMcpToolRunner(principal(), undefined, { pool: { connect: async () => client } as never, getCatalog: async () => testCatalog() });
		const res = await runner.call("count_records", { table: "O2DOrder" });
		assert.equal(res.isError, true);
		assert.doesNotMatch(res.text, /secret_tbl|hunter2|42P01/);
		await runner.close();
	});

	it("emits an audit event per execution without argument values", async () => {
		const events: unknown[] = [];
		const { r } = await connect(principal(), [{ count: "1" }], events);
		await r.call("count_records", { table: "O2DOrder", filters: [{ column: "orderNo", op: "eq", value: "SECRET-VALUE" }] });
		assert.equal(events.length, 1);
		assert.doesNotMatch(JSON.stringify(events), /SECRET-VALUE/);
		assert.deepEqual(Object.keys(events[0] as object).sort(), ["ms", "ok", "rows", "table", "tool"]);
		await r.close();
	});

	void ALL_DOMAINS;
});
