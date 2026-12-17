import { z } from "zod";
import type { Block } from "./types.js";

const num = z.number().finite();
const chartSchema = z.object({
	type: z.enum(["bar", "line", "pie"]),
	title: z.string().max(120).optional(),
	labels: z.array(z.string().max(60)).min(1).max(24),
	series: z.array(z.object({ name: z.string().max(60), data: z.array(num) })).min(1).max(6),
});
const kpiSchema = z.array(
	z.object({
		label: z.string().max(60),
		value: z.string().max(40),
		delta: z.string().max(60).optional(),
		trend: z.enum(["up", "down", "flat"]).optional(),
	}),
).min(1).max(6);

const FENCE = /```(chart|kpi)[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;

/**
 * Pulls ```chart / ```kpi fences out of the model's markdown, validates them, and returns the cleaned
 * text plus structured blocks. Invalid blocks are dropped (never rendered, never trusted).
 */
export function extractBlocks(markdown: string): { text: string; blocks: Block[] } {
	const blocks: Block[] = [];
	const text = markdown
		.replace(FENCE, (_m, kind: string, body: string) => {
			try {
				const json = JSON.parse(body);
				if (kind === "chart") {
					const c = chartSchema.parse(json);
					const ok = c.series.every((s) => s.data.length === c.labels.length) && (c.type !== "pie" || c.series.length === 1);
					if (ok) blocks.push({ type: "chart", chart: c.type, title: c.title, labels: c.labels, series: c.series });
				} else {
					blocks.push({ type: "kpi", items: kpiSchema.parse(json) });
				}
			} catch {
				/* invalid block: drop */
			}
			return "";
		})
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return { text, blocks };
}
