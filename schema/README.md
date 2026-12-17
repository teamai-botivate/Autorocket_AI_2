# Autorocket database schema (for LLM / SQL generation)

Source: `backend_botivate_os/prisma/schema.prisma` (origin/main, 2026-12-17), copied to `prisma/schema.prisma`.

- `autorocket_schema.json` - full: meta + sql_rules, enums, every table (columns, types, nullable, pk, fk, unique, indexes, relations, tenant_scoped, soft_delete_columns, notes).
- `autorocket_schema_compact.txt` - one line per table, small enough to put in an LLM prompt.
- `autorocket_schema_groups.json` - tables grouped by module (taken from section comments in the schema; some tables are "ungrouped").

Regenerate after the schema changes:
`python tools/schema_to_json.py prisma/schema.prisma schema`

Key SQL rules: names are camelCase and case-sensitive, so always double-quote them; filter `"tenantId" = $1` on every tenant_scoped table; respect soft-delete columns.
