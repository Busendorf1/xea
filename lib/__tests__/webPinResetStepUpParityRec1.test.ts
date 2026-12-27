import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";

const TEST_OTP_SECRET = "test-web-pin-reset-otp-hmac-secret-32chars!";
const REAUTH_URL = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";

function makeJwt(claims: unknown): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

function mintStepUpOtpToken(
  email: string,
  expMs: number,
  secret: string = TEST_OTP_SECRET,
): string {
  const expStr = String(expMs);
  const sigHex = crypto
    .createHmac("sha256", secret)
    .update(`pin_reset:${email.toLowerCase().trim()}:${expStr}`)
    .digest("hex");
  return `${expStr}:${sigHex}`;
}

describe("Recommendation #1 — Web handleWalletPinReset step-up parity", () => {
  const fixedNowMs = Date.parse("2026-12-26T03:00:00.000Z");
  const fixedNowSec = Math.floor(fixedNowMs / 1000);
  const email = "web-stepup-rec1@paayh.com";
  let originalOtpSecret: string | undefined;
  let mockGetSession: ReturnType<typeof vi.fn>;
  let mockRpc: ReturnType<typeof vi.fn>;
  let handleWalletPinReset: typeof import("../../app/api/wallet/pin/pinStorageAndReset").handleWalletPinReset;

  beforeEach(async () => {
    vi.resetModules();
    originalOtpSecret = process.env.PIN_RESET_OTP_SECRET;
    process.env.PIN_RESET_OTP_SECRET = TEST_OTP_SECRET;
    process.env.PII_ENCRYPTION_KEY = "test-master-secret-key-for-web-pin-reset-parity";
    vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);

    mockGetSession = vi.fn().mockResolvedValue(null);
    mockRpc = vi.fn(async (fn: string) => {
      if (fn === "reset_wallet_pin_atomic") {
        return { data: { success: true }, error: null };
      }
      return { data: null, error: null };
    });

    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        getSession: mockGetSession,
      },
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: () => {
          const p: Record<string, unknown> = {
            set: () => p,
            del: () => p,
            exec: async () => [],
          };
          return p;
        },
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: mockRpc,
        from: vi.fn(() => ({
          insert: vi.fn().mockResolvedValue({ error: null }),
          update: vi.fn(() => ({
            eq: vi.fn().mockResolvedValue({ error: null }),
          })),
        })),
      },
    }));
    vi.doMock("@/lib/security/sessionHistoryService", () => ({
      recordUserSecurityEvent: vi.fn().mockResolvedValue(undefined),
    }));

    ({ handleWalletPinReset } = await import("../../app/api/wallet/pin/pinStorageAndReset"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalOtpSecret === undefined) {
      delete process.env.PIN_RESET_OTP_SECRET;
    } else {
      process.env.PIN_RESET_OTP_SECRET = originalOtpSecret;
    }
  });

  async function callReset(params: {
    authHeader?: string;
    body?: Record<string, unknown>;
  }) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (params.authHeader !== undefined) {
      headers.Authorization = params.authHeader;
    }
    const req = new NextRequest("https://paayh.com/api/wallet/pin", {
      method: "POST",
      headers,
    });
    const res = await handleWalletPinReset({
      req,
      body: {
        confirmEmail: email,
        newPin: "8392",
        confirmPin: "8392",
        ...params.body,
      },
      emailLower: email,
      user: { id: "00000000-0000-0000-0000-000000000001" },
      usePassphraseFallback: false,
      pinAttemptBucket: `wallet_pin_fail:${email}`,
      resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  it("enforces strict typeof === 'number' on Bearer JWT auth_time/iat and rejects non-object payloads", async () => {
    const badClaims: unknown[] = [
      { auth_time: String(fixedNowSec - 10) },
      { auth_time: [fixedNowSec - 10] },
      { auth_time: true, iat: fixedNowSec - 10 },
      { auth_time: 0, iat: fixedNowSec - 10 },
      { iat: String(fixedNowSec - 10) },
      { iat: [fixedNowSec - 10] },
      [],
      null,
    ];

    for (const claims of badClaims) {
      const { status, json } = await callReset({
        authHeader: `Bearer ${makeJwt(claims)}`,
      });
      expect(status, JSON.stringify(claims)).toBe(403);
      expect(json.code, JSON.stringify(claims)).toBe("STEP_UP_AUTH_REQUIRED");
      expect(json.reauthUrl, JSON.stringify(claims)).toBe(REAUTH_URL);
    }

    const malformed = await callReset({ authHeader: "Bearer a.!!!invalid!!!.c" });
    expect(malformed.status).toBe(403);
    expect(malformed.json.code).toBe("STEP_UP_AUTH_REQUIRED");

    const opaque = await callReset({ authHeader: "Bearer opaque-session-token" });
    expect(opaque.status).toBe(403);
    expect(opaque.json.code).toBe("STEP_UP_AUTH_REQUIRED");

    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("enforces strict typeof === 'number' on Auth0 session loginAt/auth_time/iat claims", async () => {
    // Enforce strict typeof === 'number' on auth_time/authTime and NEVER trust bare loginAt or iat
    const badUsers: Array<Record<string, unknown>> = [
      { loginAt: fixedNowMs - 10_000 },
      { loginAt: String(fixedNowMs - 10_000) },
      { loginAt: [fixedNowMs - 10_000] },
      { auth_time: String(fixedNowSec - 10) },
      { auth_time: [fixedNowSec - 10] },
      { auth_time: 0, authTime: fixedNowMs - 10_000 },
      { auth_time: 0, iat: fixedNowSec - 10 },
      { iat: String(fixedNowSec - 10) },
      { iat: fixedNowSec - 10 },
    ];

    for (const user of badUsers) {
      mockGetSession.mockResolvedValue({ user });
      const { status, json } = await callReset({});
      expect(status, JSON.stringify(user)).toBe(403);
      expect(json.code, JSON.stringify(user)).toBe("STEP_UP_AUTH_REQUIRED");
    }

    // Bare loginAt is ignored when valid numeric auth_time is present
    mockGetSession.mockResolvedValue({ user: { loginAt: null, auth_time: fixedNowSec - 30 } });
    const okFallback = await callReset({});
    expect(okFallback.status).toBe(200);
    expect(okFallback.json.success).toBe(true);

    // Valid numeric authTime (ms) is accepted when auth_time is absent
    mockGetSession.mockResolvedValue({ user: { authTime: fixedNowMs - 30_000 } });
    const okAuthTimeMs = await callReset({});
    expect(okAuthTimeMs.status).toBe(200);
    expect(okAuthTimeMs.json.success).toBe(true);
  });

  it("allows <= 60s forward clock skew and rejects > 60s forward clock skew on both JWT and session", async () => {
    const jwtOk = await callReset({ authHeader: `Bearer ${makeJwt({ auth_time: fixedNowSec + 60 })}` });
    expect(jwtOk.status).toBe(200);

    const jwtBad = await callReset({ authHeader: `Bearer ${makeJwt({ auth_time: fixedNowSec + 61 })}` });
    expect(jwtBad.status).toBe(403);
    expect(jwtBad.json.code).toBe("STEP_UP_AUTH_REQUIRED");

    const jwtBoundaryPast = await callReset({
      authHeader: `Bearer ${makeJwt({ auth_time: fixedNowSec - 300 })}`,
    });
    expect(jwtBoundaryPast.status).toBe(200);

    const jwtStalePast = await callReset({
      authHeader: `Bearer ${makeJwt({ auth_time: fixedNowSec - 301 })}`,
    });
    expect(jwtStalePast.status).toBe(403);

    // iat-only JWTs must always be rejected (silent refresh updates iat)
    const jwtIatOnly = await callReset({
      authHeader: `Bearer ${makeJwt({ iat: fixedNowSec - 10 })}`,
    });
    expect(jwtIatOnly.status).toBe(403);
    expect(jwtIatOnly.json.code).toBe("STEP_UP_AUTH_REQUIRED");

    mockGetSession.mockResolvedValue({ user: { authTime: fixedNowMs + 60_000 } });
    const sessionOk = await callReset({});
    expect(sessionOk.status).toBe(200);

    mockGetSession.mockResolvedValue({ user: { authTime: fixedNowMs + 60_001 } });
    const sessionBad = await callReset({});
    expect(sessionBad.status).toBe(403);
    expect(sessionBad.json.code).toBe("STEP_UP_AUTH_REQUIRED");

    // Bare loginAt is never trusted even if within 60s
    mockGetSession.mockResolvedValue({ user: { loginAt: fixedNowMs - 10_000 } });
    const sessionLoginAtOnly = await callReset({});
    expect(sessionLoginAtOnly.status).toBe(403);
    expect(sessionLoginAtOnly.json.code).toBe("STEP_UP_AUTH_REQUIRED");
  });

  it("enforces strict stepUpOtpToken format (parts.length===2, /^\\d+$/, /^[0-9a-fA-F]{64}$/)", async () => {
    const staleAuth = `Bearer ${makeJwt({ auth_time: fixedNowSec - 900 })}`;
    const validExp = fixedNowMs + 120_000;
    const validToken = mintStepUpOtpToken(email, validExp);
    const validSig = validToken.split(":")[1];

    const badTokens: Array<{ name: string; token: unknown }> = [
      { name: "extra colon segment", token: `${validExp}:${validSig}:extra` },
      { name: "scientific notation expiry", token: `1e20:${validSig}` },
      { name: "hex expiry", token: `0x${validExp.toString(16)}:${validSig}` },
      { name: "float expiry", token: `${validExp}.5:${validSig}` },
      { name: "non-hex sig", token: `${validExp}:${"g".repeat(64)}` },
      { name: "short sig", token: `${validExp}:${validSig.slice(0, 62)}` },
      { name: "sha384 sig", token: `${validExp}:${crypto.createHmac("sha384", TEST_OTP_SECRET).update(`pin_reset:${email}:${validExp}`).digest("hex")}` },
      { name: "expired exact now", token: mintStepUpOtpToken(email, fixedNowMs) },
      { name: "expired past", token: mintStepUpOtpToken(email, fixedNowMs - 1_000) },
      { name: "wrong email", token: mintStepUpOtpToken("other@paayh.com", validExp) },
    ];

    for (const c of badTokens) {
      const { status, json } = await callReset({
        authHeader: staleAuth,
        body: { stepUpOtpToken: c.token },
      });
      expect(status, c.name).toBe(403);
      expect(json.code, c.name).toBe("STEP_UP_AUTH_REQUIRED");
    }

    // Valid token (including trimmed & uppercase hex) succeeds even when JWT is stale
    const okUpper = await callReset({
      authHeader: staleAuth,
      body: { stepUpOtpToken: `  ${validExp}:${validSig.toUpperCase()}  ` },
    });
    expect(okUpper.status).toBe(200);
    expect(okUpper.json.success).toBe(true);
  });

  it("handles lowercase bearer prefix identically to Edge", async () => {
    const staleLower = await callReset({
      authHeader: `bearer ${makeJwt({ auth_time: fixedNowSec - 600 })}`,
    });
    expect(staleLower.status).toBe(403);
    expect(staleLower.json.code).toBe("STEP_UP_AUTH_REQUIRED");

    const freshLower = await callReset({
      authHeader: `bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}`,
    });
    expect(freshLower.status).toBe(200);
    expect(freshLower.json.success).toBe(true);
  });

  it("rejects corrupted base64url JWT payloads containing non-base64url characters", async () => {
    const validB64 = Buffer.from(JSON.stringify({ auth_time: fixedNowSec - 10 })).toString("base64url");
    const midCorrupted = `${validB64.slice(0, 5)}!${validB64.slice(5)}`;
    const trailingCorrupted = `${validB64}!`;
    const padded = `${validB64}=`;

    for (const payload of [midCorrupted, trailingCorrupted, padded]) {
      const { status, json } = await callReset({
        authHeader: `Bearer header.${payload}.sig`,
      });
      expect(status, payload).toBe(403);
      expect(json.code, payload).toBe("STEP_UP_AUTH_REQUIRED");
    }
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("fails closed when an Auth0 session exists with no time claims (or loginAt: null only)", async () => {
    for (const user of [
      { sub: "auth0|no-claims", email },
      { email, loginAt: null },
      {},
    ]) {
      mockGetSession.mockResolvedValue({ user });
      const { status, json } = await callReset({});
      expect(status, JSON.stringify(user)).toBe(403);
      expect(json.code, JSON.stringify(user)).toBe("STEP_UP_AUTH_REQUIRED");
    }

    // Valid stepUpOtpToken still allows reset when session lacks time claims
    mockGetSession.mockResolvedValue({ user: { sub: "auth0|no-claims", email } });
    const okOtp = await callReset({
      body: { stepUpOtpToken: mintStepUpOtpToken(email, fixedNowMs + 60_000) },
    });
    expect(okOtp.status).toBe(200);
    expect(okOtp.json.success).toBe(true);
  });

  it("fails closed on invalid stepUpOtpToken without Bearer/session and when OTP secret is whitespace-only", async () => {
    const validExp = fixedNowMs + 60_000;
    const forgedToken = `${validExp}:${"a".repeat(64)}`;

    for (const token of [forgedToken, "", "malformed", null, 12345]) {
      const { status, json } = await callReset({
        body: { stepUpOtpToken: token },
      });
      expect(status, String(token)).toBe(403);
      expect(json.code, String(token)).toBe("STEP_UP_AUTH_REQUIRED");
    }

    // Whitespace-only PIN_RESET_OTP_SECRET must never accept a token or fail open
    process.env.PIN_RESET_OTP_SECRET = "   ";
    const whitespaceSecretRes = await callReset({
      body: { stepUpOtpToken: mintStepUpOtpToken(email, validExp) },
    });
    expect(whitespaceSecretRes.status).toBe(403);
    expect(whitespaceSecretRes.json.code).toBe("STEP_UP_AUTH_REQUIRED");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("fails closed under strict production mode (NODE_ENV=production, VITEST unset) with no auth header or session", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;
      mockGetSession.mockResolvedValue(null);

      const { status, json } = await callReset({});
      expect(status).toBe(403);
      expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(json.reauthUrl).toBe(REAUTH_URL);
      expect(mockRpc).not.toHaveBeenCalled();
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevVitest === undefined) {
        delete process.env.VITEST;
      } else {
        process.env.VITEST = prevVitest;
      }
    }
  });
});
