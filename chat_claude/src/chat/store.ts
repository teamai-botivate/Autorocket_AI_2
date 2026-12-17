import type pg from "pg";
import { randomUUID } from "node:crypto";
import type { FileUpload } from "./attachments.js";
import type { AttachmentMeta, Block, Conversation, Scope, StoredMessage, ToolTraceItem } from "./types.js";

export interface NewMessage {
	role: "user" | "assistant";
	content: string;
	blocks?: Block[];
	toolTrace?: ToolTraceItem[];
	status?: StoredMessage["status"];
	model?: string | null;
	inputTokens?: number;
	outputTokens?: number;
	/** Files attached to a user message (validated by decodeAttachments). */
	files?: FileUpload[];
}

export interface UsageRow {
	day: string;
	inputTokens: number;
	outputTokens: number;
	messages: number;
}

/** Every method is scoped by tenant AND user: a conversation is private to its owner. */
export interface ChatStore {
	createConversation(s: Scope, title: string, agent?: string): Promise<Conversation>;
	listConversations(s: Scope, search?: string): Promise<Conversation[]>;
	getConversation(s: Scope, id: string): Promise<Conversation | null>;
	renameConversation(s: Scope, id: string, title: string): Promise<boolean>;
	deleteConversation(s: Scope, id: string): Promise<boolean>;
	listMessages(s: Scope, conversationId: string): Promise<StoredMessage[]>;
	addMessage(s: Scope, conversationId: string, m: NewMessage): Promise<StoredMessage>;
	/** File bytes of the given messages (for building the model context). Scoped by tenant AND user. */
	loadFiles(s: Scope, conversationId: string, messageIds: string[]): Promise<Map<string, FileUpload[]>>;
	updateUserMessage(s: Scope, conversationId: string, messageId: string, content: string): Promise<boolean>;
	/** Deletes messages created after the given one (exclusive) — or the message itself too when inclusive. */
	deleteMessagesAfter(s: Scope, conversationId: string, messageId: string, inclusive: boolean): Promise<void>;
	usageByDay(s: Scope, days: number): Promise<UsageRow[]>;
	tenantTokensToday(tenantId: string): Promise<number>;
}

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

