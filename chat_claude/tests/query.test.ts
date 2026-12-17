import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ToolInputError, buildAggregate, buildById, buildCount, buildGroup, buildSearch, buildWhere, clampLimit, getTable, sanitizeRows } from "../src/mcp/query.js";
import { testCatalog } from "./helpers.js";

const cat = testCatalog();
const T = "tenant-A";

describe("query builder: tenant isolation", () => {
	it("always puts tenantId = $1 first and binds the tenant id", () => {
		const b = buildSearch(cat, { table: "O2DOrder" }, T, 50);
		assert.match(b.text, /WHERE "tenantId" = \$1 AND/);
		assert.equal(b.values[0], T);
		assert.doesNotMatch(b.text, /tenant-A/);
	});
	it("every builder carries the tenant predicate", () => {
		for (const b of [
			buildCount(cat, { table: "O2DOrder" }, T),
			buildAggregate(cat, { table: "O2DOrder", metric: "sum", column: "totalAmount" }, T),
			buildGroup(cat, { table: "O2DOrder", metric: "count", group_by: "status" }, T, 50),
			buildById(cat, "O2DOrder", "abc", T),
		]) {
			assert.match(b.text, /"tenantId" = \$1/);
			assert.equal(b.values[0], T);
		}
	});
	it("a model-supplied 'tenantId' filter is rejected (the column is not exposed)", () => {
		assert.throws(() => buildWhere(getTable(cat, "O2DOrder"), T, [{ column: "tenantId", op: "eq", value: "tenant-B" }]), ToolInputError);
		assert.throws(() => buildSearch(cat, { table: "O2DOrder", columns: ["tenantId"] }, T, 50), ToolInputError);
	});
	it("refuses to build without a tenant id", () => {
		assert.throws(() => buildCount(cat, { table: "O2DOrder" }, ""));
	});
	it("hides soft-deleted rows", () => {
		assert.match(buildCount(cat, { table: "O2DOrder" }, T).text, /"deletedAt" IS NULL/);
	});
});

describe("query builder: injection resistance", () => {
	it("binds hostile values instead of interpolating them", () => {
		const evil = "x'; DROP TABLE \"User\"; --";
		const b = buildSearch(cat, { table: "O2DOrder", filters: [{ column: "orderNo", op: "eq", value: evil }] }, T, 50);
		assert.doesNotMatch(b.text, /DROP/);
		assert.ok(b.values.includes(evil));
	});
	it("rejects identifiers that are not catalog columns", () => {
		for (const bad of ['orderNo"; DROP TABLE x;--', "1=1", "orderNo OR 1=1", "*"]) {
			assert.throws(() => buildSearch(cat, { table: "O2DOrder", filters: [{ column: bad, op: "eq", value: "a" }] }, T, 50), ToolInputError);
			assert.throws(() => buildSearch(cat, { table: "O2DOrder", order_by: bad }, T, 50), ToolInputError);
		}
		assert.throws(() => buildSearch(cat, { table: 'O2DOrder"; DROP' }, T, 50), ToolInputError);
	});
	it("escapes LIKE wildcards in contains", () => {
		const b = buildSearch(cat, { table: "O2DCustomer", filters: [{ column: "partyName", op: "contains", value: "50%_off\\" }] }, T, 50);
		assert.ok(b.values.includes("%50\\%\\_off\\\\%"));
	});
	it("only emits fixed SQL keywords for direction/metric", () => {
		const b = buildSearch(cat, { table: "O2DOrder", direction: "asc" }, T, 50);
		assert.match(b.text, /ASC NULLS LAST/);
		assert.throws(() => buildAggregate(cat, { table: "O2DOrder", metric: "sum; DROP" as never, column: "totalAmount" }, T));
	});
});

describe("query builder: validation", () => {
	it("coerces and validates by column type", () => {
		const w = (f: never) => buildWhere(getTable(cat, "O2DOrder"), T, [f]);
		assert.throws(() => w({ column: "totalAmount", op: "gt", value: "abc" } as never), /number/);
		assert.throws(() => w({ column: "orderDate", op: "gte", value: "yesterday" } as never), /ISO date/);
		assert.throws(() => w({ column: "status", op: "eq", value: "NOPE" } as never), /one of: PENDING, DISPATCHED, CLOSED/);
		assert.doesNotThrow(() => w({ column: "status", op: "eq", value: "pending" } as never));
		assert.throws(() => w({ column: "totalAmount", op: "contains", value: "1" } as never), /text/);
	});
	it("limits filters, in-lists and rows", () => {
		const many = Array.from({ length: 11 }, () => ({ column: "orderNo", op: "eq" as const, value: "a" }));
		assert.throws(() => buildWhere(getTable(cat, "O2DOrder"), T, many), /At most/);
		assert.throws(() => buildWhere(getTable(cat, "O2DOrder"), T, [{ column: "orderNo", op: "in", value: [] }]));
		assert.equal(clampLimit(5000, 50), 50);
		assert.equal(clampLimit(0, 50), 1);
		assert.equal(clampLimit(undefined, 50, 20), 20);
		assert.match(buildSearch(cat, { table: "O2DOrder", limit: 9999 }, T, 50).text, /LIMIT 50 /);
	});
	it("numeric metrics need numeric columns", () => {
		assert.throws(() => buildAggregate(cat, { table: "O2DOrder", metric: "sum", column: "orderNo" }, T), /numeric/);
		assert.throws(() => buildAggregate(cat, { table: "O2DOrder", metric: "sum" }, T), /column/);
		assert.match(buildAggregate(cat, { table: "O2DOrder", metric: "sum", column: "totalAmount" }, T).text, /sum\("totalAmount"\)/);
	});
	it("date ranges use the table date column and an inclusive end day", () => {
		const b = buildCount(cat, { table: "O2DOrder", date_from: "2026-03-01", date_to: "2026-03-31" }, T);
		assert.match(b.text, /"orderDate" >= \$2::timestamp/);
		assert.match(b.text, /"orderDate" < \(\$3::timestamp \+ interval '1 day'\)/);
		assert.throws(() => buildCount(cat, { table: "O2DOrder", date_from: "2026-03-01", date_column: "orderNo" }, T), /date column|Unknown|not a date/);
	});
	it("groups by date bucket and by enum", () => {
		assert.match(buildGroup(cat, { table: "O2DOrder", metric: "sum", column: "totalAmount", group_by: "orderDate", bucket: "month" }, T, 50).text, /date_trunc\('month'/);
		assert.match(buildGroup(cat, { table: "O2DOrder", metric: "count", group_by: "status" }, T, 50).text, /"status"::text AS grp/);
		assert.throws(() => buildGroup(cat, { table: "O2DOrder", metric: "count", group_by: "status", bucket: "month" }, T, 50), /date columns/);
	});
});

describe("sanitizeRows", () => {
	it("makes rows JSON-safe and bounded", () => {
		const { rows, truncated } = sanitizeRows([{ d: new Date("2026-01-02T00:00:00Z"), n: 10n, s: "x".repeat(1000) }]);
		assert.equal(rows[0].d, "2026-01-02T00:00:00.000Z");
		assert.equal(rows[0].n, "10");
		assert.equal((rows[0].s as string).length, 401);
		assert.equal(truncated, false);
		assert.equal(sanitizeRows(Array.from({ length: 100 }, () => ({ a: "x".repeat(300) })), 2000).truncated, true);
	});
});
