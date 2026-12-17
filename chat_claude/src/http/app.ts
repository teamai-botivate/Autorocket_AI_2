import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { authMiddleware } from "../auth.js";
import { createAnthropicClient } from "../chat/agent.js";
import { PgChatStore } from "../chat/store.js";
import { createMcpToolRunner } from "../chat/tools.js";
import { config } from "../config.js";
import { getAppPool } from "../db.js";
import { logger } from "../logger.js";
import { createChatRouter, type Deps, isSendMessageRequest } from "./routes.js";
import { mountUi } from "./ui.js";

export function createApp(deps: Deps, mount?: (app: express.Express) => void) {
	const app = express();
	app.set("trust proxy", 1);
	app.use(helmet());
	app.use(
		cors({
			origin: (origin, cb) => (!origin || config.corsOrigins.includes(origin) ? cb(null, true) : cb(new Error("Not allowed by CORS"))),
			credentials: false, // Bearer-token API: no cookies, so no CSRF surface
		}),
	);
	// Small body limit everywhere, except the send-message route, which parses its own (larger) body after auth + rate limit.
	const small = express.json({ limit: "32kb" });
	app.use((req, res, next) => (isSendMessageRequest({ method: req.method, path: req.path }) ? next() : small(req, res, next)));
	app.get("/health", (_req, res) => res.json({ ok: true }));
	app.use("/chat", createChatRouter(deps));
	mount?.(app); // optional extras (built-in UI) before the 404 catch-all
	app.use((_req, res) => res.status(404).json({ success: false, code: "NOT_FOUND", message: "Not found." }));
	const onError: ErrorRequestHandler = (err, _req, res, _next) => {
		logger.error("request failed", { name: err?.name, message: err?.message });
		if (res.headersSent) return;
		if (err?.type === "entity.too.large") return void res.status(413).json({ success: false, code: "PAYLOAD_TOO_LARGE", message: "The message or attached files are too large." });
		res.status(err?.message === "Not allowed by CORS" ? 403 : 500).json({ success: false, code: "INTERNAL", message: "Something went wrong." });
	};
	app.use(onError);
	return app;
}

/** Production wiring: real auth, Postgres store, Anthropic client (or null), in-memory MCP tools. */
export function createProductionApp() {
	const pool = getAppPool();
	return createApp(
		{
		store: new PgChatStore(pool),
		llm: config.anthropicApiKey ? createAnthropicClient() : null,
		auth: authMiddleware,
		makeTools: (p, onToolRun) => createMcpToolRunner(p, { onToolRun }),
		audit: (p, conversationId, e) => {
			pool
				.query(`INSERT INTO chat_claude.tool_audit (tenant_id, user_id, conversation_id, tool, table_name, ok, duration_ms, row_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [p.tenantId, p.userId, conversationId, e.tool, e.table ?? null, e.ok, e.ms, e.rows ?? null])
				.catch(() => undefined);
		},
		},
		mountUi,
	);
}
