import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Principal } from "../auth.js";
import { getMcpPool } from "../db.js";
import { createDbMcpServer, type McpContext } from "../mcp/server.js";
import { getCatalog } from "../mcp/schema.js";

export interface ToolDef {
	name: string;
	description: string;
	input_schema: Record<string, unknown>;
}

export interface ToolRunner {
	tools: ToolDef[];
	call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
	close(): Promise<void>;
}

/**
 * Connects an MCP client to the tenant-bound Database MCP server over an in-memory transport:
 * a real MCP session (tools/list, tools/call), no child process, no network hop. The principal is
 * baked into the server instance; the model cannot pass or change it.
 */
export async function createMcpToolRunner(p: Principal, hooks?: Pick<McpContext, "onToolRun">, ctxOverride?: Partial<McpContext>): Promise<ToolRunner> {
	const pool = ctxOverride?.pool ?? getMcpPool();
	const server = createDbMcpServer({
		tenantId: p.tenantId,
		userId: p.userId,
		role: p.role,
		allowedDomains: p.allowedDomains,
		pool,
		getCatalog: ctxOverride?.getCatalog ?? (() => getCatalog(pool)),
		onToolRun: hooks?.onToolRun,
	});
	const client = new Client({ name: "autorocket-chat", version: "1.0.0" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	const listed = await client.listTools();
	return {
		tools: listed.tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema as Record<string, unknown> })),
		async call(name, args) {
			const r = await client.callTool({ name, arguments: args });
			const text = (r.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
			return { text, isError: Boolean(r.isError) };
		},
		async close() {
			await Promise.allSettled([client.close(), server.close()]);
		},
	};
}
