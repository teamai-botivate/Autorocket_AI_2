import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GLOBAL_COLUMN_DENY, TABLES, domainsForAgents } from "../src/mcp/registry.js";
import { buildCatalog } from "../src/mcp/schema.js";
import { testCatalog } from "./helpers.js";

describe("catalog", () => {
	const cat = testCatalog();
	it("only exposes registry tables that have a tenantId column", () => {
		assert.deepEqual([...cat.tables.keys()].sort(), ["HrEmployee", "O2DCustomer", "O2DOrder"]);
		assert.ok(!cat.tables.has("User"), "unregistered table must not be exposed");
		assert.ok(!cat.tables.has("Vendor"), "registry table without tenantId must be dropped");
	});
	it("never exposes tenantId, denied, json or url columns", () => {
		const order = cat.tables.get("O2DOrder")!;
		for (const hidden of ["tenantId", "poDocumentUrl", "meta"]) assert.ok(!order.columns.has(hidden), hidden);
		assert.ok(!cat.tables.get("HrEmployee")!.columns.has("bankAccount"));
		assert.ok(order.columns.has("orderNo"));
	});
	it("keeps enum values for filtering", () => {
		assert.deepEqual(cat.tables.get("O2DOrder")!.columns.get("status")!.enumValues, ["PENDING", "DISPATCHED", "CLOSED"]);
	});
	it("drops date/softDelete hints that do not exist", () => {
		const c = buildCatalog(
			[{ table_name: "O2DOrder", column_name: "tenantId", data_type: "text", udt_name: "text" }, { table_name: "O2DOrder", column_name: "id", data_type: "text", udt_name: "text" }],
			[], [],
		);
		const t = c.tables.get("O2DOrder")!;
		assert.equal(t.def.dateColumn, undefined);
		assert.equal(t.def.softDelete, undefined);
	});
	it("only keeps foreign keys between exposed tables/columns", () => {
		assert.deepEqual(cat.fks, [{ table: "O2DOrder", column: "customerId", refTable: "O2DCustomer", refColumn: "id" }]);
	});
	it("global deny list catches credential-like names", () => {
		for (const n of ["passwordHash", "twoFactorSecret", "accessToken", "apiKey", "otpCode", "bankAccount", "ifscCode", "aadhaarNo", "billCopyUrl", "raw"]) {
			assert.match(n, GLOBAL_COLUMN_DENY, n);
		}
		for (const n of ["orderNo", "totalAmount", "status", "partyName", "quantity"]) assert.doesNotMatch(n, GLOBAL_COLUMN_DENY, n);
	});
	it("registry has no duplicate tables and never lists identity/credential tables", () => {
		const names = TABLES.map((t) => t.name);
		assert.equal(new Set(names).size, names.length);
		for (const forbidden of ["User", "Tenant", "RefreshToken", "PasswordResetToken", "UserIdentity", "OrgAdminAccount", "EmailChangeToken"]) assert.ok(!names.includes(forbidden), forbidden);
	});
});

describe("agent → domain mapping", () => {
	it("undefined agents claim means unrestricted", () => assert.equal(domainsForAgents(undefined).size, 6));
	it("empty agents means none", () => assert.equal(domainsForAgents([]).size, 0));
	it("maps agents to their data domains", () => {
		assert.deepEqual([...domainsForAgents(["hr"])], ["hr"]);
		const sp = domainsForAgents(["sales", "purchase"]);
		assert.ok(sp.has("sales") && sp.has("purchase") && sp.has("inventory") && !sp.has("hr") && !sp.has("finance"));
		assert.equal(domainsForAgents(["implementer"]).size, 0);
		assert.equal(domainsForAgents(["bogus"]).size, 0);
	});
});