type MsgRow = {
	id: string; conversation_id: string; role: "user" | "assistant"; content: string; blocks: Block[]; tool_trace: ToolTraceItem[];
	status: StoredMessage["status"]; model: string | null; input_tokens: number; output_tokens: number; created_at: Date;
};
const toMsg = (r: MsgRow, attachments: AttachmentMeta[] = []): StoredMessage => ({
	id: r.id, conversationId: r.conversation_id, role: r.role, content: r.content, blocks: r.blocks ?? [], toolTrace: r.tool_trace ?? [], attachments,
	status: r.status, model: r.model, inputTokens: r.input_tokens, outputTokens: r.output_tokens, createdAt: iso(r.created_at),
});
type ConvRow = { id: string; title: string; agent: string; created_at: Date; updated_at: Date };
const toConv = (r: ConvRow): Conversation => ({ id: r.id, title: r.title, agent: r.agent, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Postgres implementation (schema chat_claude, created by sql/001_chat_schema.sql). */
export class PgChatStore implements ChatStore {
	constructor(private pool: pg.Pool) {}

	async createConversation(s: Scope, title: string, agent = "general") {
		const { rows } = await this.pool.query<ConvRow>(
			`INSERT INTO chat_claude.conversations (id, tenant_id, user_id, title, agent) VALUES ($1,$2,$3,$4,$5) RETURNING id, title, agent, created_at, updated_at`,
			[randomUUID(), s.tenantId, s.userId, title.slice(0, 120), agent],
		);
		return toConv(rows[0]);
	}

	async listConversations(s: Scope, search?: string) {
		const params: unknown[] = [s.tenantId, s.userId];
		let where = "c.tenant_id = $1 AND c.user_id = $2";
		if (search?.trim()) {
			params.push(`%${likeEscape(search.trim().slice(0, 100))}%`);
			where += ` AND (c.title ILIKE $3 ESCAPE '\\' OR EXISTS (SELECT 1 FROM chat_claude.messages m WHERE m.conversation_id = c.id AND m.content ILIKE $3 ESCAPE '\\'))`;
		}
		const { rows } = await this.pool.query<ConvRow>(
			`SELECT c.id, c.title, c.agent, c.created_at, c.updated_at FROM chat_claude.conversations c WHERE ${where} ORDER BY c.updated_at DESC LIMIT 200`,
			params,
		);
		return rows.map(toConv);
	}

	async getConversation(s: Scope, id: string) {
		const { rows } = await this.pool.query<ConvRow>(
			`SELECT id, title, agent, created_at, updated_at FROM chat_claude.conversations WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
			[id, s.tenantId, s.userId],
		);
		return rows[0] ? toConv(rows[0]) : null;
	}

	async renameConversation(s: Scope, id: string, title: string) {
		const r = await this.pool.query(
			`UPDATE chat_claude.conversations SET title = $4, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
			[id, s.tenantId, s.userId, title.slice(0, 120)],
		);
		return (r.rowCount ?? 0) > 0;
	}

	async deleteConversation(s: Scope, id: string) {
		const r = await this.pool.query(`DELETE FROM chat_claude.conversations WHERE id = $1 AND tenant_id = $2 AND user_id = $3`, [id, s.tenantId, s.userId]);
		return (r.rowCount ?? 0) > 0;
	}

	async listMessages(s: Scope, conversationId: string) {
		const { rows } = await this.pool.query<MsgRow>(
			`SELECT id, conversation_id, role, content, blocks, tool_trace, status, model, input_tokens, output_tokens, created_at
			   FROM chat_claude.messages WHERE conversation_id = $1 AND tenant_id = $2 AND user_id = $3 ORDER BY created_at, seq`,
			[conversationId, s.tenantId, s.userId],
		);
		if (rows.length === 0) return [];
		const att = await this.pool.query<{ id: string; message_id: string; name: string; mime: string; size: number }>(
			`SELECT id, message_id, name, mime, size FROM chat_claude.attachments WHERE conversation_id = $1 AND tenant_id = $2 AND user_id = $3 ORDER BY created_at`,
			[conversationId, s.tenantId, s.userId],
		);
		const by = new Map<string, AttachmentMeta[]>();
		for (const a of att.rows) by.set(a.message_id, [...(by.get(a.message_id) ?? []), { id: a.id, name: a.name, mime: a.mime, size: a.size }]);
		return rows.map((r) => toMsg(r, by.get(r.id)));
	}

	async loadFiles(s: Scope, conversationId: string, messageIds: string[]) {
		const out = new Map<string, FileUpload[]>();
		if (messageIds.length === 0) return out;
		const { rows } = await this.pool.query<{ message_id: string; name: string; mime: string; data: Buffer }>(
			`SELECT message_id, name, mime, data FROM chat_claude.attachments WHERE conversation_id = $1 AND tenant_id = $2 AND user_id = $3 AND message_id = ANY($4::uuid[]) ORDER BY created_at`,
			[conversationId, s.tenantId, s.userId, messageIds],
		);
		for (const r of rows) out.set(r.message_id, [...(out.get(r.message_id) ?? []), { name: r.name, mime: r.mime, data: r.data }]);
		return out;
	}

	async addMessage(s: Scope, conversationId: string, m: NewMessage) {
		const { rows } = await this.pool.query<MsgRow>(
			`INSERT INTO chat_claude.messages (id, conversation_id, tenant_id, user_id, role, content, blocks, tool_trace, status, model, input_tokens, output_tokens)
			 SELECT $1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12
			  WHERE EXISTS (SELECT 1 FROM chat_claude.conversations WHERE id = $2 AND tenant_id = $3 AND user_id = $4)
			 RETURNING id, conversation_id, role, content, blocks, tool_trace, status, model, input_tokens, output_tokens, created_at`,
			[randomUUID(), conversationId, s.tenantId, s.userId, m.role, m.content, JSON.stringify(m.blocks ?? []), JSON.stringify(m.toolTrace ?? []), m.status ?? "complete", m.model ?? null, m.inputTokens ?? 0, m.outputTokens ?? 0],
		);
		if (!rows[0]) throw new Error("Conversation not found");
		const metas: AttachmentMeta[] = [];
		for (const f of m.files ?? []) {
			const id = randomUUID();
			await this.pool.query(
				`INSERT INTO chat_claude.attachments (id, message_id, conversation_id, tenant_id, user_id, name, mime, size, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
				[id, rows[0].id, conversationId, s.tenantId, s.userId, f.name, f.mime, f.data.length, f.data],
			);
			metas.push({ id, name: f.name, mime: f.mime, size: f.data.length });
		}
		await this.pool.query(`UPDATE chat_claude.conversations SET updated_at = now() WHERE id = $1 AND tenant_id = $2 AND user_id = $3`, [conversationId, s.tenantId, s.userId]);
		return toMsg(rows[0], metas);
	}

	async updateUserMessage(s: Scope, conversationId: string, messageId: string, content: string) {
		const r = await this.pool.query(
			`UPDATE chat_claude.messages SET content = $5 WHERE id = $1 AND conversation_id = $2 AND tenant_id = $3 AND user_id = $4 AND role = 'user'`,
			[messageId, conversationId, s.tenantId, s.userId, content],
		);
		return (r.rowCount ?? 0) > 0;
	}

	async deleteMessagesAfter(s: Scope, conversationId: string, messageId: string, inclusive: boolean) {
		await this.pool.query(
			`DELETE FROM chat_claude.messages m
			  USING chat_claude.messages ref
			  WHERE ref.id = $1 AND ref.conversation_id = $2 AND ref.tenant_id = $3 AND ref.user_id = $4
			    AND m.conversation_id = ref.conversation_id AND m.tenant_id = $3 AND m.user_id = $4
			    AND (m.created_at, m.seq) ${inclusive ? ">=" : ">"} (ref.created_at, ref.seq)`,
			[messageId, conversationId, s.tenantId, s.userId],
		);
	}

	async usageByDay(s: Scope, days: number) {
		const { rows } = await this.pool.query(
			`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, sum(input_tokens)::int AS i, sum(output_tokens)::int AS o, count(*) FILTER (WHERE role = 'assistant')::int AS n
			   FROM chat_claude.messages WHERE tenant_id = $1 AND user_id = $2 AND created_at > now() - ($3 || ' days')::interval
			  GROUP BY 1 ORDER BY 1 DESC`,
			[s.tenantId, s.userId, String(Math.min(Math.max(days, 1), 90))],
		);
		return rows.map((r) => ({ day: r.day, inputTokens: r.i, outputTokens: r.o, messages: r.n }));
	}

	async tenantTokensToday(tenantId: string) {
		const { rows } = await this.pool.query(
			`SELECT coalesce(sum(input_tokens + output_tokens), 0)::bigint AS t FROM chat_claude.messages WHERE tenant_id = $1 AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`,
			[tenantId],
		);
		return Number(rows[0]?.t ?? 0);
	}
}

/** In-memory store for tests. Enforces the same tenant+user scoping as the Postgres one. */
export class MemoryChatStore implements ChatStore {
	convs: (Conversation & Scope)[] = [];
	msgs: (StoredMessage & Scope)[] = [];
	files = new Map<string, FileUpload[]>();
	private n = 0;
	private own = (s: Scope, id: string) => this.convs.find((c) => c.id === id && c.tenantId === s.tenantId && c.userId === s.userId);

	async createConversation(s: Scope, title: string, agent = "general") {
		const now = new Date(++this.n).toISOString();
		const c = { id: randomUUID(), title, agent, createdAt: now, updatedAt: now, ...s };
		this.convs.push(c);
		return { id: c.id, title, agent, createdAt: now, updatedAt: now };
	}
	async listConversations(s: Scope, search?: string) {
		return this.convs
			.filter((c) => c.tenantId === s.tenantId && c.userId === s.userId && (!search || c.title.toLowerCase().includes(search.toLowerCase()) || this.msgs.some((m) => m.conversationId === c.id && m.content.toLowerCase().includes(search.toLowerCase()))))
			.map(({ id, title, agent, createdAt, updatedAt }) => ({ id, title, agent, createdAt, updatedAt }));
	}
	async getConversation(s: Scope, id: string) {
		const c = this.own(s, id);
		return c ? { id: c.id, title: c.title, agent: c.agent, createdAt: c.createdAt, updatedAt: c.updatedAt } : null;
	}
	async renameConversation(s: Scope, id: string, title: string) {
		const c = this.own(s, id);
		if (c) c.title = title;
		return Boolean(c);
	}
	async deleteConversation(s: Scope, id: string) {
		const c = this.own(s, id);
		if (!c) return false;
		this.convs = this.convs.filter((x) => x !== c);
		this.msgs = this.msgs.filter((m) => m.conversationId !== id);
		return true;
	}
	async listMessages(s: Scope, id: string) {
		return this.msgs.filter((m) => m.conversationId === id && m.tenantId === s.tenantId && m.userId === s.userId);
	}
	async addMessage(s: Scope, id: string, m: NewMessage) {
		if (!this.own(s, id)) throw new Error("Conversation not found");
		const msg = {
			id: randomUUID(), conversationId: id, role: m.role, content: m.content, blocks: m.blocks ?? [], toolTrace: m.toolTrace ?? [],
			attachments: [] as AttachmentMeta[], status: m.status ?? "complete", model: m.model ?? null, inputTokens: m.inputTokens ?? 0, outputTokens: m.outputTokens ?? 0,
			createdAt: new Date(++this.n).toISOString(), ...s,
		} satisfies StoredMessage & Scope;
		for (const f of m.files ?? []) msg.attachments.push({ id: randomUUID(), name: f.name, mime: f.mime, size: f.data.length });
		if (m.files?.length) this.files.set(msg.id, m.files);
		this.msgs.push(msg);
		return msg;
	}
	async loadFiles(s: Scope, id: string, messageIds: string[]) {
		const out = new Map<string, FileUpload[]>();
		const mine = new Set((await this.listMessages(s, id)).map((m) => m.id));
		for (const mid of messageIds) if (mine.has(mid) && this.files.has(mid)) out.set(mid, this.files.get(mid) as FileUpload[]);
		return out;
	}
	async updateUserMessage(s: Scope, id: string, messageId: string, content: string) {
		const m = this.msgs.find((x) => x.id === messageId && x.conversationId === id && x.tenantId === s.tenantId && x.userId === s.userId && x.role === "user");
		if (m) m.content = content;
		return Boolean(m);
	}
	async deleteMessagesAfter(s: Scope, id: string, messageId: string, inclusive: boolean) {
		const list = await this.listMessages(s, id);
		const idx = list.findIndex((m) => m.id === messageId);
		if (idx < 0) return;
		const doomed = new Set(list.slice(inclusive ? idx : idx + 1).map((m) => m.id));
		this.msgs = this.msgs.filter((m) => !doomed.has(m.id));
	}
	async usageByDay() {
		return [] as UsageRow[];
	}
	async tenantTokensToday(tenantId: string) {
		return this.msgs.filter((m) => m.tenantId === tenantId).reduce((a, m) => a + m.inputTokens + m.outputTokens, 0);
	}
}
