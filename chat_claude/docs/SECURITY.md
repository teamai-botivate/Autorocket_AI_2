# Security

## Threat model in one paragraph

Users are authenticated company staff; the model and everything in the database are **untrusted**. Assume Claude can be talked into calling any tool with any arguments, or into obeying text planted in a record. Safety therefore never depends on the model: it is enforced by the server.

## Controls and where they live

| Risk | Control | Proof |
| --- | --- | --- |
| Cross-tenant data | `tenantId = $1` first in every query, tenant closed over at MCP construction (not a tool parameter) | `tests/query.test.ts`, `tests/mcp.test.ts`, live DB test |
| Over-broad data access | Table registry (27 tables, all with `tenantId`); `agents` claim → data domains enforced inside MCP; HR/finance not visible to sales-only users | `tests/catalog.test.ts`, `tests/mcp.test.ts` |
| Child tables without `tenantId` (e.g. checklist occurrences) | `tenantVia` in the registry: scoped as `"taskId" IN (SELECT "id" FROM "CdTask" WHERE "tenantId" = $1)` by the single `tenantPredicate()`; hidden (fail closed) unless parent, link column and parent `tenantId` exist | `tests/tenant-via.test.ts` |
| Sensitive columns | Global deny regex, per-table `exclude`, json/array/url columns dropped | `tests/catalog.test.ts` |
| SQL injection | No model SQL; identifiers from catalog; values bound; fixed keywords validated in the builder | `tests/query.test.ts` (found and fixed a real gap: unvalidated `metric` in the builder) |
| Model-written SQL (`run_sql`, admins only) | Role gate (tool not registered for USER); parsed with `pgsql-ast-parser`, one SELECT only; registry tables of the user's domains only, no schema names; function allowlist; no parameters / FOR UPDATE / functions in FROM; query re-serialised from the AST (comments cannot survive); each table shadowed by a server-built CTE `WHERE "tenantId" = $1` (+ soft-delete) selecting only exposed columns, so the tenant filter and column deny-list are not the model's job; EXPLAIN cost ceiling; READ ONLY + timeout + rollback; row cap; driver errors never echoed | `tests/metrics-sql.test.ts` |
| Writes / destructive SQL | Only SELECT built; transaction is READ ONLY + rollback; production role has SELECT only | live DB test proves `UPDATE`/`CREATE` fail |
| AuthN | HS256 JWT only (alg `none` rejected), 2FA-challenge tokens rejected, user & tenant active re-checked in DB, Bearer header only (no cookies → no CSRF) | `tests/auth.test.ts` |
| Conversation privacy | Tenant + user on every store query; message search scoped; edit/delete checked by owner | `tests/http.test.ts` |
| Prompt injection | System prompt `security-policy.md` + `database-instructions.md` mark data as untrusted; tools are read-only and tenant-bound regardless | design + tests of bounds |
| Secret leakage | Logger redacts sensitive keys; no arguments/results in logs, SSE or audit; errors mapped; Anthropic error bodies never forwarded | `tests/agent.test.ts`, `tests/mcp.test.ts` |
| Abuse / cost | Rate limits (per user), per-turn iteration/tool caps, tool + statement timeouts, 32 KB body limit, one in-flight reply per conversation, optional daily tenant token cap | `tests/agent.test.ts`, `tests/http.test.ts` |
| XSS in UI | Markdown rendered as React elements (no raw HTML), http(s)-only links, chart/KPI blocks validated server-side, CSV export neutralises formulas | code review |

## Operational requirements

- Use a **dedicated read-only DB role** for `MCP_DATABASE_URL` in production (the service refuses to start without it). Consider RLS as a second barrier.
- `JWT_SECRET` shared with the backend: store in the secret manager; rotate together.
- Boardroom tokens last 2 h; a deactivated user is rejected on the next request (DB re-check), but an already-open stream continues until it ends.
- Keep `registry.ts` reviews in code review; adding a table requires a security-reviewer pass.
- The `tool_audit` table records who ran which tool and when (no values). Retain per your policy.

## Known gaps

- Dev DB runs as a superuser; safety there relies on the READ ONLY transaction, not the role.
- Real Anthropic traffic has not been tested in this repo; prompt-injection resistance of the model itself is not claimed — the bounds above are what protect you.
- Stop/lock state is per instance.
- `run_sql` relies on the server-built tenant CTEs, the READ ONLY transaction and the read-only role. Postgres RLS (`app.company_ids`-style policies) is NOT in place yet; adding it would be a second, independent barrier but needs DDL on the shared database, which requires explicit approval.
- `MEASURES` definitions (`src/mcp/measures.ts`) are proposals derived from the Prisma schema and have not been signed off by the business or checked against the live database (`RUN_LIVE_DB=1`).
