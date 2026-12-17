/**
 * Live smoke test of the Database MCP server against a REAL Postgres (read-only; every statement
 * runs in a READ ONLY transaction). Skipped unless RUN_LIVE_DB=1, e.g.:
 *   RUN_LIVE_DB=1 DOTENV_CONFIG_PATH=../backend_botivate_os/.env npm test -- tests/live-db.test.ts
 * Never point this at production data.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createMcpToolRunner, type ToolRunner } from "../src/chat/tools.js";
import { closePools, getMcpPool, runReadOnly } from "../src/db.js";
import { ALL_DOMAINS, TABLES } from "../src/mcp/registry.js";
import { getCatalog } from "../src/mcp/schema.js";
import { principal } from "./helpers.js";

const live = process.env.RUN_LIVE_DB === "1";
const parse = (t: { text: string }) => JSON.parse(t.text);

describe("live database (read-only)", { skip: !live }, () => {
	let tenantA = "";
	let tenantB = "";
	let runA: ToolRunner;
	const direct = async (sql: string, vals: unknown[] = []) => (await runReadOnly(getMcpPool(), (c) => c.query(sql, vals))).rows;

	before(async () => {
		const t = await direct(`SELECT "tenantId", count(*)::int n FROM "O2DOrder" GROUP BY 1 ORDER BY n DESC LIMIT 2`);
		assert.ok(t.length >= 1, "need at least one tenant with orders in the dev database");
		tenantA = t[0].tenantId;
		tenantB = t[1]?.tenantId ?? "no-such-tenant";
		const pool = getMcpPool();
		runA = await createMcpToolRunner(principal({ tenantId: tenantA }), undefined, { pool, getCatalog: () => getCatalog(pool) });
	});
	after(async () => { await runA?.close(); await closePools(); });

	it("catalog is built from the real schema and every exposed table has tenant scoping", async () => {
		const cat = await getCatalog(getMcpPool());
		assert.ok(cat.tables.size >= 15, `expected most registry tables to exist, got ${cat.tables.size}`);
		const missing = TABLES.filter((t) => !cat.tables.has(t.name)).map((t) => t.name);
		console.log(`catalog: ${cat.tables.size}/${TABLES.length} tables; not exposed: ${missing.join(", ") || "none"}`);
		for (const t of cat.tables.values()) {
			assert.ok(!t.columns.has("tenantId"));
			for (const c of t.columns.keys()) assert.doesNotMatch(c, /password|secret|token|hash/i, `${t.def.name}.${c}`);
		}
		assert.ok(cat.fks.length > 0, "foreign keys discovered");
	});

	it("count matches an independent SQL count for the tenant", async () => {
		const expected = Number((await direct(`SELECT count(*)::int n FROM "O2DOrder" WHERE "tenantId"=$1 AND "deletedAt" IS NULL`, [tenantA]))[0].n);
		assert.equal(parse(await runA.call("count_records", { table: "O2DOrder" })).count, expected);
	});

	it("sum / group / compare agree with independent SQL", async () => {
		const exp = (await direct(`SELECT coalesce(sum("totalAmount"),0)::float s FROM "O2DOrder" WHERE "tenantId"=$1 AND "deletedAt" IS NULL`, [tenantA]))[0].s;
		assert.equal(Number(parse(await runA.call("aggregate_records", { table: "O2DOrder", metric: "sum", column: "totalAmount" })).value), exp);
		const g = parse(await runA.call("group_records", { table: "O2DOrder", group_by: "status", metric: "count" }));
		assert.equal(g.groups.reduce((a: number, r: { value: string }) => a + Number(r.value), 0), Number((await direct(`SELECT count(*)::int n FROM "O2DOrder" WHERE "tenantId"=$1 AND "deletedAt" IS NULL`, [tenantA]))[0].n));
		const cmp = parse(await runA.call("compare_periods", { table: "O2DOrder", metric: "count", current_from: "2020-01-01", current_to: "2030-12-31", previous_from: "2000-01-01", previous_to: "2000-12-31" }));
		assert.equal(cmp.previous.value, 0);
		assert.ok(cmp.current.value >= 0);
	});

	it("search + get_record_details work and sensitive columns are never returned", async () => {
		const s = parse(await runA.call("search_records", { table: "O2DOrder", limit: 3 }));
		assert.ok(s.returned > 0 && s.returned <= 3);
		assert.ok(!("tenantId" in s.rows[0]) && !("poDocumentUrl" in s.rows[0]));
		const one = parse(await runA.call("get_record_details", { table: "O2DOrder", id: s.rows[0].id }));
		assert.equal(one.record.id, s.rows[0].id);
	});

	it("tenant isolation: a record of tenant A is invisible when asking as tenant B", async () => {
		const pool = getMcpPool();
		const idA = parse(await runA.call("search_records", { table: "O2DOrder", columns: ["id"], limit: 1 })).rows[0].id;
		const runB = await createMcpToolRunner(principal({ tenantId: tenantB }), undefined, { pool, getCatalog: () => getCatalog(pool) });
		const rec = parse(await runB.call("get_record_details", { table: "O2DOrder", id: idA }));
		assert.equal(rec.record, null);
		const total = Number((await direct(`SELECT count(*)::int n FROM "O2DOrder" WHERE "deletedAt" IS NULL`))[0].n);
		const b = parse(await runB.call("count_records", { table: "O2DOrder" })).count;
		const a = parse(await runA.call("count_records", { table: "O2DOrder" })).count;
		console.log(`orders: tenantA=${a} tenantB=${b} all-tenants=${total}`);
		assert.ok(a + b <= total);
		await runB.close();
	});

	it("domain authorization on real data: an HR-only user cannot read orders", async () => {
		const pool = getMcpPool();
		const hr = await createMcpToolRunner(principal({ tenantId: tenantA, allowedDomains: new Set(["hr"]) }), undefined, { pool, getCatalog: () => getCatalog(pool) });
		assert.equal((await hr.call("count_records", { table: "O2DOrder" })).isError, true);
		assert.equal((await hr.call("count_records", { table: "HrEmployee" })).isError, false);
		await hr.close();
	});

	it("writes are impossible inside the MCP transaction (defence in depth)", async () => {
		await assert.rejects(runReadOnly(getMcpPool(), (c) => c.query(`UPDATE "O2DCustomer" SET "partyName" = "partyName" WHERE false`)), /read-only transaction/);
		await assert.rejects(runReadOnly(getMcpPool(), (c) => c.query(`CREATE TEMP TABLE x(a int)`)), /read-only transaction/);
	});

	it("every registry table can be described and queried without SQL errors", async () => {
		const cat = await getCatalog(getMcpPool());
		const all = await createMcpToolRunner(principal({ tenantId: tenantA, allowedDomains: new Set(ALL_DOMAINS) }), undefined, { pool: getMcpPool(), getCatalog: () => getCatalog(getMcpPool()) });
		const failures: string[] = [];
		for (const name of cat.tables.keys()) {
			const r = await all.call("search_records", { table: name, limit: 1 });
			if (r.isError) failures.push(`${name}: ${r.text}`);
			const c = await all.call("count_records", { table: name });
			if (c.isError) failures.push(`${name} count: ${c.text}`);
			const t = cat.tables.get(name)!;
			if (t.def.dateColumn) {
				const g = await all.call("group_records", { table: name, group_by: t.def.dateColumn, bucket: "month", metric: "count", limit: 3 });
				if (g.isError) failures.push(`${name} group: ${g.text}`);
			}
		}
		await all.close();
		assert.deepEqual(failures, []);
	});
});
