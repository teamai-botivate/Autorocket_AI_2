# Testing

```bash
cd chat_claude
npm test                    # 82 tests, no network, no DB
npm run typecheck
RUN_LIVE_DB=1 DOTENV_CONFIG_PATH=../backend_botivate_os/.env \
  npm test -- tests/live-db.test.ts     # 8 read-only checks against the local dev DB
```

Frontend: `cd frontend_botivate_os && npx biome check src/features/aiChat && npm run typecheck`.

## Suites

| File | Covers |
| --- | --- |
| `query.test.ts` | Tenant predicate, bound values, injection attempts, type coercion, limits, date ranges, grouping |
| `catalog.test.ts` | Registry safety, tenantId requirement, column filtering, FKs, agent→domain mapping |
| `auth.test.ts` | JWT validity, wrong secret/expired/`alg:none`, 2FA token rejection, `agents` claim → 403 |
| `mcp.test.ts` | Real MCP client ⇄ server: tool inventory, discovery, READ ONLY transaction, tenant binding, authorization, validation, error redaction, audit events |
| `agent.test.ts` | Tool loop with scripted Claude: tool → result → answer, parallel/multi tools, errors, unknown tool, timeout, iteration/tool caps, abort, refusal, API errors, history trimming, chart blocks |
| `context.test.ts` | Context budget, digest, block extraction/validation |
| `http.test.ts` | Auth, lifecycle, SSE order, persistence, follow-ups, ownership (other user and tenant), validation, regenerate, edit/resend, stop, 409, rate limit, 503 without key |
| `live-db.test.ts` | Catalog from the real schema (27/27 tables), counts/sums/groups vs independent SQL, tenant isolation, domain authz, writes rejected, every table queryable |

## Not covered (be aware)

- Real Anthropic API calls (needs a key): model behaviour, prompt quality, real streaming shapes. Do a manual smoke test (see CLAUDE_API_SETUP).
- `PgChatStore` against a real database (needs `db:init`): the SQL is simple but untested until the schema exists; `MemoryChatStore` mirrors its scoping in tests.
- Frontend interaction tests: the repo has no frontend test runner; UI is covered by lint + typecheck. Add Playwright/Vitest when one is introduced.
- Cross-tenant isolation with two tenants' real data: the dev DB has orders for one tenant, so isolation is proven at SQL/param level and with a second (empty) tenant.
