import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Request } from "express";
import { type Principal } from "../src/auth.js";
import { MemoryChatStore } from "../src/chat/store.js";
import { createApp } from "../src/http/app.js";
import type { Deps } from "../src/http/routes.js";
import { fakeLlm, fakeTools, principal } from "./helpers.js";

/** Test auth: header "x-test: tenant:user[:domains]" stands in for the verified JWT. */
const testAuth: Deps["auth"] = (req: Request, res, next) => {
	const h = req.headers["x-test"];
	if (typeof h !== "string") return void res.status(401).json({ success: false, code: "NO_TOKEN" });
	const [tenantId, userId] = h.split(":");
	req.principal = principal({ tenantId, userId });
	next();
};

let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let base = "";
let store: MemoryChatStore;
let llmScript: ReturnType<typeof fakeLlm>;

const hdr = (who = "t1:alice") => ({ "content-type": "application/json", "x-test": who });
const api = async (path: string, init: RequestInit & { who?: string } = {}) => {
	const { who, ...rest } = init;
	const r = await fetch(base + path, { ...rest, headers: { ...hdr(who), ...(rest.headers as object) } });
	return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text() };
};
async function sse(path: string, init: RequestInit & { who?: string } = {}) {
	const { who, ...rest } = init;
	const r = await fetch(base + path, { method: "POST", ...rest, headers: { ...hdr(who), ...(rest.headers as object) } });
	if (!r.headers.get("content-type")?.includes("event-stream")) return { status: r.status, events: [] as { event: string; data: any }[], json: await r.json() };
	const text = await r.text();
	const events = text.split("\n\n").filter((b) => b.startsWith("event:")).map((b) => ({ event: /event: (.*)/.exec(b)![1], data: JSON.parse(/data: (.*)/.exec(b)![1]) }));
	return { status: r.status, events, json: null };
}
const mk = async (who = "t1:alice") => (await api("/chat/conversations", { method: "POST", body: "{}", who })).body.data.id as string;

function start(llm: Deps["llm"], limits?: Deps["limits"]) {
	store = new MemoryChatStore();
	const app = createApp({ store, llm, auth: testAuth, makeTools: async () => fakeTools(() => ({ text: "{}" })), limits });
	server = app.listen(0);
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("chat HTTP API", () => {
	before(() => {
		llmScript = fakeLlm([{ text: "Answer one.", usage: [10, 3] }]);
		start(llmScript.llm);
	});
	after(() => server.close());

	it("requires authentication", async () => {
		const r = await fetch(`${base}/chat/conversations`);
		assert.equal(r.status, 401);
	});

	it("health is public", async () => assert.equal((await fetch(`${base}/health`)).status, 200));

	it("conversation lifecycle: create, list, rename, delete", async () => {
		const id = await mk();
		assert.equal((await api("/chat/conversations")).body.data.length >= 1, true);
		assert.equal((await api(`/chat/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ title: "Renamed" }) })).status, 200);
		assert.equal((await api(`/chat/conversations/${id}`)).body.data.conversation.title, "Renamed");
		assert.equal((await api(`/chat/conversations?q=renam`)).body.data.length, 1);
		assert.equal((await api(`/chat/conversations/${id}`, { method: "DELETE" })).status, 200);
		assert.equal((await api(`/chat/conversations/${id}`)).status, 404);
	});

	it("streams a response over SSE, persists both messages, auto-titles the chat", async () => {
		const id = await mk();
		const r = await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "Show total sales this month" }) });
		assert.equal(r.status, 200);
		const types = r.events.map((e) => e.event);
		assert.equal(types[0], "start");
		assert.ok(types.includes("text_delta"));
		assert.equal(types.at(-1), "done");
		assert.equal(r.events.at(-1)!.data.message.content, "Answer one.");
		const conv = (await api(`/chat/conversations/${id}`)).body.data;
		assert.deepEqual(conv.messages.map((m: { role: string }) => m.role), ["user", "assistant"]);
		assert.equal(conv.conversation.title, "Show total sales this month");
		assert.equal(conv.messages[1].inputTokens, 10);
	});

	it("follow-up questions send the earlier conversation to Claude", async () => {
		const id = await mk();
		await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "First question" }) });
		await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "And last month?" }) });
		const last = llmScript.requests.at(-1)!.messages as { role: string; content: string }[];
		assert.deepEqual(last.map((m) => m.content), ["First question", "Answer one.", "And last month?"]);
	});

	it("privacy: another user or another tenant cannot read, write, rename, delete or stream into a conversation", async () => {
		const id = await mk("t1:alice");
		await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "secret plan" }) });
		for (const who of ["t1:bob", "t2:alice"]) {
			assert.equal((await api(`/chat/conversations/${id}`, { who })).status, 404, who);
			assert.equal((await api(`/chat/conversations/${id}`, { who, method: "PATCH", body: JSON.stringify({ title: "x" }) })).status, 404);
			assert.equal((await api(`/chat/conversations/${id}`, { who, method: "DELETE" })).status, 404);
			assert.equal((await sse(`/chat/conversations/${id}/messages`, { who, body: JSON.stringify({ content: "hi" }) })).status, 404);
			assert.equal((await api("/chat/conversations", { who })).body.data.some((c: { id: string }) => c.id === id), false);
			assert.equal((await api("/chat/conversations?q=secret", { who })).body.data.length, 0, "search must not leak other users' messages");
		}
		assert.equal((await api(`/chat/conversations/${id}`)).status, 200, "owner unaffected");
	});

	it("validates input", async () => {
		const id = await mk();
		assert.equal((await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "" }) })).status, 400);
		assert.equal((await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "x".repeat(5000) }) })).status, 400);
		assert.equal((await sse(`/chat/conversations/${id}/messages`, { body: "{}" })).status, 400);
		assert.equal((await api("/chat/conversations/not-a-uuid")).status, 400);
		assert.equal((await api(`/chat/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ title: "" }) })).status, 400);
	});

	it("regenerate replaces the last assistant answer", async () => {
		const id = await mk();
		await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "Q" }) });
		const before = (await api(`/chat/conversations/${id}`)).body.data.messages;
		const r = await sse(`/chat/conversations/${id}/regenerate`, { body: "{}" });
		assert.equal(r.status, 200);
		const after = (await api(`/chat/conversations/${id}`)).body.data.messages;
		assert.equal(after.length, 2);
		assert.notEqual(after[1].id, before[1].id);
	});

	it("edit & resend rewrites the question and drops everything after it", async () => {
		const id = await mk();
		await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "Original" }) });
		await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "Second" }) });
		const msgs = (await api(`/chat/conversations/${id}`)).body.data.messages;
		const r = await sse(`/chat/conversations/${id}/messages/${msgs[0].id}`, { method: "PUT", body: JSON.stringify({ content: "Edited" }) });
		assert.equal(r.status, 200);
		const after = (await api(`/chat/conversations/${id}`)).body.data.messages;
		assert.deepEqual(after.map((m: { role: string; content: string }) => (m.role === "user" ? m.content : m.role)), ["Edited", "assistant"]);
		// cannot edit someone else's message
		const evil = await sse(`/chat/conversations/${id}/messages/${msgs[0].id}`, { method: "PUT", who: "t1:bob", body: JSON.stringify({ content: "hax" }) });
		assert.equal(evil.status, 404);
		// cannot edit an assistant message
		assert.equal((await sse(`/chat/conversations/${id}/messages/${after[1].id}`, { method: "PUT", body: JSON.stringify({ content: "hax" }) })).status, 404);
	});

	it("reports usage and status", async () => {
		assert.equal((await api("/chat/usage")).status, 200);
		const s = (await api("/chat/status")).body.data;
		assert.equal(s.configured, true);
	});
});

