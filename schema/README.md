# Autorocket database schema (for LLM / SQL generation)

Source: `backend_botivate_os/prisma/schema.prisma` (origin/main, 2026-12-17), copied to `prisma/schema.prisma`.

- `autorocket_schema.json` - full: meta + sql_rules, enums, every table with `description`, `used_for`, `rules`, `confidence` (high/medium/low), `unsure`, and every column with `description`, type, nullable, pk, fk, unique, indexes, relations, tenant_scoped, soft_delete_columns.
- `autorocket_schema_compact.txt` - per table meaning + rules + one line per column with its meaning (too large for one prompt: pick the relevant tables first).
- `autorocket_schema_groups.json` - tables grouped by module (from schema section comments; some are "ungrouped").

Descriptions were written by reading backend/frontend code. 215 tables are `medium` and 8 are `low` confidence; points the code did not settle are in each table's `unsure` list. Verify those before relying on them (status values, units).

Regenerate the structure after the schema changes: `python tools/schema_to_json.py prisma/schema.prisma schema` (this rebuilds the structure only; descriptions must be merged again).

Key SQL rules: names are camelCase and case-sensitive, so always double-quote them; filter `"tenantId" = $1` on every tenant_scoped table; respect soft-delete columns.
