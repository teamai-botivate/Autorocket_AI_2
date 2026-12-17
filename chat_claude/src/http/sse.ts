import type { Response } from "express";
import type { ChatEvent } from "../chat/types.js";

export function openSse(res: Response): { send: (e: ChatEvent) => void; close: () => void } {
	res.status(200);
	res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
	res.setHeader("Cache-Control", "no-cache, no-transform");
	res.setHeader("Connection", "keep-alive");
	res.setHeader("X-Accel-Buffering", "no"); // nginx: do not buffer the stream
	res.flushHeaders();
	const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
	return {
		send: (e) => {
			if (!res.writableEnded) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
		},
		close: () => {
			clearInterval(heartbeat);
			if (!res.writableEnded) res.end();
		},
	};
}
