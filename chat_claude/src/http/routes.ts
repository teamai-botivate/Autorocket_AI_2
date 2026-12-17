import express, { type Request, type Response, Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { type Principal } from "../auth.js";
import { type LlmClient, runAssistantTurn } from "../chat/agent.js";
import { availableAgents, canUseAgent, getAgent, GENERAL_AGENT, principalForAgent } from "../chat/agents.js";
import { AttachmentError, attachmentsSchema, decodeAttachments, type FileUpload } from "../chat/attachments.js";
import { recentAttachmentMessageIds } from "../chat/context.js";
import type { ChatStore } from "../chat/store.js";
import type { ToolRunner } from "../chat/tools.js";
import type { ChatEvent, Scope, StoredMessage } from "../chat/types.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { openSse } from "./sse.js";

/** JSON body limit of the send-message route: room for the base64 of the allowed attachments. */
export const SEND_BODY_LIMIT_BYTES = Math.ceil((config.maxAttachmentBytes * 2 * 4) / 3) + 64 * 1024;
export const isSendMessageRequest = (req: { method: string; path: string }) => req.method === "POST" && /^\/chat\/conversations\/[^/]+\/messages\/?$/.test(req.path);

export interface Deps {
	store: ChatStore;
	/** null when ANTHROPIC_API_KEY is not configured: chat endpoints answer 503 with instructions. */
	llm: LlmClient | null;
	makeTools: (p: Principal, onToolRun: (e: { tool: string; ok: boolean; ms: number; rows?: number; table?: string }) => void) => Promise<ToolRunner>;
	auth: (req: Request, res: Response, next: (err?: unknown) => void) => void;
	audit?: (p: Principal, conversationId: string, e: { tool: string; ok: boolean; ms: number; rows?: number; table?: string }) => void;
	limits?: { messagesPerMin?: number; perMin?: number };
}

const idSchema = z.string().uuid();
const contentSchema = z.object({ content: z.string().trim().min(1).max(config.maxMessageChars) });
const sendSchema = z.object({ content: z.string().trim().max(config.maxMessageChars).default(""), attachments: attachmentsSchema.optional() });
const titleSchema = z.object({ title: z.string().trim().min(1).max(120) });

const scopeOf = (p: Principal): Scope => ({ tenantId: p.tenantId, userId: p.userId });
const bad = (res: Response, message: string, code = "BAD_REQUEST", status = 400) => res.status(status).json({ success: false, code, message });
const parseId = (req: Request) => {
	const r = idSchema.safeParse(req.params.id);
	return r.success ? r.data : null;
};
const titleFrom = (s: string) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > 60 ? `${t.slice(0, 57)}…` : t;
};

