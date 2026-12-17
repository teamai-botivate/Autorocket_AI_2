import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "./config.js";
import { getAppPool } from "./db.js";
import { type Domain, domainsForAgents } from "./mcp/registry.js";

/** Who is calling. tenantId/userId come ONLY from the verified token (+ DB re-check), never from the client body. */
export interface Principal {
	userId: string;
	tenantId: string;
	role: string;
	name?: string;
	allowedDomains: Set<Domain>;
	/** Boardroom agents the token allows (undefined = unrestricted). Decides which chat agents the user may pick. */
	agents?: string[];
}

declare module "express-serve-static-core" {
	interface Request {
		principal?: Principal;
	}
}

interface TokenClaims {
	userId?: string;
	tenantId?: string;
	role?: string;
	name?: string;
	type?: string;
	agents?: unknown;
}

export class AuthError extends Error {
	constructor(public status: number, public code: string, message: string) {
		super(message);
	}
}

/** Pure: validates claims and derives the principal. Tested without a database. */
export function principalFromClaims(c: TokenClaims): Principal {
	if (c.type === "TWO_FACTOR_CHALLENGE" || c.type === "ORG_TWO_FACTOR_CHALLENGE") {
		throw new AuthError(401, "INVALID_TOKEN", "Invalid or expired token.");
	}
	if (!c.userId || !c.tenantId || typeof c.userId !== "string" || typeof c.tenantId !== "string") {
		throw new AuthError(401, "INVALID_TOKEN", "Token is missing user or company.");
	}
	let agents: string[] | undefined;
	if (c.agents !== undefined) {
		if (!Array.isArray(c.agents) || c.agents.some((a) => typeof a !== "string")) {
			throw new AuthError(401, "INVALID_TOKEN", "Malformed token.");
		}
		agents = c.agents as string[];
	}
	const allowedDomains = domainsForAgents(agents);
	if (allowedDomains.size === 0) {
		throw new AuthError(403, "AI_ACCESS_DENIED", "Your account has no AI data access. Ask your administrator to enable an AI Boardroom agent for you.");
	}
	return { userId: c.userId, tenantId: c.tenantId, role: c.role ?? "USER", name: c.name, allowedDomains, agents };
}

export function verifyToken(token: string): Principal {
	if (!config.jwtSecret) throw new AuthError(503, "AUTH_NOT_CONFIGURED", "JWT_SECRET is not configured.");
	let claims: TokenClaims;
	try {
		claims = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as TokenClaims;
	} catch {
		throw new AuthError(401, "INVALID_TOKEN", "Invalid or expired token.");
	}
	return principalFromClaims(claims);
}

/** Confirms the user still exists, is active, and belongs to the claimed tenant (tokens live up to 2h). */
export async function assertUserActive(p: Principal): Promise<Principal> {
	const { rows } = await getAppPool().query(
		`SELECT u."isActive", u."role", u."tenantId", t."isActive" AS "tenantActive"
		   FROM "User" u JOIN "Tenant" t ON t."id" = u."tenantId"
		  WHERE u."id" = $1 AND u."deletedAt" IS NULL`,
		[p.userId],
	);
	const u = rows[0];
	if (!u || u.tenantId !== p.tenantId) throw new AuthError(401, "INVALID_TOKEN", "Invalid or expired token.");
	if (!u.tenantActive) throw new AuthError(403, "TENANT_INACTIVE", "This company account is deactivated.");
	if (!u.isActive && u.role !== "SUPERADMIN") throw new AuthError(403, "USER_INACTIVE", "Account deactivated.");
	return { ...p, role: u.role };
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
	try {
		const h = req.headers.authorization;
		if (!h?.startsWith("Bearer ")) throw new AuthError(401, "NO_TOKEN", "Access denied. No token provided.");
		req.principal = await assertUserActive(verifyToken(h.slice(7)));
		next();
	} catch (e) {
		if (e instanceof AuthError) {
			res.status(e.status).json({ success: false, code: e.code, message: e.message });
			return;
		}
		res.status(500).json({ success: false, code: "AUTH_ERROR", message: "Authentication failed." });
	}
}
