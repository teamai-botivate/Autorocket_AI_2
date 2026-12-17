export interface Scope {
	tenantId: string;
	userId: string;
}

export interface ChartBlock {
	type: "chart";
	chart: "bar" | "line" | "pie";
	title?: string;
	labels: string[];
	series: { name: string; data: number[] }[];
}
export interface KpiBlock {
	type: "kpi";
	items: { label: string; value: string; delta?: string; trend?: "up" | "down" | "flat" }[];
}
export type Block = ChartBlock | KpiBlock;

export interface ToolTraceItem {
	id: string;
	name: string;
	label: string;
	ok: boolean;
	ms: number;
	/** SQL that ran for this call (ADMIN/SUPERADMIN only; values inlined, never result rows). */
	sql?: string[];
}

export interface AttachmentMeta {
	id: string;
	name: string;
	mime: string;
	size: number;
}

export type MessageStatus = "complete" | "stopped" | "error";

export interface StoredMessage {
	id: string;
	conversationId: string;
	role: "user" | "assistant";
	content: string;
	blocks: Block[];
	toolTrace: ToolTraceItem[];
	attachments: AttachmentMeta[];
	status: MessageStatus;
	model: string | null;
	inputTokens: number;
	outputTokens: number;
	createdAt: string;
}

export interface Conversation {
	id: string;
	title: string;
	/** Chat agent key ("general", "cfo", "hr", …). */
	agent: string;
	createdAt: string;
	updatedAt: string;
}

/** Events streamed to the browser (SSE). Tool arguments / results are NEVER included. */
export type ChatEvent =
	| { type: "start"; userMessageId?: string }
	| { type: "text_delta"; text: string }
	| { type: "text_reset" }
	| { type: "tool_start"; id: string; name: string; label: string }
	| { type: "tool_end"; id: string; ok: boolean; ms: number }
	| { type: "done"; message: StoredMessage }
	| { type: "error"; code: string; message: string };
