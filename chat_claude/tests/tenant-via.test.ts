import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMcpToolRunner } from "../src/chat/tools.js";
import { buildAggregate, buildWhere, tenantPredicate } from "../src/mcp/query.js";
import { type RawColumn, buildCatalog } from "../src/mcp/schema.js";
import { prepareSql } from "../src/mcp/sql.js";
import { fakePool, principal } from "./helpers.js";

const col = (table_name: string, column_name: string, data_type: string, udt_name = data_type): RawColumn => ({ table_name, column_name, data_type, udt_name });
const TS = "timestamp without time zone";
const cols = (withParentTenant = true, withTaskId = true): RawColumn[] => [
	col("CdTask", "id", "text"), ...(withParentTenant ? [col("CdTask", "tenantId", "text")] : []), col("CdTask", "title", "text"),
	col("CdTaskOccurrence", "id", "text"), ...(withTaskId ? [col("CdTaskOccurrence", "taskId", "text")] : []), col("CdTaskOccurrence", "assignedToId", "text"),
	col("CdTaskOccurrence", "status", "USER-DEFINED", "CdOccurrenceStatus"), col("CdTaskOccurrence", "scheduledDate", TS), col("CdTaskOccurrence", "notes", "text"),
];
const ENUMS = ["PENDING", "COMPLETED", "COMPLETED_LATE", "MISSED"].map((enumlabel) => ({ typname: "CdOccurrenceStatus", enumlabel }));
const catalog = (c = cols()) => buildCatalog(c, ENUMS, []);

describe("tables scoped through a parent (tenantVia)", () => {
	it("is exposed only when the parent exists, has tenantId, and the link column exists (fail closed)", () => {
		assert.ok(catalog().tables.has("CdTaskOccurrence"));
		assert.ok(!catalog(cols(false)).tables.has("CdTaskOccurrence"), "parent without tenantId → hidden");
		assert.ok(!catalog(cols(true, false)).tables.has("CdTaskOccurrence"), "missing link column → hidden");
		assert.ok(!buildCatalog(cols().filter((c) => c.table_name !== "CdTask"), ENUMS, []).tables.has("CdTaskOccurrence"), "missing parent → hidden");
	});

	it("scopes by the parent's tenant using $1, and hides excluded columns", () => {
		const t = catalog().tables.get("CdTaskOccurrence")!;
		assert.equal(tenantPredicate(t), `"taskId" IN (SELECT "id" FROM "CdTask" WHERE "tenantId" = $1)`);
		const w = buildWhere(t, "tenant-A");
		assert.deepEqual(w.values, ["tenant-A"]);
		assert.ok(w.text.startsWith(`"taskId" IN (SELECT "id" FROM "CdTask" WHERE "tenantId" = $1)`));
		assert.ok(!t.columns.has("notes"));
		const b = buildAggregate(catalog(), { table: "CdTaskOccurrence", metric: "count", filters: [{ column: "status", op: "eq", value: "PENDING" }] }, "tenant-A");
		assert.match(b.text, /FROM "CdTaskOccurrence" WHERE "taskId" IN \(SELECT "id" FROM "CdTask" WHERE "tenantId" = \$1\) AND "status"::text = \$2::text/);
		assert.equal(b.values[0], "tenant-A");
	});

	it("tables with their own tenantId are unchanged", () => {
		const t = catalog().tables.get("CdTask")!;
		assert.equal(tenantPredicate(t), `"tenantId" = $1`);
	});

	it("run_sql wraps a parent-scoped table with the parent-based predicate", () => {
		const p = prepareSql(catalog(), `SELECT count(*) FROM "CdTaskOccurrence" WHERE "status"::text = 'PENDING'`, "tenant-A", 200);
		assert.match(p.text, /WITH "CdTaskOccurrence" AS \(SELECT .* FROM "CdTaskOccurrence" WHERE "taskId" IN \(SELECT "id" FROM "CdTask" WHERE "tenantId" = \$1\)\)/);
		assert.deepEqual(p.values, ["tenant-A"]);
		assert.doesNotMatch(p.text, /"notes"/);
	});

	it("checklist measures: pending, overdue and completed build the right filters for the right tenant", async () => {
		const { pool, log } = fakePool([{ value: "7", row_count: "7" }]);
		const r = await createMcpToolRunner(principal({ tenantId: "tenant-Z" }), undefined, { pool, getCatalog: async () => catalog() });
		const out = JSON.parse((await r.call("query_metrics", { measures: ["checklist.pending_tasks", "checklist.overdue_tasks", "checklist.completed_tasks"] })).text);
		assert.deepEqual(out.results.map((x: { measure: string; value: number }) => [x.measure, x.value]), [["checklist.pending_tasks", 7], ["checklist.overdue_tasks", 7], ["checklist.completed_tasks", 7]]);
		const queries = log.filter((l) => /FROM "CdTaskOccurrence"/.test(l.text));
		assert.equal(queries.length, 3);
		for (const q of queries) assert.equal(q.values?.[0], "tenant-Z");
		const overdue = queries.find((q) => /scheduledDate" </.test(q.text))!;
		assert.match(String(overdue.values?.[2]), /^\d{4}-\d{2}-\d{2}$/);
		assert.ok(queries.some((q) => /= ANY\(\$2::text\[\]\)/.test(q.text) && JSON.stringify(q.values?.[1]) === '["COMPLETED","COMPLETED_LATE"]'));
		await r.close();
	});
});
