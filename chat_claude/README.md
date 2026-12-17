# AutoRocket AI Chat (`chat_claude`)

A Claude-powered chat inside AutoRocket. A signed-in user asks a question in plain language; Claude picks **Database MCP tools**, the tools read the company's own data (tenant-scoped, read-only), Claude analyses the result and the answer streams back into the AutoRocket UI.

```
Browser (/ai-chat)  ──Bearer JWT──▶  chat_claude (Express, :5100)
                                       ├─ auth: verify JWT + re-check user/tenant in DB
                                       ├─ conversations: Postgres schema chat_claude
                                       └─ per turn: Claude (Anthropic SDK, streaming, tool loop)
                                              ◀──MCP (in-memory)──▶ Database MCP server
                                                                         └─ read-only queries, tenantId forced
```

| Folder | What |
| --- | --- |
| `src/mcp` | Database MCP server, table registry, safe query builder |
| `src/chat` | Claude tool-calling loop, context management, store, structured blocks |
| `src/http` | REST + SSE API |
| `AI/prompts` | Runtime system prompt files |
| `.claude`, `CLAUDE.md` | Development guidance for Claude Code |
| `sql` | Additive schema for conversations |
| `../frontend_botivate_os/src/features/aiChat` | The chat UI (route `/ai-chat`) |

## Quick start (local)

```bash
cd chat_claude
npm install
cp .env.example .env        # fill JWT_SECRET (same as backend_botivate_os), DATABASE_URL, ANTHROPIC_API_KEY
npm run db:init -- --yes    # one-time: creates schema chat_claude (additive) — review sql/001_chat_schema.sql first
npm run dev                 # http://localhost:5100
```

Frontend: set `NEXT_PUBLIC_CHAT_API_URL=http://localhost:5100` in `frontend_botivate_os/.env`, run it as usual, open **AI Chat** in the sidebar.

## Status — what is verified and what is not

Verified by tests in this repo (`npm test`, 82 tests, plus the read-only live DB test): query builder safety, MCP tools over a real MCP client/server pair, tenant binding, domain authorization, JWT handling, the tool-calling loop against a scripted Claude, REST/SSE API incl. ownership, regenerate, edit, stop, rate limit; MCP tools against the real local database schema.

**Not yet exercised** (needs configuration only you can provide): real calls to the Anthropic API (no `ANTHROPIC_API_KEY` was available), the chat tables in a real database (`db:init` not run without your approval), the browser UI end-to-end. See `docs/TESTING.md`.

## Documentation

[ARCHITECTURE](docs/ARCHITECTURE.md) · [DATABASE_MCP_SETUP](docs/DATABASE_MCP_SETUP.md) · [CLAUDE_API_SETUP](docs/CLAUDE_API_SETUP.md) · [ENVIRONMENT_SETUP](docs/ENVIRONMENT_SETUP.md) · [API_DOCUMENTATION](docs/API_DOCUMENTATION.md) · [SECURITY](docs/SECURITY.md) · [TESTING](docs/TESTING.md)
