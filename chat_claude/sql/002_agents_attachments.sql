-- AutoRocket AI Chat — agents + file attachments.
-- ADDITIVE ONLY: adds a column to chat_claude.conversations and a new chat_claude.attachments table.
-- Touches nothing outside schema chat_claude. Apply (after 001) with:  npm run db:init -- --yes

ALTER TABLE chat_claude.conversations
	ADD COLUMN IF NOT EXISTS agent text NOT NULL DEFAULT 'general';

CREATE TABLE IF NOT EXISTS chat_claude.attachments (
	id              uuid PRIMARY KEY,
	message_id      uuid NOT NULL REFERENCES chat_claude.messages(id) ON DELETE CASCADE,
	conversation_id uuid NOT NULL REFERENCES chat_claude.conversations(id) ON DELETE CASCADE,
	tenant_id       text NOT NULL,
	user_id         text NOT NULL,
	name            text NOT NULL,
	mime            text NOT NULL,
	size            integer NOT NULL,
	data            bytea NOT NULL,
	created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_message_idx ON chat_claude.attachments (message_id);
CREATE INDEX IF NOT EXISTS attachments_conversation_idx ON chat_claude.attachments (conversation_id, created_at);
