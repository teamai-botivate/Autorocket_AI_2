import type { Principal } from "../src/auth.js";
import type { LlmBlock, LlmClient, LlmMessage } from "../src/chat/agent.js";
import type { ToolRunner } from "../src/chat/tools.js";
import { ALL_DOMAINS, type TableDef } from "../src/mcp/registry.js";
import { type RawColumn, type RawFk, buildCatalog } from "../src/mcp/schema.js";

process.env.NODE_ENV = "test";

const col = (table_name: string, column_name: string, data_type: string, udt_name = data_type): RawColumn => ({ table_name, column_name, data_type, udt_name });

export const RAW_COLS: RawColumn[] = [
	col("O2DOrder", "id", "text"), col("O2DOrder", "tenantId", "text"), col("O2DOrder", "orderNo", "text"),
	col("O2DOrder", "customerId", "text"), col("O2DOrder", "totalAmount", "numeric"), col("O2DOrder", "status", "USER-DEFINED", "O2DOrderStatus"),
	col("O2DOrder", "orderDate", "timestamp without time zone"), col("O2DOrder", "deletedAt", "timestamp without time zone"),
	col("O2DOrder", "poDocumentUrl", "text"), col("O2DOrder", "meta", "jsonb"),
	col("O2DCustomer", "id", "text"), col("O2DCustomer", "tenantId", "text"), col("O2DCustomer", "partyName", "text"), col("O2DCustomer", "createdAt", "timestamp without time zone"),
	col("HrEmployee", "id", "integer"), col("HrEmployee", "tenantId", "text"), col("HrEmployee", "name", "text"), col("HrEmployee", "bankAccount", "text"), col("HrEmployee", "joiningDate", "timestamp without time zone"),
	col("User", "id", "text"), col("User", "passwordHash", "text"), // not in registry and no tenantId
	col("Vendor", "id", "text"), col("Vendor", "name", "text"), // registry table, but NO tenantId → must be dropped
];
export const RAW_ENUMS = [
	{ typname: "O2DOrderStatus", enumlabel: "PENDING" }, { typname: "O2DOrderStatus", enumlabel: "DISPATCHED" }, { typname: "O2DOrderStatus", enumlabel: "CLOSED" },
];
export const RAW_FKS: RawFk[] = [
	{ src_table: "O2DOrder", src_col: "customerId", dst_table: "O2DCustomer", dst_col: "id" },
	{ src_table: "O2DOrder", src_col: "tenantId", dst_table: "Tenant", dst_col: "id" },
];
export const testCatalog = () => buildCatalog(RAW_COLS, RAW_ENUMS, RAW_FKS);

export const principal = (over: Partial<Principal> = {}): Principal => ({
	userId: "user-1", tenantId: "tenant-A", role: "ADMIN", allowedDomains: new Set(ALL_DOMAINS), ...over,
});

/** A pg.Pool stand-in that records every statement and returns canned rows. */
export function fakePool(rows: Record<string, unknown>[] = []) {
	const log: { text: string; values?: unknown[] }[] = [];
	const client = {
		query: async (text: string, values?: unknown[]) => {
			log.push({ text, values });
			return { rows: /^(BEGIN|SET|ROLLBACK)/.test(text) ? [] : rows, rowCount: rows.length };
		},
		release: () => undefined,
	};
	return { pool: { connect: async () => client, query: client.query } as never, log };
}

type Step = { text?: string; tools?: { id: string; name: string; input: unknown }[]; stop?: string; usage?: [number, number]; throws?: Error };

/** Scripted Claude: each stream() call consumes the next step. Records every request. */
export function fakeLlm(steps: Step[]) {
	const requests: Record<string, unknown>[] = [];
	let i = 0;
	const llm: LlmClient = {
		stream(params, opts) {
			requests.push(JSON.parse(JSON.stringify(params)));
			const step = steps[Math.min(i++, steps.length - 1)];
			let cb: ((d: string) => void) | undefined;
			return {
				on(_e: string, f: (d: string) => void) { cb = f; return this; },
				async finalMessage(): Promise<LlmMessage> {
					if (opts?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
					if (step.throws) throw step.throws;
					if (step.text) for (const ch of step.text.match(/.{1,5}/gs) ?? []) cb?.(ch);
					const content: LlmBlock[] = [];
					if (step.text) content.push({ type: "text", text: step.text });
					for (const t of step.tools ?? []) content.push({ type: "tool_use", id: t.id, name: t.name, input: t.input });
					return { content, stop_reason: step.stop ?? (step.tools?.length ? "tool_use" : "end_turn"), usage: { input_tokens: step.usage?.[0] ?? 10, output_tokens: step.usage?.[1] ?? 5 } };
				},
			} as never;
		},
	};
	return { llm, requests };
}

export function fakeTools(handler: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }> | { text: string; isError?: boolean }): ToolRunner & { calls: { name: string; args: unknown }[] } {
	const calls: { name: string; args: unknown }[] = [];
	return {
		calls,
		tools: ["list_tables", "search_records", "aggregate_records"].map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } })),
		async call(name, args) { calls.push({ name, args }); const r = await handler(name, args); return { text: r.text, isError: Boolean(r.isError) }; },
		async close() {},
	};
}

export const defsOnly = (names: string[]): TableDef[] => names.map((name) => ({ name, domain: "sales", description: "" }));
