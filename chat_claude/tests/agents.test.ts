import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Request } from "express";
import { agentPrompt, availableAgents, canUseAgent, domainsForChatAgent, principalForAgent } from "../src/chat/agents.js";
import { runAssistantTurn } from "../src/chat/agent.js";
import { MemoryChatStore } from "../src/chat/store.js";
import { createApp } from "../src/http/app.js";
import type { Deps } from "../src/http/routes.js";
import { ALL_DOMAINS } from "../src/mcp/registry.js";
import { fakeLlm, fakeTools, principal } from "./helpers.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64");

describe("chat agents", () => {
	it("general is always available; others follow the token's agents claim", () => {
		assert.deepEqual(availableAgents({ agents: ["hr"] }).map((a) => a.key), ["general", "hr"]);
		assert.equal(availableAgents({ agents: undefined }).length, 9);
		assert.equal(canUseAgent({ agents: ["hr"] }, "cfo"), false);
		assert.equal(canUseAgent({ agents: [] }, "general"), true);
	});

	it("narrows data domains to agent ∩ token (an agent never widens access)", () => {
		assert.deepEqual([...domainsForChatAgent({ allowedDomains: new Set(ALL_DOMAINS) }, "hr")], ["hr"]);
		assert.deepEqual([...domainsForChatAgent({ allowedDomains: new Set(["sales", "hr"] as const) }, "cfo")], ["sales"]);
		assert.equal(domainsForChatAgent({ allowedDomains: new Set(["sales"] as const) }, "hr").size, 0);
		assert.equal(domainsForChatAgent({ allowedDomains: new Set(["sales"] as const) }, "general").size, 1);
		const p = principal({ tenantId: "T", userId: "U" });
		const q = principalForAgent(p, "accountant");
		assert.equal(q.tenantId, "T");
		assert.deepEqual([...q.allowedDomains], ["finance"]);
	});

	it("every non-general agent has a persona prompt file", () => {
		for (const a of availableAgents({ agents: undefined })) assert.equal(agentPrompt(a.key).length > 0, a.key !== "general", a.key);
	});

	it("the persona goes into the system prompt and the agent label into the context", async () => {
		const { llm, requests } = fakeLlm([{ text: "ok" }]);
		const history = [{ id: "m1", conversationId: "c", role: "user" as const, content: "hi", blocks: [], toolTrace: [], attachments: [], status: "complete" as const, model: null, inputTokens: 0, outputTokens: 0, createdAt: "" }];
		await runAssistantTurn(llm, { principal: principalForAgent(principal(), "hr"), history, tools: fakeTools(() => ({ text: "{}" })), emit: () => undefined, agent: "hr" });
		const system = requests[0].system as { text: string }[];
		assert.ok(system.some((b) => b.text.includes("AI HR Head")));
		assert.ok(system[system.length - 1].text.includes("Active agent: AI HR Head"));
		assert.ok(system[system.length - 1].text.includes("Data areas available to this user: hr"));
	});
});

describe("agents + attachments over HTTP", () => {
	let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
	let base = "";
	let store: MemoryChatStore;
	let llm: ReturnType<typeof fakeLlm>;
	let toolPrincipals: { allowed: string[] }[] = [];
	// header "x-test: tenant:user:agent1+agent2" ; no third part = unrestricted token
	const auth: Deps["auth"] = (req: Request, _res, next) => {
		const [tenantId, userId, ag] = String(req.headers["x-test"]).split(":");
		req.principal = principal({ tenantId, userId, agents: ag === undefined ? undefined : ag.split("+").filter(Boolean) });
		next();
	};
	const api = async (path: string, body?: unknown, who = "t1:alice", method = "POST") => {
		const r = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-test": who }, body: body === undefined ? undefined : JSON.stringify(body) });
		const text = await r.text();
		return { status: r.status, text, json: r.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
	};

	before(() => {
		store = new MemoryChatStore();
		llm = fakeLlm([{ text: "done" }]);
		server = createApp({ store, llm: llm.llm, auth, makeTools: async (p) => { toolPrincipals.push({ allowed: [...p.allowedDomains] }); return fakeTools(() => ({ text: "{}" })); } }).listen(0);
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	after(() => server.close());

	it("lists only the agents the token allows", async () => {
		const r = await api("/chat/agents", undefined, "t1:alice:hr+sales", "GET");
		assert.deepEqual(r.json.data.map((a: { key: string }) => a.key), ["general", "hr", "sales"]);
	});

	it("refuses an agent the user may not use, and an unknown one", async () => {
		assert.equal((await api("/chat/conversations", { agent: "cfo" }, "t1:alice:hr")).status, 403);
		assert.equal((await api("/chat/conversations", { agent: "nope" })).status, 400);
		const ok = await api("/chat/conversations", { agent: "hr" }, "t1:alice:hr");
		assert.equal(ok.status, 201);
		assert.equal(ok.json.data.agent, "hr");
	});

	it("runs the turn with the agent's narrowed domains", async () => {
		const c = (await api("/chat/conversations", { agent: "accountant" })).json.data.id;
		toolPrincipals = [];
		await api(`/chat/conversations/${c}/messages`, { content: "outstanding?" });
		assert.deepEqual(toolPrincipals[0].allowed, ["finance"]);
	});

	it("stores an attachment, sends it to the model, and shows only metadata to the client", async () => {
		const c = (await api("/chat/conversations", {})).json.data.id;
		const r = await api(`/chat/conversations/${c}/messages`, { content: "what is in this?", attachments: [{ name: "chart.png", mime: "image/png", data: b64(PNG) }, { name: "a.csv", mime: "text/csv", data: b64("name,amt\nA,10\n") }] });
		assert.equal(r.status, 200);
		const user = (await store.listMessages({ tenantId: "t1", userId: "alice" }, c)).find((m) => m.role === "user");
		assert.deepEqual(user?.attachments.map((a) => a.name), ["chart.png", "a.csv"]);
		const sent = JSON.stringify(llm.requests[llm.requests.length - 1].messages);
		assert.ok(sent.includes('"type":"image"') && sent.includes("name,amt"));
		assert.ok(!r.text.includes(b64(PNG)), "file bytes are never echoed to the browser");
	});

	it("rejects bad attachments (type, spoofed bytes, too many, no content)", async () => {
		const c = (await api("/chat/conversations", {})).json.data.id;
		const send = (b: unknown) => api(`/chat/conversations/${c}/messages`, b);
		assert.equal((await send({ content: "x", attachments: [{ name: "a.exe", mime: "application/x-msdownload", data: b64("MZ") }] })).status, 400);
		assert.equal((await send({ content: "x", attachments: [{ name: "a.pdf", mime: "application/pdf", data: b64("not a pdf") }] })).status, 400);
		assert.equal((await send({ content: "x", attachments: Array.from({ length: 4 }, () => ({ name: "a.txt", mime: "text/plain", data: b64("hi") })) })).status, 400);
		assert.equal((await send({ content: "" })).status, 400);
	});

	it("another user cannot read a conversation's files", async () => {
		const c = (await api("/chat/conversations", {})).json.data.id;
		await api(`/chat/conversations/${c}/messages`, { content: "see", attachments: [{ name: "s.txt", mime: "text/plain", data: b64("secret") }] });
		const mid = (await store.listMessages({ tenantId: "t1", userId: "alice" }, c))[0].id;
		assert.equal((await store.loadFiles({ tenantId: "t1", userId: "mallory" }, c, [mid])).size, 0);
		assert.equal((await store.loadFiles({ tenantId: "t2", userId: "alice" }, c, [mid])).size, 0);
	});
});
