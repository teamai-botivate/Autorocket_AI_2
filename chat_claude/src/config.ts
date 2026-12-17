import "dotenv/config";

const int = (v: string | undefined, d: number): number => {
	const n = Number.parseInt(v ?? "", 10);
	return Number.isFinite(n) && n >= 0 ? n : d;
};
const list = (v: string | undefined): string[] =>
	(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const nodeEnv = process.env.NODE_ENV ?? "development";

export const config = {
	nodeEnv,
	isProd: nodeEnv === "production",
	port: int(process.env.PORT, 5100),
	corsOrigins: [...list(process.env.CORS_ORIGIN), "http://localhost:3000"],
	jwtSecret: process.env.JWT_SECRET ?? "",

	anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
	model: process.env.CLAUDE_MODEL || "claude-opus-5-5",
	effort: (process.env.CLAUDE_EFFORT || "medium") as
		| "low" | "medium" | "high" | "xhigh" | "max",
	maxOutputTokens: int(process.env.CLAUDE_MAX_OUTPUT_TOKENS, 8000),
	anthropicMaxRetries: int(process.env.CLAUDE_MAX_RETRIES, 3),

	databaseUrl: process.env.DATABASE_URL ?? "",
	// Dedicated read-only role for the MCP server. Dev may fall back to the app URL
	// (all MCP queries still run in READ ONLY transactions); prod may not.
	mcpDatabaseUrl:
		process.env.MCP_DATABASE_URL ||
		(nodeEnv === "production" ? "" : (process.env.DATABASE_URL ?? "")),

	maxToolIterations: int(process.env.MAX_TOOL_ITERATIONS, 8),
	maxToolCallsPerTurn: int(process.env.MAX_TOOL_CALLS_PER_TURN, 16),
	toolTimeoutMs: int(process.env.TOOL_TIMEOUT_MS, 20_000),
	mcpMaxRows: int(process.env.MCP_MAX_ROWS, 50),
	mcpStatementTimeoutMs: int(process.env.MCP_STATEMENT_TIMEOUT_MS, 10_000),
	// SQL fallback (admins only). Rows returned to the model, and the planner-cost ceiling above which a query is refused.
	sqlMaxRows: int(process.env.SQL_MAX_ROWS, 200),
	sqlMaxCost: int(process.env.SQL_MAX_COST, 2_000_000),
	contextTokenBudget: int(process.env.CONTEXT_TOKEN_BUDGET, 60_000),
	rateLimitPerMin: int(process.env.RATE_LIMIT_PER_MIN, 60),
	rateLimitMessagesPerMin: int(process.env.RATE_LIMIT_MESSAGES_PER_MIN, 15),
	dailyTokenLimitPerTenant: int(process.env.DAILY_TOKEN_LIMIT_PER_TENANT, 0),
	maxMessageChars: 4000,
	maxAttachments: int(process.env.MAX_ATTACHMENTS, 3),
	maxAttachmentBytes: int(process.env.MAX_ATTACHMENT_BYTES, 5 * 1024 * 1024),
	maxAttachmentTextChars: int(process.env.MAX_ATTACHMENT_TEXT_CHARS, 60_000),
};

export type Config = typeof config;
