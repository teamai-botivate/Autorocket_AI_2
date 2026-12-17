import Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { friendlyError, runAssistantTurn } from "../src/chat/agent.js";
import type { ChatEvent, StoredMessage } from "../src/chat/types.js";
import { fakeLlm, fakeTools, principal } from "./helpers.js";

const user = (content: string): StoredMessage => ({ id: "m1", conversationId: "c", role: "user", content, blocks: [], toolTrace: [], attachments: [], status: "complete", model: null, inputTokens: 0, outputTokens: 0, createdAt: "" });
const LIMITS = { maxIterations: 4, maxToolCalls: 6, toolTimeoutMs: 200, contextTokenBudget: 10000 };
const run = (llm: ReturnType<typeof fakeLlm>["llm"], tools = fakeTools(() => ({ text: "{}" })), history = [user("hi")], extra: { signal?: AbortSignal } = {}) => {
	const events: ChatEvent[] = [];
	return runAssistantTurn(llm, { principal: principal(), history, tools, emit: (e) => events.push(e), ...extra }, LIMITS).then((result) => ({ result, events, tools }));
};

describe("tool-calling loop", () => {
	it("answers directly when no tool is needed and streams text", async () => {
		const { llm } = fakeLlm([{ text: "Hello there", usage: [20, 4] }]);
		const { result, events } = await run(llm);
		assert.equal(result.text, "Hello there");
		assert.equal(result.status, "complete");
		assert.equal(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join(""), "Hello there");
		assert.deepEqual([result.inputTokens, result.outputTokens], [20, 4]);
	});

	it("executes a tool, returns the result to Claude, then answers (tool → interpret → answer)", async () => {
		const { llm, requests } = fakeLlm([
			{ text: "Let me check.", tools: [{ id: "t1", name: "aggregate_records", input: { table: "O2DOrder", metric: "sum", column: "totalAmount" } }], usage: [100, 20] },
			{ text: "Total sales are ₹5,000.", usage: [150, 30] },
		]);
		const tools = fakeTools(() => ({ text: JSON.stringify({ value: "5000" }) }));
		const { result, events } = await run(llm, tools);
		assert.equal(result.text, "Total sales are ₹5,000.");
		assert.equal(tools.calls.length, 1);
		assert.deepEqual([result.inputTokens, result.outputTokens], [250, 50]);
		assert.equal(result.toolTrace.length, 1);
		assert.equal(result.toolTrace[0].ok, true);
		// second request carries assistant tool_use + user tool_result
		const msgs = requests[1].messages as { role: string; content: unknown }[];
		assert.equal(msgs[msgs.length - 2].role, "assistant");
		const tr = (msgs[msgs.length - 1].content as { type: string; tool_use_id: string; content: string }[])[0];
		assert.equal(tr.type, "tool_result");
		assert.equal(tr.tool_use_id, "t1");
		assert.match(tr.content, /5000/);
		// preamble text is reset, not kept in the final answer
		assert.ok(events.some((e) => e.type === "text_reset"));
		assert.ok(events.some((e) => e.type === "tool_start") && events.some((e) => e.type === "tool_end"));
		assert.doesNotMatch(result.text, /Let me check/);
	});

	it("never sends tool arguments or results to the browser events", async () => {
		const { llm } = fakeLlm([{ tools: [{ id: "t1", name: "search_records", input: { table: "O2DOrder", search: "TOP-SECRET-ARG" } }] }, { text: "ok" }]);
		const { events } = await run(llm, fakeTools(() => ({ text: "TOP-SECRET-RESULT" })));
		assert.doesNotMatch(JSON.stringify(events), /TOP-SECRET/);
	});

	it("supports several tool calls in one step and across steps", async () => {
		const { llm } = fakeLlm([
			{ tools: [{ id: "a", name: "list_tables", input: {} }, { id: "b", name: "search_records", input: { table: "x" } }] },
			{ tools: [{ id: "c", name: "aggregate_records", input: { table: "x" } }] },
			{ text: "done" },
		]);
		const { result, tools } = await run(llm);
		assert.equal(tools.calls.length, 3);
		assert.equal(result.toolTrace.length, 3);
		assert.equal(result.text, "done");
	});

	it("feeds tool errors back as is_error results so Claude can recover", async () => {
		const { llm, requests } = fakeLlm([{ tools: [{ id: "a", name: "search_records", input: {} }] }, { text: "sorry, fixed" }]);
		const { result } = await run(llm, fakeTools(() => ({ text: '{"error":"bad column"}', isError: true })));
		assert.equal(result.toolTrace[0].ok, false);
		const last = (requests[1].messages as { content: { is_error?: boolean }[] }[]).at(-1)!.content[0];
		assert.equal(last.is_error, true);
		assert.equal(result.status, "complete");
	});

	it("rejects unknown tools without executing anything", async () => {
		const { llm } = fakeLlm([{ tools: [{ id: "a", name: "run_sql", input: { sql: "DROP TABLE x" } }] }, { text: "ok" }]);
		const { tools, result } = await run(llm);
		assert.equal(tools.calls.length, 0);
		assert.equal(result.toolTrace[0].ok, false);
	});

	it("rejects non-object tool arguments", async () => {
		const { llm } = fakeLlm([{ tools: [{ id: "a", name: "search_records", input: "DROP" }] }, { text: "ok" }]);
		const { tools } = await run(llm);
		assert.equal(tools.calls.length, 0);
	});

	it("applies the per-tool timeout", async () => {
		const { llm } = fakeLlm([{ tools: [{ id: "a", name: "search_records", input: {} }] }, { text: "ok" }]);
		const { result } = await run(llm, fakeTools(() => new Promise((r) => setTimeout(() => r({ text: "late" }), 1000))));
		assert.equal(result.toolTrace[0].ok, false);
		assert.equal(result.status, "complete");
	});

	it("protects against infinite tool loops: iteration cap forces a final answer without tools", async () => {
		const { llm, requests } = fakeLlm([{ tools: [{ id: "x", name: "list_tables", input: {} }] }]); // endlessly asks for tools
		const { result, tools } = await run(llm);
		assert.equal(requests.length, LIMITS.maxIterations + 1);
		assert.deepEqual(requests.at(-1)!.tool_choice, { type: "none" });
		assert.ok(tools.calls.length <= LIMITS.maxIterations);
		assert.equal(result.status, "complete");
		assert.match(result.text, /limit|narrow/i);
	});

	it("caps total tool calls per turn", async () => {
		const many = Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, name: "list_tables", input: {} }));
		const { llm } = fakeLlm([{ tools: many }, { tools: many }, { text: "done" }]);
		const { tools, result } = await run(llm);
		assert.equal(tools.calls.length, LIMITS.maxToolCalls);
		assert.equal(result.toolTrace.filter((t) => !t.ok).length, 4);
	});

	it("sends the cached static system prompt, tenant-safe date context, tools and effort", async () => {
		const { llm, requests } = fakeLlm([{ text: "x" }]);
		await run(llm);
		const r = requests[0] as { system: { text: string; cache_control?: unknown }[]; tools: unknown[]; output_config: { effort: string }; model: string };
		assert.ok(r.system[0].cache_control);
		assert.match(r.system[0].text, /Security policy/);
		assert.match(r.system[0].text, /Never invent data/);
		assert.match(r.system[1].text, /Today \(UTC\)/);
		assert.doesNotMatch(JSON.stringify(r.system), /tenant-A/);
		assert.equal(r.tools.length, 3);
		assert.ok(r.output_config.effort);
		assert.ok(r.model);
	});

	it("extracts chart blocks from the final answer", async () => {
		const { llm } = fakeLlm([{ text: 'Here.\n```chart\n{"type":"bar","labels":["a"],"series":[{"name":"s","data":[1]}]}\n```' }]);
		const { result } = await run(llm);
		assert.equal(result.blocks.length, 1);
		assert.doesNotMatch(result.text, /```/);
	});

	it("handles refusals and max_tokens", async () => {
		const r1 = await run(fakeLlm([{ stop: "refusal", text: "" }]).llm);
		assert.equal(r1.result.status, "error");
		assert.equal(r1.result.error?.code, "AI_REFUSED");
		const r2 = await run(fakeLlm([{ text: "partial answer", stop: "max_tokens" }]).llm);
		assert.match(r2.result.text, /cut short/);
	});

	it("stop generation: abort returns the partial text with status stopped", async () => {
		const ac = new AbortController();
		ac.abort();
		const { result } = await run(fakeLlm([{ text: "never" }]).llm, undefined, undefined, { signal: ac.signal });
		assert.equal(result.status, "stopped");
	});

	it("returns an error result (never throws) when Claude fails, with a friendly message", async () => {
		const err = new Anthropic.RateLimitError(429, { type: "error", error: { type: "rate_limit_error", message: "sk-ant-LEAK" } } as never, "sk-ant-LEAK", new Headers());
		const { result } = await run(fakeLlm([{ throws: err }]).llm);
		assert.equal(result.status, "error");
		assert.equal(result.error?.code, "AI_RATE_LIMITED");
		assert.doesNotMatch(JSON.stringify(result), /sk-ant/);
	});

	it("trims long history but keeps the latest question", async () => {
		const big = "word ".repeat(4000);
		const history = [user("old question"), { ...user(big), role: "assistant" as const }, user("new question")];
		const events: ChatEvent[] = [];
		const { llm, requests } = fakeLlm([{ text: "ok" }]);
		await runAssistantTurn(llm, { principal: principal(), history, tools: fakeTools(() => ({ text: "{}" })), emit: (e) => events.push(e) }, { ...LIMITS, contextTokenBudget: 500 });
		const msgs = requests[0].messages as { content: string }[];
		assert.equal(msgs.at(-1)!.content, "new question");
		assert.match(JSON.stringify(requests[0].system), /old question/);
	});
});

describe("friendlyError", () => {
	it("maps Anthropic errors to safe messages", () => {
		const h = new Headers();
		assert.equal(friendlyError(new Anthropic.AuthenticationError(401, {} as never, "bad key sk-ant-x", h)).code, "AI_NOT_CONFIGURED");
		assert.equal(friendlyError(new Anthropic.InternalServerError(500, {} as never, "x", h)).code, "AI_OVERLOADED");
		assert.equal(friendlyError(new Anthropic.BadRequestError(400, {} as never, "x", h)).code, "AI_REQUEST_FAILED");
		assert.equal(friendlyError(new Error("db password=abc")).code, "INTERNAL");
		assert.doesNotMatch(friendlyError(new Error("db password=abc")).message, /password/);
	});
});
