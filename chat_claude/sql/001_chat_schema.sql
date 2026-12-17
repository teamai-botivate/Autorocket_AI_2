-- AutoRocket AI Chat — conversation storage.
-- ADDITIVE ONLY: creates a new schema `chat_claude`; touches no existing table.
-- Review, then apply with:  npm run db:init -- --yes      (see docs/DATABASE_MCP_SETUP.md)

CREATE SCHEMA IF NOT EXISTS chat_claude;

CREATE TABLE IF NOT EXISTS chat_claude.conversations (
	id          uuid PRIMARY KEY,
	tenant_id   text NOT NULL,
	user_id     text NOT NULL,
	title       text NOT NULL DEFAULT 'New chat',
	created_at  timestamptz NOT NULL DEFAULT now(),
	updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_owner_idx
	ON chat_claude.conversations (tenant_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_claude.messages (
	seq             bigserial,
	id              uuid PRIMARY KEY,
	conversation_id uuid NOT NULL REFERENCES chat_claude.conversations(id) ON DELETE CASCADE,
	tenant_id       text NOT NULL,
	user_id         text NOT NULL,
	role            text NOT NULL CHECK (role IN ('user', 'assistant')),
	content         text NOT NULL,
	blocks          jsonb NOT NULL DEFAULT '[]'::jsonb,      -- validated chart / kpi blocks
	tool_trace      jsonb NOT NULL DEFAULT '[]'::jsonb,      -- tool names, status, timing (no arguments/results)
	status          text NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'stopped', 'error')),
	model           text,
	input_tokens    integer NOT NULL DEFAULT 0,
	output_tokens   integer NOT NULL DEFAULT 0,
	created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_idx
	ON chat_claude.messages (conversation_id, created_at, seq);
CREATE INDEX IF NOT EXISTS messages_tenant_day_idx
	ON chat_claude.messages (tenant_id, created_at);

-- Tool execution audit log: WHICH tool ran, for whom, how long. Never argument values or results.
CREATE TABLE IF NOT EXISTS chat_claude.tool_audit (
	id           bigserial PRIMARY KEY,
	tenant_id    text NOT NULL,
	user_id      text NOT NULL,
	conversation_id uuid,
	tool         text NOT NULL,
	table_name   text,
	ok           boolean NOT NULL,
	duration_ms  integer NOT NULL,
	row_count    integer,
	created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tool_audit_tenant_idx ON chat_claude.tool_audit (tenant_id, created_at DESC);
