import assert from "node:assert/strict";
import { describe, it } from "node:test";
import jwt from "jsonwebtoken";
import { AuthError, principalFromClaims, verifyToken } from "../src/auth.js";
import { config } from "../src/config.js";
import "./helpers.js";

const SECRET = "unit-test-secret";
config.jwtSecret = SECRET;
const sign = (p: object, opts: jwt.SignOptions = { expiresIn: "1h" }, secret = SECRET) => jwt.sign(p, secret, opts);
const base = { userId: "u1", tenantId: "t1", role: "ADMIN", email: "a@b.c" };

const code = (fn: () => unknown) => {
	try { fn(); } catch (e) { return e instanceof AuthError ? `${e.status}:${e.code}` : "other"; }
	return "no-error";
};

describe("authentication", () => {
	it("accepts a valid token and takes tenant/user from the token", () => {
		const p = verifyToken(sign(base));
		assert.equal(p.tenantId, "t1");
		assert.equal(p.userId, "u1");
		assert.equal(p.allowedDomains.size, 6);
	});
	it("rejects wrong signature, expired, garbage, alg none", () => {
		assert.equal(code(() => verifyToken(sign(base, { expiresIn: "1h" }, "other-secret"))), "401:INVALID_TOKEN");
		assert.equal(code(() => verifyToken(sign(base, { expiresIn: -10 }))), "401:INVALID_TOKEN");
		assert.equal(code(() => verifyToken("not.a.jwt")), "401:INVALID_TOKEN");
		const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(base)).toString("base64url")}.`;
		assert.equal(code(() => verifyToken(none)), "401:INVALID_TOKEN");
	});
	it("rejects 2FA step-up tokens and tokens without tenant/user", () => {
		assert.equal(code(() => verifyToken(sign({ ...base, type: "TWO_FACTOR_CHALLENGE" }))), "401:INVALID_TOKEN");
		assert.equal(code(() => verifyToken(sign({ userId: "u1" }))), "401:INVALID_TOKEN");
		assert.equal(code(() => verifyToken(sign({ tenantId: "t1" }))), "401:INVALID_TOKEN");
	});
	it("fails closed when JWT_SECRET is not configured", () => {
		config.jwtSecret = "";
		assert.equal(code(() => verifyToken(sign(base))), "503:AUTH_NOT_CONFIGURED");
		config.jwtSecret = SECRET;
	});
});

describe("authorization via the boardroom `agents` claim", () => {
	it("restricts data domains to the user's agents", () => {
		const p = principalFromClaims({ ...base, agents: ["hr"] });
		assert.deepEqual([...p.allowedDomains], ["hr"]);
	});
	it("denies users with no AI agent at all (403)", () => {
		assert.equal(code(() => principalFromClaims({ ...base, agents: [] })), "403:AI_ACCESS_DENIED");
		assert.equal(code(() => principalFromClaims({ ...base, agents: ["implementer"] })), "403:AI_ACCESS_DENIED");
	});
	it("rejects a malformed agents claim", () => {
		assert.equal(code(() => principalFromClaims({ ...base, agents: "hr" })), "401:INVALID_TOKEN");
		assert.equal(code(() => principalFromClaims({ ...base, agents: [1] })), "401:INVALID_TOKEN");
	});
});
