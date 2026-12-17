import assert from "node:assert/strict";
import { test } from "node:test";
import { captureSql, inlineParams, recordSql } from "../src/mcp/sqltrace.js";

test("inlineParams puts values into $n placeholders (display only) and escapes quotes", () => {
	assert.equal(inlineParams('SELECT 1 FROM "T" WHERE "tenantId" = $1 AND "n" = $2 AND "ok" = $3', ["c1", "O'Neil", true]), `SELECT 1 FROM "T" WHERE "tenantId" = 'c1' AND "n" = 'O''Neil' AND "ok" = true`);
	assert.equal(inlineParams("x = ANY($1) AND y = $9", [[1, "a"]]), "x = ANY(ARRAY[1, 'a']) AND y = $9");
});

test("captureSql keeps concurrent calls separate", async () => {
	const run = (n: string, ms: number) => captureSql(async () => { await new Promise((r) => setTimeout(r, ms)); recordSql(`SELECT ${n}`); return n; });
	const [a, b] = await Promise.all([run("a", 20), run("b", 5)]);
	assert.deepEqual(a.sql, ["SELECT a"]);
	assert.deepEqual(b.sql, ["SELECT b"]);
});

test("recordSql outside a capture is a no-op", () => {
	assert.doesNotThrow(() => recordSql("SELECT 1"));
});
