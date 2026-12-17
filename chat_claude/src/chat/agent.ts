import Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import type { Principal } from "../auth.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { agentPrompt, getAgent } from "./agents.js";
import { type FileUpload, filesToContent } from "./attachments.js";
import { extractBlocks } from "./blocks.js";
import { buildContext } from "./context.js";
import { dynamicContext, staticSystemPrompt } from "./prompts.js";
import type { ToolRunner } from "./tools.js";
import type { Block, ChatEvent, MessageStatus, StoredMessage, ToolTraceItem } from "./types.js";

/** The slice of the Anthropic streaming API the loop needs (lets tests inject a fake). */
export interface LlmBlock {
	type: string;
	id?: string;
	name?: string;
	input?: unknown;
	text?: string;
	[k: string]: unknown;
}
export interface LlmMessage {
	content: LlmBlock[];
	stop_reason: string | null;
	usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null };
}
export interface LlmStream {
	on(event: "text", cb: (delta: string) => void): unknown;
	finalMessage(): Promise<LlmMessage>;
}
export interface LlmClient {
	stream(params: Record<string, unknown>, opts?: { signal?: AbortSignal }): LlmStream;
}

export function createAnthropicClient(apiKey = config.anthropicApiKey): LlmClient {
	const client = new Anthropic({ apiKey, maxRetries: config.anthropicMaxRetries, timeout: 5 * 60_000 });
	return {
		stream: (params, opts) =>
			client.messages.stream(params as unknown as Anthropic.MessageStreamParams, opts) as unknown as LlmStream,
	};
}

export interface TurnLimits {
	maxIterations: number;
	maxToolCalls: number;
	toolTimeoutMs: number;
	contextTokenBudget: number;
}

export interface TurnInput {
	principal: Principal;
	history: StoredMessage[]; // includes the latest user message as last entry
	tools: ToolRunner;
	emit: (e: ChatEvent) => void;
	signal?: AbortSignal;
	now?: Date;
	/** Chat agent key of the conversation ("general" by default). */
	agent?: string;
	/** File bytes of the newest attachment-carrying user messages, keyed by message id. */
	files?: Map<string, FileUpload[]>;
}

export interface TurnResult {
	text: string;
	blocks: Block[];
	toolTrace: ToolTraceItem[];
	status: MessageStatus;
	inputTokens: number;
	outputTokens: number;
	error?: { code: string; message: string };
}

const DEFAULT_LIMITS: TurnLimits = {
	maxIterations: config.maxToolIterations,
	maxToolCalls: config.maxToolCallsPerTurn,
	toolTimeoutMs: config.toolTimeoutMs,
	contextTokenBudget: config.contextTokenBudget,
};

const toolLabel = (name: string, input: unknown): string => {
	const i = input as { table?: unknown; measures?: unknown };
	const table = typeof i?.table === "string" ? i.table : Array.isArray(i?.measures) && typeof i.measures[0] === "string" ? i.measures[0] : "";
	const verbs: Record<string, string> = {
		list_tables: "Checking available data",
		describe_table: "Reading table structure",
		get_relationships: "Checking how records link",
		search_records: "Searching records",
		count_records: "Counting records",
		aggregate_records: "Calculating totals",
		group_records: "Grouping and comparing",
		compare_periods: "Comparing periods",
		get_record_details: "Opening a record",
		query_metrics: "Calculating business metric",
		run_sql: "Running a custom query",
	};
	return `${verbs[name] ?? "Looking up data"}${table ? ` · ${table}` : ""}`;
};

export function friendlyError(e: unknown): { code: string; message: string } {
	if (e instanceof Anthropic.APIUserAbortError) return { code: "ABORTED", message: "Generation stopped." };
	if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
		return { code: "AI_NOT_CONFIGURED", message: "The AI service is not configured correctly. Please contact your administrator." };
	}
	if (e instanceof Anthropic.RateLimitError) return { code: "AI_RATE_LIMITED", message: "The AI service is busy right now. Please try again in a moment." };
	if (e instanceof Anthropic.APIConnectionError) return { code: "AI_UNREACHABLE", message: "Could not reach the AI service. Please try again." };
	if (e instanceof Anthropic.APIError) {
		if (e.status === 529 || (e.status ?? 0) >= 500) return { code: "AI_OVERLOADED", message: "The AI service is temporarily unavailable. Please try again." };
		return { code: "AI_REQUEST_FAILED", message: "The AI service could not process this request." };
	}
	return { code: "INTERNAL", message: "Something went wrong. Please try again." };
}

const isAbort = (e: unknown, signal?: AbortSignal) => signal?.aborted || e instanceof Anthropic.APIUserAbortError || (e as Error)?.name === "AbortError";

/**
 * One assistant turn: stream from Claude, execute requested MCP tools, feed results back, repeat until
 * Claude answers (bounded by maxIterations / maxToolCalls / per-tool timeout). Never throws:
 * failures come back as { status: "error" } so the caller can persist and report them.
 */
