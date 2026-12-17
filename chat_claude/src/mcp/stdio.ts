/**
 * Standalone stdio entry for local development / MCP Inspector.
 *   TENANT_ID=<tenant> MCP_DOMAINS=sales,purchase npm run mcp:stdio
 * The tenant is fixed by environment at launch, never by a tool argument.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getMcpPool } from "../db.js";
import { ALL_DOMAINS, type Domain } from "./registry.js";
import { getCatalog } from "./schema.js";
import { createDbMcpServer } from "./server.js";

const tenantId = process.env.TENANT_ID;
if (!tenantId) {
	process.stderr.write("TENANT_ID is required\n");
	process.exit(1);
}
const wanted = process.env.MCP_DOMAINS?.split(",").map((s) => s.trim()) ?? ALL_DOMAINS;
const domains = wanted.filter((d): d is Domain => (ALL_DOMAINS as string[]).includes(d));
const pool = getMcpPool();
const server = createDbMcpServer({ tenantId, userId: "stdio", role: process.env.MCP_ROLE ?? "USER", allowedDomains: new Set(domains), pool, getCatalog: () => getCatalog(pool) });
await server.connect(new StdioServerTransport());
