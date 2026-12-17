# Database MCP setup

## What exists

`src/mcp/server.ts` is the Database MCP server (9 tools, see ARCHITECTURE). `src/mcp/registry.ts` is the allowlist of tables. The chat service talks to it in-process; for debugging you can run it over stdio.

## 1. Create the read-only database role (production: required)

Run once as a DBA (adjust names/password; the password goes only in the secret store):

```sql
CREATE ROLE chat_mcp_ro LOGIN PASSWORD '<generated-secret>' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE <your_db> TO chat_mcp_ro;
GRANT USAGE ON SCHEMA public TO chat_mcp_ro;
-- only the registry tables (see src/mcp/registry.ts); never "ALL TABLES":
GRANT SELECT ON "O2DOrder", "O2DCustomer", "O2DInvoice", "O2DDispatch", "L2OLead", "L2OEnquiry", "L2OQuotation",
  "purchase_orders", "purchase_order_items", "purchase_indents", "O2DPurchaseOrder", "Vendor",
  "products", "InventoryTransaction", "InventoryPhysicalStock",
  "PcExpense", "PaymentWorkflowRequest", "TallyVoucher", "TallyLedger", "TallyOutstandingBill",
  "HrEmployee", "HrAttendance", "HrLeave",
  "CTComplaint", "MaintenanceWorkOrder", "Machine", "CdTask" TO chat_mcp_ro;
ALTER ROLE chat_mcp_ro SET default_transaction_read_only = on;
ALTER ROLE chat_mcp_ro SET statement_timeout = '10s';
```

Optional hardening: Postgres Row-Level Security with `current_setting('app.tenant_id')` on each table, as a second tenant barrier beneath the application filter.

`MCP_DATABASE_URL=postgresql://chat_mcp_ro:<secret>@<host>:5432/<db>`. The service refuses to start in production without it. In development it falls back to `DATABASE_URL`; queries are still read-only (see below).

## 2. Safety layers (all active even with a powerful role)

1. Tables: only the registry; must have `tenantId`.
2. Columns: global deny regex (password/secret/token/hash/otp/api key/bank/ifsc/aadhaar/pan/url/photo/signature/lat-long), per-table `exclude`, json/array columns dropped.
3. SQL: built from catalog identifiers; values bound; `"tenantId" = $1` always first; soft-deleted rows hidden.
4. Transaction: `BEGIN READ ONLY` + `SET LOCAL statement_timeout`, always `ROLLBACK`. Verified live that `UPDATE`/`CREATE` fail inside it.
5. Limits: ≤ 50 rows/call, ≤ 10 filters, ≤ 50 `in` values, ≤ 30 KB per result, 20 s tool timeout.

## 3. Conversation tables (needs your approval)

`sql/001_chat_schema.sql` and `sql/002_agents_attachments.sql` (agent column + attachments table) are additive (new schema `chat_claude`; touches no existing table). Review it, then:

```bash
npm run db:init -- --yes     # prints the target host/db (never credentials) and applies every `sql/NNN_*.sql` in order (all idempotent)
```

The app role needs `CREATE` on the database once (to create the schema) and `SELECT/INSERT/UPDATE/DELETE` on `chat_claude`. The service never writes outside that schema.

## 4. Inspect the server manually

```bash
TENANT_ID=<tenant id> MCP_DOMAINS=sales,purchase MCP_DATABASE_URL=... npm run mcp:stdio
npx @modelcontextprotocol/inspector npx tsx src/mcp/stdio.ts   # with the same env
```

## 5. Adding tables

See `CLAUDE.md` → "Adding a table or tool". Run the live DB test afterwards.
