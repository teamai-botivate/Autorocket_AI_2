import { attachmentTokens } from "./attachments.js";
import type { AttachmentMeta, StoredMessage } from "./types.js";

export interface ChatTurn {
	id: string;
	attachments: AttachmentMeta[];
	role: "user" | "assistant";
	content: string;
}

/** ~3.5 chars per token is a safe over-estimate for English/Hinglish business text. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 3.5);

/**
 * Keeps the newest messages that fit the token budget (always starting on a user turn and always
 * ending with the latest user message). Older user questions that no longer fit are summarised as a
 * short deterministic digest for the system prompt, so follow-ups keep working without sending the
 * whole history forever.
 */
export function buildContext(history: StoredMessage[], budgetTokens: number): { turns: ChatTurn[]; digest?: string } {
	const usable = history.filter((m) => m.content.trim() && (m.role === "user" || m.status !== "error"));
	let used = 0;
	let start = usable.length;
	for (let i = usable.length - 1; i >= 0; i--) {
		const cost = estimateTokens(usable[i].content) + attachmentTokens(usable[i].attachments ?? []) + 8;
		if (used + cost > budgetTokens && start < usable.length) break;
		used += cost;
		start = i;
	}
	while (start < usable.length && usable[start].role !== "user") start++;
	const kept = usable.slice(start);
	const dropped = usable.slice(0, start).filter((m) => m.role === "user");
	const digest = dropped.length
		? `Earlier in this conversation (older messages not shown) the user asked:\n${dropped.slice(-15).map((m) => `- ${m.content.replace(/\s+/g, " ").slice(0, 140)}`).join("\n")}`
		: undefined;
	return { turns: kept.map((m) => ({ id: m.id, role: m.role, content: m.content, attachments: m.attachments ?? [] })), digest };
}

/** Ids of the newest user messages that carry files. Only these are re-sent to the model in full (cost control). */
export function recentAttachmentMessageIds(history: StoredMessage[], max = 2): string[] {
	return history.filter((m) => m.role === "user" && (m.attachments?.length ?? 0) > 0).slice(-max).map((m) => m.id);
}