export async function runAssistantTurn(llm: LlmClient, input: TurnInput, limits: TurnLimits = DEFAULT_LIMITS): Promise<TurnResult> {
	const { principal, tools, emit, signal } = input;
	const { turns, digest } = buildContext(input.history, limits.contextTokenBudget);
	const agentKey = input.agent ?? "general";
	const persona = agentPrompt(agentKey);
	const system = [
		{ type: "text", text: staticSystemPrompt(), cache_control: { type: "ephemeral" } },
		...(persona ? [{ type: "text", text: persona, cache_control: { type: "ephemeral" } }] : []),
		{ type: "text", text: dynamicContext({ now: input.now ?? new Date(), role: principal.role, userName: principal.name, digest, domains: [...principal.allowedDomains], agentLabel: agentKey === "general" ? undefined : getAgent(agentKey)?.label }) },
	];
	const toolDefs = tools.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
	const messages: { role: "user" | "assistant"; content: unknown }[] = turns.map((t) => {
		if (t.role !== "user" || t.attachments.length === 0) return { role: t.role, content: t.content };
		const files = input.files?.get(t.id);
		// Older attachments are not re-sent (cost): the model is only told they existed.
		const lead = files?.length ? filesToContent(files) : [{ type: "text", text: `[Earlier attachment(s) no longer shown: ${t.attachments.map((a) => a.name).join(", ")}]` }];
		return { role: t.role, content: [...lead, { type: "text", text: t.content }] };
	});

	const trace: ToolTraceItem[] = [];
	let inTok = 0;
	let outTok = 0;
	let toolCalls = 0;
	let text = "";

	const request = (forceAnswer: boolean) => ({
		model: config.model,
		max_tokens: config.maxOutputTokens,
		system,
		tools: toolDefs,
		...(forceAnswer ? { tool_choice: { type: "none" } } : {}),
		messages,
		output_config: { effort: config.effort },
	});

	try {
		for (let iter = 0; iter <= limits.maxIterations; iter++) {
			const forceAnswer = iter === limits.maxIterations;
			const stream = llm.stream(request(forceAnswer), { signal });
			let iterText = "";
			stream.on("text", (d) => {
				iterText += d;
				emit({ type: "text_delta", text: d });
			});
			const final = await stream.finalMessage();
			inTok += (final.usage.input_tokens ?? 0) + (final.usage.cache_read_input_tokens ?? 0);
			outTok += final.usage.output_tokens ?? 0;
			text = iterText;

			if (final.stop_reason === "refusal") {
				return fail(text, trace, inTok, outTok, { code: "AI_REFUSED", message: "The AI could not help with that request." });
			}
			const uses = final.content.filter((b) => b.type === "tool_use");
			if (final.stop_reason !== "tool_use" || uses.length === 0 || forceAnswer) {
				if (final.stop_reason === "max_tokens") text += "\n\n_(The answer was cut short because it reached the length limit. Ask me to continue.)_";
				if (forceAnswer && uses.length > 0 && !text.trim()) text = "I reached the limit of lookups for one question. Please narrow the question (a smaller date range or a specific customer) and I will continue.";
				break;
			}

			// The model is going to use tools: its preamble text is not part of the final answer.
			emit({ type: "text_reset" });
			messages.push({ role: "assistant", content: final.content });
			const results = await Promise.all(uses.map((u) => executeTool(u, tools, trace, emit, limits, ++toolCalls)));
			messages.push({ role: "user", content: results });
			text = "";
		}
	} catch (e) {
		if (isAbort(e, signal)) {
			const { text: clean, blocks } = extractBlocks(text);
			return { text: clean, blocks, toolTrace: trace, status: "stopped", inputTokens: inTok, outputTokens: outTok };
		}
		const err = friendlyError(e);
		logger.error("assistant turn failed", { code: err.code, status: (e as { status?: number }).status, name: (e as Error).name });
		return fail(text, trace, inTok, outTok, err);
	}

	const { text: clean, blocks } = extractBlocks(text);
	return { text: clean, blocks, toolTrace: trace, status: "complete", inputTokens: inTok, outputTokens: outTok };
}

function fail(text: string, trace: ToolTraceItem[], inputTokens: number, outputTokens: number, error: { code: string; message: string }): TurnResult {
	return { text, blocks: [], toolTrace: trace, status: "error", inputTokens, outputTokens, error };
}

async function executeTool(
	use: LlmBlock,
	tools: ToolRunner,
	trace: ToolTraceItem[],
	emit: (e: ChatEvent) => void,
	limits: TurnLimits,
	callNo: number,
) {
	const id = use.id ?? randomUUID();
	const name = String(use.name);
	const known = tools.tools.some((t) => t.name === name);
	const item: ToolTraceItem = { id, name, label: toolLabel(name, use.input), ok: false, ms: 0 };
	emit({ type: "tool_start", id, name, label: item.label });
	const t0 = Date.now();
	let content: string;
	let isError = true;
	if (!known) {
		content = JSON.stringify({ error: `Unknown tool "${name}".` });
	} else if (callNo > limits.maxToolCalls) {
		content = JSON.stringify({ error: "Tool call limit reached for this question. Answer with the information you already have." });
	} else if (typeof use.input !== "object" || use.input === null || Array.isArray(use.input)) {
		content = JSON.stringify({ error: "Tool arguments must be a JSON object." });
	} else {
		let timer: NodeJS.Timeout | undefined;
		try {
			const r = await Promise.race([
				tools.call(name, use.input as Record<string, unknown>),
				new Promise<never>((_, rej) => {
					timer = setTimeout(() => rej(new Error("tool timeout")), limits.toolTimeoutMs);
				}),
			]);
			content = r.text;
			isError = r.isError;
			if (r.sql?.length) item.sql = r.sql;
		} catch {
			content = JSON.stringify({ error: "The lookup timed out or failed. Try a narrower request." });
		} finally {
			clearTimeout(timer);
		}
	}
	item.ok = !isError;
	item.ms = Date.now() - t0;
	trace.push(item);
	emit({ type: "tool_end", id, ok: item.ok, ms: item.ms });
	return { type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) };
}
