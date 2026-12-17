import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractBlocks } from "../src/chat/blocks.js";
import { buildContext, estimateTokens } from "../src/chat/context.js";
import type { StoredMessage } from "../src/chat/types.js";
import "./helpers.js";

const msg = (role: "user" | "assistant", content: string, status: StoredMessage["status"] = "complete"): StoredMessage => ({
	id: Math.random().toString(), conversationId: "c", role, content, blocks: [], toolTrace: [], attachments: [], status, model: null, inputTokens: 0, outputTokens: 0, createdAt: "",
});

describe("context window management", () => {
	it("keeps everything when it fits", () => {
		const r = buildContext([msg("user", "a"), msg("assistant", "b"), msg("user", "c")], 1000);
		assert.equal(r.turns.length, 3);
		assert.equal(r.digest, undefined);
	});
	it("drops oldest turns over budget, starts on a user turn, digests dropped questions", () => {
		const big = "x".repeat(3500); // ~1000 tokens
		const h = [msg("user", "first question about Acme"), msg("assistant", big), msg("user", "second question"), msg("assistant", big), msg("user", "latest question")];
		const r = buildContext(h, 1500);
		assert.equal(r.turns[0].role, "user");
		assert.equal(r.turns[r.turns.length - 1].content, "latest question");
		assert.ok(r.turns.length < h.length);
		assert.match(r.digest ?? "", /first question about Acme/);
	});
	it("always keeps the latest user message even if it alone exceeds the budget", () => {
		const r = buildContext([msg("user", "y".repeat(100000))], 10);
		assert.equal(r.turns.length, 1);
	});
	it("skips errored assistant messages and empty ones", () => {
		const r = buildContext([msg("user", "q"), msg("assistant", "boom", "error"), msg("assistant", "  "), msg("user", "q2")], 1000);
		assert.deepEqual(r.turns.map((t) => t.content), ["q", "q2"]);
	});
	it("estimates tokens conservatively", () => assert.equal(estimateTokens("a".repeat(35)), 10));
});

describe("structured blocks", () => {
	it("extracts a valid chart and kpi block and strips the fences", () => {
		const md = 'Sales rose.\n\n```chart\n{"type":"bar","title":"T","labels":["a","b"],"series":[{"name":"s","data":[1,2]}]}\n```\n\n```kpi\n[{"label":"L","value":"₹1","trend":"up"}]\n```\nDone.';
		const r = extractBlocks(md);
		assert.equal(r.blocks.length, 2);
		assert.equal(r.blocks[0].type, "chart");
		assert.doesNotMatch(r.text, /```/);
		assert.match(r.text, /Sales rose\.[\s\S]*Done\./);
	});
	it("drops invalid JSON, mismatched series length, bad pie, non-finite numbers", () => {
		for (const body of ["{not json", '{"type":"bar","labels":["a","b"],"series":[{"name":"s","data":[1]}]}', '{"type":"pie","labels":["a"],"series":[{"name":"x","data":[1]},{"name":"y","data":[2]}]}', '{"type":"bar","labels":["a"],"series":[{"name":"s","data":["1"]}]}', '{"type":"scatter","labels":["a"],"series":[{"name":"s","data":[1]}]}']) {
			const r = extractBlocks(`x\n\`\`\`chart\n${body}\n\`\`\`\ny`);
			assert.equal(r.blocks.length, 0, body);
			assert.doesNotMatch(r.text, /```/);
		}
	});
	it("leaves ordinary code fences alone", () => {
		const r = extractBlocks("```sql\nselect 1\n```");
		assert.match(r.text, /```sql/);
	});
});
