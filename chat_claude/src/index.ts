import { config } from "./config.js";
import { closePools } from "./db.js";
import { createProductionApp } from "./http/app.js";
import { logger } from "./logger.js";
import { ensureSchema } from "./migrate.js";

const problems: string[] = [];
if (!config.jwtSecret) problems.push("JWT_SECRET is not set (must equal backend_botivate_os JWT_SECRET)");
if (!config.databaseUrl) problems.push("DATABASE_URL is not set");
if (config.isProd && !config.mcpDatabaseUrl) problems.push("MCP_DATABASE_URL (read-only role) is required in production");
if (problems.length) {
	for (const p of problems) logger.error(`config: ${p}`);
	process.exit(1);
}
if (!config.anthropicApiKey) logger.warn("ANTHROPIC_API_KEY is not set: chat requests will return 503 until it is configured");
if (!config.isProd && !process.env.MCP_DATABASE_URL) logger.warn("MCP_DATABASE_URL not set: using DATABASE_URL for MCP in development (queries still run READ ONLY). Use a dedicated read-only role in production.");

await ensureSchema();
const server = createProductionApp().listen(config.port, () => logger.info("chat_claude listening", { port: config.port, model: config.model }));
const shutdown = () => {
	server.close(() => void closePools().then(() => process.exit(0)));
	setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
