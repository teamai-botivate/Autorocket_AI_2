# Autorocket database schema (for LLM / SQL generation)

Source: `backend_botivate_os/prisma/schema.prisma` (origin/main, 2026-12-17), copied to `prisma/schema.prisma`.

- `autorocket_schema.json` - full: meta + sql_rules, enums, every table (432) with description, used_for, rules, confidence, unsure, and every column (6229) with type, nullable, pk, fk, unique and a meaning (`description`). Also indexes, relations, `tenant_scoped`, `soft_delete_columns`.
- `autorocket_schema_compact.txt` - one block per table (meaning + rules + columns with meanings). ~420 KB, too big for one prompt: pick the relevant tables first, then send only those.
- `autorocket_schema_groups.json` - tables grouped by module (from schema section comments; some are "ungrouped").

## Quality
Descriptions were written by reading the backend/frontend code, but not every table was fully verified.
`confidence` per table: high 209, medium 215, low 8. Open doubts are in each table's `unsure` list
(mostly status values and units). Treat medium/low descriptions as hints, not facts.

Regenerate the structure after the schema changes: `python tools/schema_to_json.py prisma/schema.prisma schema`
(this rebuilds structure only; descriptions must be merged again).

Key SQL rules: names are camelCase and case-sensitive, so always double-quote them; filter `"tenantId" = $1` on every
tenant_scoped table; respect soft-delete columns.
