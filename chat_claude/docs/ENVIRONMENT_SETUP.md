# Environment setup

Names only; never commit values. Template: `.env.example`.

| Variable | Required | Notes |
| --- | --- | --- |
| `JWT_SECRET` | yes | Must equal `backend_botivate_os` `JWT_SECRET`. |
| `DATABASE_URL` | yes | App Postgres: user lookup + `chat_claude` schema. |
| `MCP_DATABASE_URL` | prod | Dedicated read-only role. Dev falls back to `DATABASE_URL`. |
| `ANTHROPIC_API_KEY` | for chat | Missing → `503 AI_NOT_CONFIGURED`. |
| `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `CLAUDE_MAX_OUTPUT_TOKENS`, `CLAUDE_MAX_RETRIES` | no | Defaults in `.env.example`. |
| `PORT` (5100), `NODE_ENV`, `CORS_ORIGIN` | no | `CORS_ORIGIN` = comma-separated frontend origins. |
| `MAX_TOOL_ITERATIONS` (8), `MAX_TOOL_CALLS_PER_TURN` (16), `TOOL_TIMEOUT_MS` (20000) | no | Loop protection. |
| `MCP_MAX_ROWS` (50), `MCP_STATEMENT_TIMEOUT_MS` (10000), `CONTEXT_TOKEN_BUDGET` (60000) | no | |
| `RATE_LIMIT_PER_MIN` (60), `RATE_LIMIT_MESSAGES_PER_MIN` (15), `DAILY_TOKEN_LIMIT_PER_TENANT` (0=off) | no | |

Frontend (`frontend_botivate_os/.env`): `NEXT_PUBLIC_CHAT_API_URL` (default `http://localhost:5100`).

## Local development

1. `backend_botivate_os` and its Postgres running as usual (local dev DB).
2. `cd chat_claude && npm install && cp .env.example .env`; fill the variables above.
3. `npm run db:init -- --yes` (once), `npm run dev`.
4. Frontend: add `NEXT_PUBLIC_CHAT_API_URL`, `npm run dev`, open `/ai-chat`.

## Deployment

- Build: `npm run build` → `node dist/index.js` (Node ≥ 20). Run behind the same reverse proxy as the other services (e.g. `chat.<domain>`), HTTPS only.
- nginx for SSE: `proxy_buffering off; proxy_read_timeout 300s;` (the service also sends `X-Accel-Buffering: no` and a 15 s heartbeat).
- Provide `JWT_SECRET`, `DATABASE_URL`, `MCP_DATABASE_URL`, `ANTHROPIC_API_KEY`, `CORS_ORIGIN` (the frontend origin) from the secret store. Run `db:init` once per environment (approval required).
- Health check: `GET /health`. Add the origin to the frontend's `NEXT_PUBLIC_CHAT_API_URL` and rebuild the frontend.
- Several instances: fine, except "Stop" (in-process); use sticky routing per conversation or a Redis lock.
