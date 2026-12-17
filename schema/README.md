# Autorocket database schema (for LLM / SQL generation)

Source: `backend_botivate_os/prisma/schema.prisma` (origin/main, 2026-12-17), copied to `prisma/schema.prisma`.
432 tables, 145 enums, 6229 columns.

- `autorocket_schema.json` - full: meta + sql_rules, enums, every table with `description`, `used_for`, `rules`, `confidence`, `unsure`, and every column with `description`, type, nullable, pk, fk, unique, indexes, relations, `tenant_scoped`, `soft_delete_columns`.
- `autorocket_schema_compact.txt` - same in a text form, one block per table (meaning + rules + columns with meaning). Too big for one prompt (~420 KB): pick 5-15 relevant tables first, then put only those in the prompt.
- `autorocket_schema_groups.json` - tables grouped by module (from section comments; some tables are "ungrouped").

Descriptions were written by reading the backend/frontend code, not guessed from names alone, but they are NOT all verified:
confidence high 209 / medium 215 / low 8 tables. Open points are listed in each table's `unsure`. Treat status values and units marked there as unconfirmed.

Regenerate the structure after the schema changes: `python tools/schema_to_json.py prisma/schema.prisma schema`
(this overwrites the descriptions - keep a copy before regenerating).

Key SQL rules: names are camelCase and case-sensitive, so always double-quote them; filter `"tenantId" = $1` on every tenant_scoped table; respect soft-delete columns.
