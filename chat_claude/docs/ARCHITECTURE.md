# Architecture

## Existing system (inspected, unchanged)

- `backend_botivate_os`: Node/Express + Prisma 7 on PostgreSQL. 405 tables, 332 with `tenantId` (multi-tenant by column). JWT (HS256, `JWT_SECRET`), roles `SUPERADMIN/ADMIN/USER`, per-user menu/agent permissions.
- `frontend_botivate_os`: Next.js 16, React 19, Tailwind, TanStack Query, recharts, axios (`/auth/boardroom-token` issues a 2 h JWT with `userId, tenantId, role, agents?`).
- Sibling AI services (`Autorocket_AI`, `Guider_AutoRocket`) are separate deploys sharing the DB and JWT secret. `chat_claude` follows that pattern.
- No existing MCP server and no existing chat feature to reuse (`src/services/ai/claude.ts` is a small single-shot helper, left untouched).

## Decisions

| Decision | Why |
| --- | --- |
| Separate service `chat_claude` in TypeScript | Matches repo pattern; same language as the backend; the official TS Anthropic + MCP SDKs; no change to the production backend's deploy. |
| Reuse `/auth/boardroom-token` | No new auth endpoint or change in `backend_botivate_os`; token already carries tenant and the user's AI agent permissions. |
| MCP over an **in-memory transport**, one server instance per turn | Real MCP protocol (`tools/list`, `tools/call`) with no child process or network hop; the principal is closed over at construction so the model cannot see or change tenant/domains. A stdio entry exists for MCP Inspector. |
| Curated **registry** of 27 tables, columns read from `information_schema` | Never exposes identity/credential tables; no schema drift; sensitive columns filtered centrally. |
| Structured tools first, guarded SQL last | Preferred path: `query_metrics` (named measures with fixed definitions) and the table-level tools → validated arguments → parameterised SQL built from catalog identifiers. Fallback `run_sql`, ADMIN/SUPERADMIN only, used when those cannot answer: Claude's SELECT is parsed (`pgsql-ast-parser`), limited to visible registry tables and an allowlist of functions, re-serialised, and wrapped in server-built tenant-scoped CTEs that shadow the table names; EXPLAIN cost check, READ ONLY transaction, statement timeout, row cap. This replaces the earlier "no SQL from Claude" rule at the owner's request. |
| Parent-scoped tables (`tenantVia`) | Some module tables (checklist occurrences) have no `tenantId`; the registry scopes them through their parent table. Fail-closed, one shared predicate builder. |
| Measures are a naming layer, not Cube | `src/mcp/measures.ts` maps `sales.order_value` etc. to table + aggregate + built-in filters over the same schema catalog. No Cube/semantic-layer service. Definitions are proposals pending business sign-off. |
| Conversations in new schema `chat_claude` (same Postgres) | "Use the existing database", additive, no change to Prisma schema/migrations. Applying it needs approval. |
| SSE over `fetch` | Needs the `Authorization` header (EventSource cannot); works behind nginx with `X-Accel-Buffering: no`. |
| Charts/KPIs as validated fenced JSON blocks | Model emits ```` ```chart ```` / ```` ```kpi ````; the server validates with zod and returns structured `blocks`; invalid blocks are dropped. |

## Request flow

1. `POST /chat/conversations/:id/messages` → auth (JWT + DB re-check) → rate limit → ownership check → single in-flight lock.
2. Save the user message, open SSE, load history, `buildContext` trims to the token budget (older user questions become a short digest).
3. `createMcpToolRunner(principal)` connects an MCP client to a fresh `createDbMcpServer` bound to that tenant/domains.
4. `runAssistantTurn`: stream from Claude → on `tool_use` run tools in parallel (per-tool timeout, per-turn caps) → return `tool_result`s → repeat until `end_turn`. At the iteration cap one last call is made with `tool_choice: none`.
5. Final text → `extractBlocks` → saved with token usage and a tool trace (labels/timing only) → `done` event.

