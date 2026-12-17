import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { logger } from "../logger.js";

/**
 * Optional built-in web UI (single service): serves ./public and GET /api/session.
 * /api/session signs in ONCE, server side, with ONE configured AutoRocket account (DEMO_MOBILE / DEMO_PASSWORD env)
 * and returns that account's short-lived chat token (GET /auth/boardroom-token). The password never reaches the browser.
 * If DEMO_ACCESS_KEY is set, callers must send it in the x-access-key header.
 * Does nothing unless DEMO_MOBILE and DEMO_PASSWORD are set.
 */
export function mountUi(app: Express): void {
	const AR = (process.env.AUTOROCKET_API_URL || "https://autobackend.autorocket.in/api").replace(/\/$/, "");
	const mobile = (process.env.DEMO_MOBILE || "").replace(/\s+/g, "");
	const password = process.env.DEMO_PASSWORD || "";
	const accessKey = process.env.DEMO_ACCESS_KEY || "";

	type Sess = { token: string; exp: number; company: string };
	let cached: Sess | null = null;
	let inflight: Promise<Sess> | null = null;

	const expOf = (jwt: string): number => {
		try {
			const exp = (JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as { exp?: number }).exp;
			if (typeof exp === "number") return exp * 1000;
		} catch {
			/* fall through */
		}
		return Date.now() + 20 * 60_000; // unknown lifetime: treat as 20 min
	};
	const sameKey = (given: string): boolean => {
		const h = (x: string) => createHash("sha256").update(x).digest();
		return timingSafeEqual(h(given), h(accessKey));
	};

	async function signIn(): Promise<Sess> {
		const lr = await fetch(`${AR}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ loginMethod: "mobile", mobile, password }) });
		if (!lr.ok) throw new Error(`AutoRocket login failed (${lr.status})`);
		const cookies: string[] = lr.headers.getSetCookie();
		let access = "";
		for (const c of cookies) {
			const m = /^accessToken=([^;]+)/.exec(c);
			if (m?.[1]) access = m[1];
		}
		if (!access) throw new Error("AutoRocket login returned no session");
		const tr = await fetch(`${AR}/auth/boardroom-token`, { headers: { Authorization: `Bearer ${access}` } }); // read-only GET
		const tj = (await tr.json().catch(() => ({}))) as { data?: { token?: string } };
		const token = tj.data?.token;
		if (!tr.ok || !token) throw new Error(`Could not get chat token (${tr.status})`);
		// company name for the "Why this answer?" panel (read-only GET; not required for chat to work)
		let company = "";
		try {
			const cr = await fetch(`${AR}/company-profile`, { headers: { Authorization: `Bearer ${access}` } });
			company = String(((await cr.json()) as { data?: { name?: string } }).data?.name ?? "").slice(0, 120);
		} catch {
			/* optional */
		}
		return { token, exp: expOf(token), company };
	}

	async function session(): Promise<Sess> {
		if (cached && cached.exp - Date.now() > 5 * 60_000) return cached; // reuse until 5 min before expiry
		inflight ??= signIn().finally(() => {
			inflight = null;
		});
		cached = await inflight;
		return cached;
	}

	app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public"), { index: "index.html" })); // the page is always served
	if (!mobile || !password) {
		logger.warn("UI session disabled: DEMO_MOBILE / DEMO_PASSWORD not set");
		return;
	}
	const limiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
	app.get("/api/session", limiter, async (req: Request, res: Response) => {
		if (accessKey && !sameKey(String(req.headers["x-access-key"] ?? ""))) return void res.status(401).json({ message: "Access key required" });
		try {
			const s = await session();
			res.json({ token: s.token, company: s.company });
		} catch (e) {
			logger.error("ui session failed", { message: (e as Error).message });
			res.status(502).json({ message: "Could not sign in to AutoRocket" });
		}
	});
}