export function createChatRouter(d: Deps): Router {
	const r = Router();
	const active = new Map<string, AbortController>();
	const key = (p: Principal, convId: string) => `${p.tenantId}:${p.userId}:${convId}`;

	r.use(d.auth);
	const keyGenerator = (req: Request) => `${req.principal?.tenantId}:${req.principal?.userId}`;
	r.use(rateLimit({ windowMs: 60_000, limit: d.limits?.perMin ?? config.rateLimitPerMin, keyGenerator, standardHeaders: true, legacyHeaders: false, validate: false, message: { success: false, code: "RATE_LIMITED", message: "Too many requests. Please slow down." } }));
	const sendLimiter = rateLimit({ windowMs: 60_000, limit: d.limits?.messagesPerMin ?? config.rateLimitMessagesPerMin, keyGenerator, standardHeaders: true, legacyHeaders: false, validate: false, message: { success: false, code: "RATE_LIMITED", message: "You are sending messages too quickly. Please wait a moment." } });

	r.get("/status", (req, res) => {
		res.json({ success: true, data: { configured: Boolean(d.llm), model: d.llm ? config.model : null, domains: [...(req.principal as Principal).allowedDomains] } });
	});

	r.get("/agents", (req, res) => {
		res.json({ success: true, data: availableAgents(req.principal as Principal).map(({ key, label, title, description, suggestions }) => ({ key, label, title, description, suggestions })) });
	});

	r.get("/conversations", async (req, res, next) => {
		try {
			const q = typeof req.query.q === "string" ? req.query.q : undefined;
			res.json({ success: true, data: await d.store.listConversations(scopeOf(req.principal as Principal), q) });
		} catch (e) { next(e); }
	});

	r.post("/conversations", async (req, res, next) => {
		try {
			const p = z.object({ title: z.string().trim().min(1).max(120).optional(), agent: z.string().trim().max(40).optional() }).safeParse(req.body ?? {});
			if (!p.success) return bad(res, "Invalid request.");
			const agent = p.data.agent ?? GENERAL_AGENT;
			if (!getAgent(agent)) return bad(res, "Unknown agent.", "UNKNOWN_AGENT");
			if (!canUseAgent(req.principal as Principal, agent)) return bad(res, "You do not have access to this agent. Ask your administrator to enable it.", "AGENT_NOT_ALLOWED", 403);
			res.status(201).json({ success: true, data: await d.store.createConversation(scopeOf(req.principal as Principal), p.data.title ?? "New chat", agent) });
		} catch (e) { next(e); }
	});

	r.get("/conversations/:id", async (req, res, next) => {
		try {
			const id = parseId(req);
			if (!id) return bad(res, "Invalid conversation id.");
			const s = scopeOf(req.principal as Principal);
			const conversation = await d.store.getConversation(s, id);
			if (!conversation) return bad(res, "Conversation not found.", "NOT_FOUND", 404);
			res.json({ success: true, data: { conversation, messages: await d.store.listMessages(s, id) } });
		} catch (e) { next(e); }
	});

	r.patch("/conversations/:id", async (req, res, next) => {
		try {
			const id = parseId(req);
			const b = titleSchema.safeParse(req.body);
			if (!id || !b.success) return bad(res, "Invalid request.");
			const ok = await d.store.renameConversation(scopeOf(req.principal as Principal), id, b.data.title);
			if (!ok) return bad(res, "Conversation not found.", "NOT_FOUND", 404);
			res.json({ success: true });
		} catch (e) { next(e); }
	});

	r.delete("/conversations/:id", async (req, res, next) => {
		try {
			const id = parseId(req);
			if (!id) return bad(res, "Invalid conversation id.");
			const p = req.principal as Principal;
			active.get(key(p, id))?.abort();
			const ok = await d.store.deleteConversation(scopeOf(p), id);
			if (!ok) return bad(res, "Conversation not found.", "NOT_FOUND", 404);
			res.json({ success: true });
		} catch (e) { next(e); }
	});

	r.post("/conversations/:id/stop", (req, res) => {
		const id = parseId(req);
		if (!id) return bad(res, "Invalid conversation id.");
		active.get(key(req.principal as Principal, id))?.abort();
		res.json({ success: true });
	});

	r.get("/usage", async (req, res, next) => {
		try {
			const p = req.principal as Principal;
			const days = Math.min(Math.max(Number.parseInt(String(req.query.days ?? "30"), 10) || 30, 1), 90);
			res.json({ success: true, data: { model: config.model, days: await d.store.usageByDay(scopeOf(p), days), dailyTenantLimit: config.dailyTokenLimitPerTenant || null } });
		} catch (e) { next(e); }
	});

	/**
	 * Shared by send / regenerate / edit: prepares the conversation (via `prepare`), then streams one
	 * assistant turn over SSE and persists the result.
	 */
	async function stream(req: Request, res: Response, prepare: (s: Scope, id: string) => Promise<{ userMessageId?: string; error?: { status: number; code: string; message: string } }>) {
		const p = req.principal as Principal;
		const s = scopeOf(p);
		const id = parseId(req);
		if (!id) return bad(res, "Invalid conversation id.");
		if (!d.llm) return bad(res, "The AI service is not configured: ANTHROPIC_API_KEY is missing on the chat server.", "AI_NOT_CONFIGURED", 503);
		if (config.dailyTokenLimitPerTenant > 0 && (await d.store.tenantTokensToday(p.tenantId)) >= config.dailyTokenLimitPerTenant) {
			return bad(res, "Your company has reached today's AI usage limit. It resets at midnight UTC.", "QUOTA_EXCEEDED", 429);
		}
		const conv = await d.store.getConversation(s, id);
		if (!conv) return bad(res, "Conversation not found.", "NOT_FOUND", 404);
		// The user's access may have changed since the conversation started: re-check the agent every turn.
		if (!canUseAgent(p, conv.agent)) return bad(res, "You no longer have access to this agent. Start a new chat with another agent.", "AGENT_NOT_ALLOWED", 403);
		const k = key(p, id);
		if (active.has(k)) return bad(res, "A response is already being generated for this conversation.", "BUSY", 409);

		const prep = await prepare(s, id);
		if (prep.error) return bad(res, prep.error.message, prep.error.code, prep.error.status);

		const ac = new AbortController();
		active.set(k, ac);
		const sse = openSse(res);
		res.on("close", () => {
			if (!res.writableFinished) ac.abort();
		});
		const emit = (e: ChatEvent) => sse.send(e);
		let tools: ToolRunner | undefined;
		try {
			emit({ type: "start", userMessageId: prep.userMessageId });
			const history = await d.store.listMessages(s, id);
			const ep = principalForAgent(p, conv.agent); // same user/tenant, data areas narrowed to the agent
			tools = await d.makeTools(ep, (e) => d.audit?.(p, id, e));
			const files = await d.store.loadFiles(s, id, recentAttachmentMessageIds(history));
			const result = await runAssistantTurn(d.llm, { principal: ep, history, tools, emit, signal: ac.signal, agent: conv.agent, files });
			const saved: StoredMessage = await d.store.addMessage(s, id, {
				role: "assistant",
				content: result.status === "error" ? (result.error?.message ?? "Something went wrong.") : result.text,
				blocks: result.blocks,
				toolTrace: result.toolTrace,
				status: result.status,
				model: config.model,
				inputTokens: result.inputTokens,
				outputTokens: result.outputTokens,
			});
			if (result.status === "error") emit({ type: "error", code: result.error?.code ?? "INTERNAL", message: result.error?.message ?? "Something went wrong." });
			emit({ type: "done", message: saved });
		} catch (e) {
			logger.error("chat stream failed", { name: (e as Error).name, message: (e as Error).message });
			emit({ type: "error", code: "INTERNAL", message: "Something went wrong. Please try again." });
		} finally {
			active.delete(k);
			await tools?.close().catch(() => undefined);
			sse.close();
		}
	}

	const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: (e?: unknown) => void) => {
		fn(req, res).catch(next);
	};

	r.post("/conversations/:id/messages", sendLimiter, express.json({ limit: SEND_BODY_LIMIT_BYTES }), wrap((req, res) => {
		const b = sendSchema.safeParse(req.body);
		if (!b.success) return Promise.resolve(bad(res, `Message must be at most ${config.maxMessageChars} characters, with at most ${config.maxAttachments} files.`));
		let files: FileUpload[] = [];
		try {
			files = decodeAttachments(b.data.attachments ?? []);
		} catch (e) {
			if (e instanceof AttachmentError) return Promise.resolve(bad(res, e.message, "BAD_ATTACHMENT"));
			throw e;
		}
		if (!b.data.content && files.length === 0) return Promise.resolve(bad(res, "Type a message or attach a file."));
		const content = b.data.content || `Please review the attached file${files.length > 1 ? "s" : ""}.`;
		return stream(req, res, async (s, id) => {
			const existing = await d.store.listMessages(s, id);
			const m = await d.store.addMessage(s, id, { role: "user", content, files });
			if (existing.length === 0) await d.store.renameConversation(s, id, titleFrom(content));
			return { userMessageId: m.id };
		});
	}));

	r.post("/conversations/:id/regenerate", sendLimiter, wrap((req, res) =>
		stream(req, res, async (s, id) => {
			const msgs = await d.store.listMessages(s, id);
			const last = msgs[msgs.length - 1];
			if (!last) return { error: { status: 400, code: "NOTHING_TO_REGENERATE", message: "There is nothing to regenerate." } };
			if (last.role === "assistant") await d.store.deleteMessagesAfter(s, id, last.id, true);
			const remaining = await d.store.listMessages(s, id);
			if (remaining[remaining.length - 1]?.role !== "user") return { error: { status: 400, code: "NOTHING_TO_REGENERATE", message: "There is no question to answer." } };
			return {};
		})));

	r.put("/conversations/:id/messages/:messageId", sendLimiter, wrap((req, res) => {
		const b = contentSchema.safeParse(req.body);
		const mid = idSchema.safeParse(req.params.messageId);
		if (!b.success || !mid.success) return Promise.resolve(bad(res, "Invalid request."));
		return stream(req, res, async (s, id) => {
			const ok = await d.store.updateUserMessage(s, id, mid.data, b.data.content);
			if (!ok) return { error: { status: 404, code: "NOT_FOUND", message: "Message not found or not editable." } };
			await d.store.deleteMessagesAfter(s, id, mid.data, false);
			return { userMessageId: mid.data };
		});
	}));

	return r;
}
