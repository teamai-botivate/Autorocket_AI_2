import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "AI", "prompts");
const FILES = ["system-prompt.md", "database-instructions.md", "business-instructions.md", "response-format.md", "security-policy.md"];

let cached: string | undefined;

/** Static part of the system prompt (identical for every request → prompt-cacheable). */
export function staticSystemPrompt(): string {
	cached ??= FILES.map((f) => readFileSync(join(DIR, f), "utf8").trim()).join("\n\n---\n\n");
	return cached;
}

/** Small per-request part: date, role, and the digest of trimmed history. Kept out of the cached prefix. */
export function dynamicContext(opts: { now: Date; role: string; userName?: string; digest?: string; domains: string[]; agentLabel?: string }): string {
	const d = opts.now;
	const iso = d.toISOString().slice(0, 10);
	const lines = [
		"# Current context",
		`- Today (UTC): ${iso} (${d.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" })})`,
		`- Signed-in user role: ${opts.role}${opts.userName ? `, name: ${opts.userName}` : ""}`,
		`- Data areas available to this user: ${opts.domains.join(", ") || "none"}`,
	];
	if (opts.agentLabel) lines.push(`- Active agent: ${opts.agentLabel}`);
	if (opts.digest) lines.push("", opts.digest);
	return lines.join("\n");
}