## MCP tool inventory

| Tool | Purpose |
| --- | --- |
| `list_tables` | Tables the user may query (name, domain, description, date column) |
| `describe_table` | Columns, types, enum values |
| `get_relationships` | Foreign keys between queryable tables |
| `search_records` | Filter / text search / sort / paginate (≤ 50 rows per call) |
| `count_records` | Count with filters / date range |
| `aggregate_records` | count, sum, avg, min, max |
| `group_records` | Metric per group or date bucket (day…year), top-N |
| `compare_periods` | Metric over two ranges with change and % change |
| `get_record_details` | One record by id |
| `query_metrics` | Preferred: named business measures, optional group-by dimension, filters, date range, previous-period / previous-year comparison; returns an `interpretation` and `data_as_of` |
| `run_sql` | ADMIN/SUPERADMIN only, last resort: one validated, tenant-scoped SELECT (≤ `SQL_MAX_ROWS` rows, planner cost ≤ `SQL_MAX_COST`) |

Tool order enforced by the runtime prompt: `query_metrics` → table-level tools → `run_sql` → an honest "I can't answer this". Fall-through is visible in the tool trace (labels and timing only).

Filters: `eq neq gt gte lt lte in contains starts_with is_null not_null between`. All values bound; enums validated; dates ISO.

## Data domains and authorization

Each table has a domain. The `agents` claim maps to domains (`cfo`→finance/sales/purchase/inventory, `hr`→hr, `sales`→sales, `purchase`→purchase/inventory, `coo`→ops/inventory/sales/purchase, `accountant`→finance, `strategy`→all but HR, `super`→all, `implementer`→none). Absent claim = unrestricted (SUPERADMIN / ADMIN without explicit rows), same rule the Boardroom uses. A user with no domain gets `403 AI_ACCESS_DENIED`.

## Conversation model

`chat_claude.conversations(id, tenant_id, user_id, title, created_at, updated_at)`, `messages(id, conversation_id, tenant_id, user_id, role, content, blocks, tool_trace, status, model, tokens…)`, `tool_audit(tenant_id, user_id, tool, table_name, ok, duration_ms, row_count)`. Every query filters by tenant **and** user.

## Agents

A conversation has an `agent` (`general`, `cfo`, `accountant`, `coo`, `hr`, `sales`, `purchase`, `strategy`, `super` — the Boardroom keys). `src/chat/agents.ts` holds the catalogue; each agent's persona is `AI/prompts/agents/<key>.md`, sent as an extra cached system block. Access: `general` is always allowed; any other agent only if the token's `agents` claim includes it (absent claim = all), re-checked on every turn. Data: the MCP server for the turn is built with `allowedDomains = agent domains ∩ token domains`, so an agent can narrow but never widen what the user may read.

## Attachments

Files travel as base64 in the send-message body (route-level body limit, parsed after auth and rate limit). `src/chat/attachments.ts` validates type, size, count and magic bytes. Bytes are stored in `chat_claude.attachments` (tenant+user scoped); API responses carry metadata only. Images and PDFs go to Claude as native content blocks, text/CSV inline inside `<file_content>` (treated as data, see security policy). Only the 2 newest attachment-carrying messages are re-sent in full; older ones are replaced by a one-line note. Excel is not parsed (export CSV).

## Voice input

Browser speech recognition (Web Speech API) in the frontend; nothing reaches this server except the final typed text.

## Known limits / future work

- Stop uses an in-process map: with several instances, route a conversation to one instance or move the lock to Redis (the backend already has Redis).
- Tables are not joined by tools; Claude links records in two calls (ids → names). A `join` tool is possible later.
- "All Companies" mode (multi-tenant tokens with a `companies` claim) is deliberately ignored: chat always uses the single `tenantId`.
- Server-side refusal fallbacks (`fallbacks`, beta) and Anthropic prompt-caching TTL tuning are not enabled; the static system prompt already carries `cache_control`.