describe("chat HTTP API: failure modes", () => {
	it("503 with a clear message when ANTHROPIC_API_KEY is missing (no fake success)", async () => {
		start(null);
		const id = await mk();
		const r = await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "hi" }) });
		assert.equal(r.status, 503);
		assert.equal(r.json.code, "AI_NOT_CONFIGURED");
		assert.equal((await api("/chat/status")).body.data.configured, false);
		server.close();
	});

	it("an upstream Claude failure is streamed as an error event and persisted for retry", async () => {
		const { llm } = fakeLlm([{ throws: new Error("boom") }]);
		start(llm);
		const id = await mk();
		const r = await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "hi" }) });
		assert.ok(r.events.some((e) => e.event === "error"));
		const msgs = (await api(`/chat/conversations/${id}`)).body.data.messages;
		assert.equal(msgs[1].status, "error");
		server.close();
	});

	it("rate limits message sending per user", async () => {
		start(fakeLlm([{ text: "ok" }]).llm, { messagesPerMin: 2 });
		const id = await mk();
		const codes: number[] = [];
		for (let i = 0; i < 4; i++) codes.push((await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: `q${i}` }) })).status);
		assert.deepEqual(codes, [200, 200, 429, 429]);
		// another user is unaffected
		const other = await mk("t1:carol");
		assert.equal((await sse(`/chat/conversations/${other}/messages`, { who: "t1:carol", body: JSON.stringify({ content: "x" }) })).status, 200);
		server.close();
	});

	it("stop endpoint aborts an in-flight generation and the partial answer is saved as stopped", async () => {
		const { llm } = fakeLlm([{ text: "x" }]);
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow: Deps["llm"] = {
			stream(params, opts) {
				const inner = llm.stream(params, opts);
				return { on: inner.on.bind(inner), finalMessage: async () => { await Promise.race([gate, new Promise((_, rej) => opts?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("a"), { name: "AbortError" }))))]); return inner.finalMessage(); } } as never;
			},
		};
		start(slow);
		const id = await mk();
		const pending = sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "long one" }) });
		await new Promise((r) => setTimeout(r, 100));
		// a second send while busy is refused
		assert.equal((await sse(`/chat/conversations/${id}/messages`, { body: JSON.stringify({ content: "again" }) })).status, 409);
		assert.equal((await api(`/chat/conversations/${id}/stop`, { method: "POST", body: "{}" })).status, 200);
		const r = await pending;
		assert.equal(r.events.at(-1)!.data.message.status, "stopped");
		release();
		server.close();
	});
});

void ({} as Principal);
