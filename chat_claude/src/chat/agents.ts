import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Principal } from "../auth.js";
import { AGENT_DOMAINS, type Domain } from "../mcp/registry.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "AI", "prompts", "agents");

export const GENERAL_AGENT = "general";

export interface AgentDef {
	key: string;
	label: string;
	title: string;
	description: string;
	suggestions: string[];
}

/** Chat agents mirror the AI Boardroom agents (same keys, so the same `agents` token claim and permissions apply). */
export const AGENTS: AgentDef[] = [
	{ key: GENERAL_AGENT, label: "AI Assistant", title: "All-round business assistant", description: "Answers any question across every data area you can access.", suggestions: ["Show me total sales this month", "Which customers have the most orders?", "Give me a summary of business performance"] },
	{ key: "cfo", label: "AI CFO", title: "Finance, cash and profitability", description: "Cash flow, receivables, payables, margins and spend.", suggestions: ["How much money is outstanding from customers?", "Compare this month's sales with last month", "Which payables are overdue?"] },
	{ key: "accountant", label: "AI Accountant", title: "Books, bills and outstanding", description: "Ledgers, vouchers, outstanding bills and reconciliation.", suggestions: ["Show outstanding receivable bills by due date", "List the biggest unpaid payable bills", "Summarise this month's vouchers"] },
	{ key: "coo", label: "AI COO", title: "Operations and delivery", description: "Orders, dispatch, maintenance, complaints and tasks.", suggestions: ["Which orders are pending dispatch?", "Show open maintenance work orders", "How many complaints are still open?"] },
	{ key: "hr", label: "AI HR Head", title: "People, attendance and leave", description: "Headcount, attendance, leave and joiners.", suggestions: ["How many employees are active?", "Show attendance summary for this month", "Who is on leave this week?"] },
	{ key: "sales", label: "AI Sales Head", title: "Sales pipeline and customers", description: "Orders, customers, targets and trends.", suggestions: ["Show total sales this month", "Top 10 customers by order value", "Compare sales across the last 3 months"] },
	{ key: "purchase", label: "AI Purchase Head", title: "Purchasing, vendors and stock", description: "Purchase orders, vendors and inventory levels.", suggestions: ["Show pending purchase orders", "Find products with low inventory", "Top vendors by spend this quarter"] },
	{ key: "strategy", label: "AI Strategy Head", title: "Growth and strategy", description: "Cross-functional trends and where to focus (all areas except HR).", suggestions: ["What are the biggest changes in the business this quarter?", "Where are margins under pressure?", "Which customers are growing fastest?"] },
	{ key: "super", label: "AI Super Agent", title: "Everything, every area", description: "Full access across all your company's data areas.", suggestions: ["Give me a one-page business health summary", "What needs my attention today?"] },
];

const byKey = new Map(AGENTS.map((a) => [a.key, a]));
export const getAgent = (key: string): AgentDef | undefined => byKey.get(key);

/** Agents this user may open: "general" always, the rest only if the token's `agents` claim allows (undefined claim = all). */
export function availableAgents(p: Pick<Principal, "agents">): AgentDef[] {
	return AGENTS.filter((a) => a.key === GENERAL_AGENT || p.agents === undefined || p.agents.includes(a.key));
}

export const canUseAgent = (p: Pick<Principal, "agents">, key: string): boolean => availableAgents(p).some((a) => a.key === key);

/** Data areas for a turn: the agent's own domains ∩ what the token allows. "general" = everything the user may read. */
export function domainsForChatAgent(p: Pick<Principal, "allowedDomains">, key: string): Set<Domain> {
	if (key === GENERAL_AGENT || !byKey.has(key)) return new Set(p.allowedDomains);
	const own = new Set<Domain>(AGENT_DOMAINS[key] ?? []);
	return new Set([...p.allowedDomains].filter((d) => own.has(d)));
}

/** The principal the tools/model see for this turn: same user and tenant, domains narrowed to the agent. */
export const principalForAgent = (p: Principal, key: string): Principal => ({ ...p, allowedDomains: domainsForChatAgent(p, key) });

const cache = new Map<string, string>();
/** Persona prompt of an agent (empty for "general"). */
export function agentPrompt(key: string): string {
	if (key === GENERAL_AGENT || !byKey.has(key)) return "";
	let t = cache.get(key);
	if (t === undefined) {
		t = readFileSync(join(DIR, `${key}.md`), "utf8").trim();
		cache.set(key, t);
	}
	return t;
}
