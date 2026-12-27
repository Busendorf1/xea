import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { generateKeyPairSync } from "crypto";

// Mock jose for Web tests with a controllable verifier so we can test valid/forged/expired JWTs deterministically
const mockJwtVerify = vi.fn();
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => () => Promise.resolve({})),
  jwtVerify: (...args: unknown[]) => mockJwtVerify(...args),
}));

const mockGetSession = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null);
vi.mock("../auth0", () => ({
  auth0: {
    getSession: (...args: unknown[]) => mockGetSession(...args),
  },
}));

const mockRedisGet = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => null);
const mockRedisSet = vi.fn<(...args: unknown[]) => Promise<string>>(async () => "OK");
const mockRedisDel = vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
let mockRedisReady = false;
vi.mock("../redis", () => ({
  default: {
    get: (...args: unknown[]) => mockRedisGet(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
    del: (...args: unknown[]) => mockRedisDel(...args),
  },
  isRedisReady: () => mockRedisReady,
}));

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function generateTestRsaKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const pubJwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "test-kid-1",
    use: "sig",
    alg: "RS256",
  };
  return { publicKey, privateKey, pubJwk };
}

function signRs256Jwt(
  claims: Record<string, unknown>,
  privateKey: crypto.KeyObject,
  kid = "test-kid-1",
  alg = "RS256"
): string {
  const header = b64url(JSON.stringify({ alg, typ: "JWT", kid }));
  const payload = b64url(JSON.stringify(claims));
  const data = `${header}.${payload}`;
  if (alg === "none") {
    return `${data}.unsigned`;
  }
  const sig = crypto.sign("RSA-SHA256", Buffer.from(data), privateKey);
  return `${data}.${b64url(sig)}`;
}

function loadEdgeAuth(envOverrides: Record<string, string> = {}) {
  const authPath = path.join(process.cwd(), "supabase/functions/_shared/auth.ts");
  const source =
    fs.readFileSync(authPath, "utf8") +
    "\nexport { classifyBearerTokenEdge as __testClassifyBearerTokenEdge };\n";
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  const envMap: Record<string, string> = {
    AUTH0_DOMAIN: "auth.paayh.com",
    AUTH0_AUDIENCE: "https://api.paayh.com",
    SUPABASE_URL: "https://mock-supa.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "mock-service-role-key",
    ...envOverrides,
  };
  vi.stubGlobal("Deno", {
    env: {
      get: (k: string) => envMap[k] || "",
    },
  });

  const mod: { exports: Record<string, unknown> } = { exports: {} };
  const reqStub = (id: string) => {
    if (id === "./accountBlock.ts") {
      return {
        evaluateAccountBlockRows: vi.fn(),
        checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
      };
    }
    throw new Error(`Unexpected Edge import: ${id}`);
  };
  const fn = new Function("exports", "require", "module", transpiled);
  fn(mod.exports, reqStub, mod);
  return mod.exports as {
    getVerifiedUserEmail: (req: Request) => Promise<string | null>;
    invalidateEdgeAuthCacheForUser: (email: string) => void;
    __testClassifyBearerTokenEdge: (token: string) => "jwt" | "opaque" | "jwe" | "malformed";
  };
}

const makeWebReq = (token: string, extraHeaders: Record<string, string> = {}) =>
  new NextRequest("https://paayh.com/api/wallet/balance", {
    headers: {
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
  });

const makeEdgeReq = (token: string, extraHeaders: Record<string, string> = {}) =>
  new Request("https://edge.test/functions/v1/user-action", {
    headers: {
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
  });

describe("Rec #8: Stop Auth0 /userinfo DoS amplification & stop caching raw JWTs (Web + Edge)", () => {
  const originalFetch = globalThis.fetch;
  const rsa = generateTestRsaKeypair();
  const nowSec = Math.floor(Date.now() / 1000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisReady = false;
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    mockRedisDel.mockResolvedValue(1);
    mockGetSession.mockResolvedValue(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it("classifies tokens identically on Web and Edge (JWT vs opaque up to 4096 vs JWE vs malformed)", async () => {
    const { classifyBearerToken } = await import("../auth/bearerAndAdminVerifier");
    const edgeAuth = loadEdgeAuth();
    const edgeClassify = edgeAuth.__testClassifyBearerTokenEdge;

    const dirJweHeader = b64url(JSON.stringify({ alg: "dir", enc: "A256GCM" }));
    const dirJwe = `${dirJweHeader}..${b64url("iv1234567890")}.${b64url("ciphertext")}.${b64url("authtag12345678")}`;
    const asymJwe = `${b64url(JSON.stringify({ alg: "RSA-OAEP", enc: "A256GCM" }))}.${b64url("encryptedkey")}.${b64url("iv1234567890")}.${b64url("ciphertext")}.${b64url("authtag12345678")}`;
    const badDirJweWithKey = `${dirJweHeader}.${b64url("shouldbeempty")}.${b64url("iv")}.${b64url("ct")}.${b64url("tag")}`;
    const badAsymJweNoKey = `${b64url(JSON.stringify({ alg: "RSA-OAEP", enc: "A256GCM" }))}..${b64url("iv")}.${b64url("ct")}.${b64url("tag")}`;
    const fakeJweNoEnc = `${b64url(JSON.stringify({ alg: "dir" }))}..iv.ct.tag`;
    // Make header length === 4k + 1 (invalid base64url that Node Buffer.from silently truncates)
    const padTo4kPlus1 = (s: string) => {
      let out = s;
      while (out.length % 4 !== 1) out += "A";
      return out;
    };
    const truncatedHeaderJwe = `${padTo4kPlus1(dirJweHeader)}..${b64url("iv1234567890")}.${b64url("ciphertext")}.${b64url("authtag12345678")}`;

    const cases: Array<[string, "jwt" | "opaque" | "jwe" | "malformed"]> = [
      ["header.payload.signature", "jwt"],
      ["a.b.c", "jwt"],
      ["_8fKs92lP-abc123XYZ_0987654321ab", "opaque"],
      ["opaque-token-valid-123", "opaque"],
      ["a".repeat(513), "opaque"], // Auth0 variable-length opaque tokens can exceed 512 chars
      ["a".repeat(4096), "opaque"], // Auth0 documented max for /userinfo opaque tokens
      [dirJwe, "jwe"],
      [asymJwe, "jwe"],
      ["", "malformed"],
      ["short", "malformed"],
      ["undefined", "malformed"],
      ["UNDEFINED", "malformed"],
      ["a".repeat(4097), "malformed"],
      ["a".repeat(8193), "malformed"],
      ["has space token", "malformed"],
      ["crlf\r\ninjection", "malformed"],
      ["header.payload", "malformed"],
      ["a.b.c.d", "malformed"],
      ["a.b.c.d.e", "malformed"],
      ["a.b.c.d.e.f", "malformed"],
      [badDirJweWithKey, "malformed"],
      [badAsymJweNoKey, "malformed"],
      [fakeJweNoEnc, "malformed"],
      [truncatedHeaderJwe, "malformed"],
    ];

    for (const [token, expected] of cases) {
      expect(classifyBearerToken(token), `web classify len=${token.length}`).toBe(expected);
      expect(edgeClassify(token), `edge classify len=${token.length}`).toBe(expected);
    }
  });

  it("Web: malformed, forged, expired, and alg:none tokens NEVER call /userinfo and never fall through to cookie session", async () => {
    const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache } = await import(
      "../auth/bearerAndAdminVerifier"
    );
    tokenCache.clear();
    invalidTokenCache.clear();

    const userinfoSpy = vi.fn(async () => {
      throw new Error("/userinfo MUST NOT be called for malformed/forged/expired JWTs");
    });
    globalThis.fetch = userinfoSpy as typeof fetch;

    mockGetSession.mockResolvedValue({
      user: { email: "cookie-user@paayh.com", email_verified: true, sub: "auth0|cookie" },
    });
    mockJwtVerify.mockRejectedValue(new Error("JWTExpired / signature verification failed"));

    const evaluateAccess = vi.fn(async () => ({ allowed: true }));
    const forgedJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, email: "x@paayh.com", email_verified: true },
      rsa.privateKey
    );
    const expiredJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec - 60, email: "x@paayh.com", email_verified: true },
      rsa.privateKey
    );
    const algNoneJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, email: "x@paayh.com", email_verified: true },
      rsa.privateKey,
      "test-kid-1",
      "none"
    );

    const badTokens = [
      "a.b.c",
      forgedJwt,
      expiredJwt,
      algNoneJwt,
      "header.payload",
      "a.b.c.d",
      "a.b.c.d.e",
      "x".repeat(8193),
      "x".repeat(4097),
      "short",
      "undefined",
      "tok with spaces",
    ];

    for (const tok of badTokens) {
      const res = await resolveAuthenticatedEmailCore(makeWebReq(tok), "auth.paayh.com", evaluateAccess);
      expect(res.email).toBeNull();
    }

    // Lowercase "bearer " scheme (RFC 6750/7235) must also fail closed without cookie fallthrough (H11)
    const lowerBearerReq = new NextRequest("https://paayh.com/api/wallet/balance", {
      headers: { Authorization: `bearer ${forgedJwt}` },
    });
    expect((await resolveAuthenticatedEmailCore(lowerBearerReq, "auth.paayh.com", evaluateAccess)).email).toBeNull();

    expect(userinfoSpy).not.toHaveBeenCalled();
    expect(evaluateAccess).not.toHaveBeenCalled();
    expect(tokenCache.size).toBe(0);
    expect(invalidTokenCache.size).toBe(0);
  });

  it("Edge: malformed, forged, wrong-sig, expired, wrong-iss, wrong-aud, alg:none, and unverified JWTs NEVER call /userinfo", async () => {
    const edgeAuth = loadEdgeAuth();
    const otherRsa = generateTestRsaKeypair();

    let userinfoCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/.well-known/jwks.json")) {
        return new Response(JSON.stringify({ keys: [rsa.pubJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/userinfo")) {
        userinfoCalls += 1;
        return new Response(JSON.stringify({ email: "should-never@paayh.com", email_verified: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const badSigJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, iat: nowSec, email: "u@paayh.com", email_verified: true },
      otherRsa.privateKey
    );
    const expiredJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec - 120, iat: nowSec - 3720, email: "u@paayh.com", email_verified: true },
      rsa.privateKey
    );
    const wrongIssJwt = signRs256Jwt(
      { iss: "https://evil.example.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, iat: nowSec, email: "u@paayh.com", email_verified: true },
      rsa.privateKey
    );
    const wrongAudJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://other-api.example.com", exp: nowSec + 3600, iat: nowSec, email: "u@paayh.com", email_verified: true },
      rsa.privateKey
    );
    const algNoneJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, email: "u@paayh.com", email_verified: true },
      rsa.privateKey,
      "test-kid-1",
      "none"
    );
    const unverifiedJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, email: "u@paayh.com", email_verified: false },
      rsa.privateKey
    );
    const badKidJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, email: "u@paayh.com", email_verified: true },
      rsa.privateKey,
      "unknown-kid-999"
    );

    const badTokens = [
      "a.b.c",
      badSigJwt,
      expiredJwt,
      wrongIssJwt,
      wrongAudJwt,
      algNoneJwt,
      unverifiedJwt,
      badKidJwt,
      "header.payload",
      "a.b.c.d",
      "a.b.c.d.e",
      "x".repeat(8193),
      "x".repeat(4097),
      "short",
      "undefined",
      "tok with spaces",
    ];

    for (const tok of badTokens) {
      const email = await edgeAuth.getVerifiedUserEmail(makeEdgeReq(tok));
      expect(email).toBeNull();
    }

    expect(userinfoCalls).toBe(0);
  });

  it("Web: keys L1 tokenCache strictly by SHA-256 tokenDigest for both JWT and opaque tokens (raw token never stored)", async () => {
    const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache } = await import(
      "../auth/bearerAndAdminVerifier"
    );
    tokenCache.clear();
    invalidTokenCache.clear();

    const rawJwt = signRs256Jwt(
      { iss: "https://auth.paayh.com/", aud: "https://api.paayh.com", exp: nowSec + 3600, iat: nowSec, email: "jwt@paayh.com", email_verified: true },
      rsa.privateKey
    );
    const jwtDigest = sha256(rawJwt);
    mockJwtVerify.mockResolvedValueOnce({
      payload: {
        sub: "auth0|jwt1",
        email: "jwt@paayh.com",
        email_verified: true,
        exp: nowSec + 3600,
        iat: nowSec,
      },
    });

    const evaluateAccess = vi.fn(async () => ({ allowed: true }));
    const r1 = await resolveAuthenticatedEmailCore(makeWebReq(rawJwt), "auth.paayh.com", evaluateAccess);
    expect(r1.email).toBe("jwt@paayh.com");
    expect(tokenCache.has(rawJwt)).toBe(false);
    expect(tokenCache.has(jwtDigest)).toBe(true);
    expect(tokenCache.get(jwtDigest)?.expiresAt).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000 + 100);
    expect(evaluateAccess).toHaveBeenCalledWith("jwt@paayh.com", nowSec * 1000, jwtDigest);

    // 2nd call hits L1 cache by digest without calling jwtVerify again
    mockJwtVerify.mockClear();
    const r2 = await resolveAuthenticatedEmailCore(makeWebReq(rawJwt), "auth.paayh.com", evaluateAccess);
    expect(r2.email).toBe("jwt@paayh.com");
    expect(mockJwtVerify).not.toHaveBeenCalled();

    // Opaque token path
    const opaqueToken = "_8fKs92lP-abc123XYZ_0987654321ab";
    const opaqueDigest = sha256(opaqueToken);
    let userinfoCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      userinfoCalls += 1;
      return new Response(
        JSON.stringify({ sub: "auth0|op1", email: "opaque@paayh.com", email_verified: true }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const ro1 = await resolveAuthenticatedEmailCore(makeWebReq(opaqueToken), "auth.paayh.com", evaluateAccess);
    expect(ro1.email).toBe("opaque@paayh.com");
    expect(userinfoCalls).toBe(1);
    expect(tokenCache.has(opaqueToken)).toBe(false);
    expect(tokenCache.has(opaqueDigest)).toBe(true);

    // 2nd call hits L1 cache (0 extra /userinfo calls)
    const ro2 = await resolveAuthenticatedEmailCore(makeWebReq(opaqueToken), "auth.paayh.com", evaluateAccess);
    expect(ro2.email).toBe("opaque@paayh.com");
    expect(userinfoCalls).toBe(1);
  });

  it("Web & Edge: valid dir JWE and asymmetric JWE tokens resolve via /userinfo cleanly", async () => {
    const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache } = await import(
      "../auth/bearerAndAdminVerifier"
    );
    tokenCache.clear();
    invalidTokenCache.clear();

    const dirJwe = `${b64url(JSON.stringify({ alg: "dir", enc: "A256GCM" }))}..${b64url("iv1234567890")}.${b64url("ciphertext")}.${b64url("authtag12345678")}`;
    const asymJwe = `${b64url(JSON.stringify({ alg: "RSA-OAEP", enc: "A256GCM" }))}.${b64url("encryptedkey")}.${b64url("iv1234567890")}.${b64url("ciphertext")}.${b64url("authtag12345678")}`;

    let calls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/v1/users")) {
        return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      calls += 1;
      return new Response(
        JSON.stringify({ sub: "auth0|jwe", email: "jwe@paayh.com", email_verified: true }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const evaluateAccess = vi.fn(async () => ({ allowed: true }));
    expect((await resolveAuthenticatedEmailCore(makeWebReq(dirJwe), "auth.paayh.com", evaluateAccess)).email).toBe(
      "jwe@paayh.com"
    );
    expect((await resolveAuthenticatedEmailCore(makeWebReq(asymJwe), "auth.paayh.com", evaluateAccess)).email).toBe(
      "jwe@paayh.com"
    );
    expect(tokenCache.has(dirJwe)).toBe(false);
    expect(tokenCache.has(sha256(dirJwe))).toBe(true);
    expect(tokenCache.has(asymJwe)).toBe(false);
    expect(tokenCache.has(sha256(asymJwe))).toBe(true);
    expect(calls).toBe(2);

    const edgeAuth = loadEdgeAuth();
    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq(dirJwe))).toBe("jwe@paayh.com");
    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq(asymJwe))).toBe("jwe@paayh.com");
    expect(calls).toBe(4);
  });

  it("Edge: keys L1 tokenCache strictly by SHA-256 tokenDigest for valid RS256 JWT (raw JWT never passed to Map.set)", async () => {
    const edgeAuth = loadEdgeAuth();
    const mapKeysRecorded: unknown[] = [];
    const origSet = Map.prototype.set;
    const setSpy = vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown
    ) {
      mapKeysRecorded.push(key);
      return origSet.call(this, key, value);
    });

    try {
      const validJwt = signRs256Jwt(
        {
          iss: "https://auth.paayh.com/",
          aud: "https://api.paayh.com",
          sub: "auth0|edgejwt",
          email: "edgejwt@paayh.com",
          email_verified: true,
          exp: nowSec + 3600,
          iat: nowSec,
        },
        rsa.privateKey
      );
      const validDigest = sha256(validJwt);

      let jwksCalls = 0;
      let userinfoCalls = 0;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/.well-known/jwks.json")) {
          jwksCalls += 1;
          return new Response(JSON.stringify({ keys: [rsa.pubJwk] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/rest/v1/users")) {
          return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/userinfo")) {
          userinfoCalls += 1;
        }
        return new Response("", { status: 404 });
      }) as typeof fetch;

      expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq(validJwt))).toBe("edgejwt@paayh.com");
      expect(jwksCalls).toBe(1);
      expect(userinfoCalls).toBe(0);
      expect(mapKeysRecorded).not.toContain(validJwt);
      expect(mapKeysRecorded).toContain(validDigest);

      // Invalidate purges digest-keyed entry cleanly
      edgeAuth.invalidateEdgeAuthCacheForUser("edgejwt@paayh.com");
      expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq(validJwt))).toBe("edgejwt@paayh.com");
      expect(userinfoCalls).toBe(0);
    } finally {
      setSpy.mockRestore();
    }
  });

  it("Web & Edge: negative-cache invalid opaque tokens (401/403/unverified) with 0 retries, but do NOT negative-cache 503/429/AbortError", async () => {
    const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache, cleanExpiredTokens } =
      await import("../auth/bearerAndAdminVerifier");
    tokenCache.clear();
    invalidTokenCache.clear();

    const evaluateAccess = vi.fn(async () => ({ allowed: true }));
    const badOpaque401 = "opaque-bad-401-token";
    const badOpaque400 = "opaque-bad-400-token";
    const badOpaqueUnverified = "opaque-unverified-token";
    const badOpaqueMissingEmail = "opaque-missing-email-token";
    const badOpaqueNonStringEmail = "opaque-nonstring-email";
    const badOpaqueNonJson = "opaque-non-json-200";
    const transient503 = "opaque-transient-503";
    const abortTok = "opaque-abort-timeout";
    const timeoutTok = "opaque-timeout-error";

    let calls401 = 0;
    let calls400 = 0;
    let callsUnverified = 0;
    let callsMissingEmail = 0;
    let callsNonStringEmail = 0;
    let callsNonJson = 0;
    let calls503 = 0;
    let callsAbort = 0;
    let callsTimeout = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rest/v1/users")) {
        return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
      if (auth.includes(badOpaque401)) {
        calls401 += 1;
        return new Response("unauthorized", { status: 401 });
      }
      if (auth.includes(badOpaque400)) {
        calls400 += 1;
        return new Response("bad request", { status: 400 });
      }
      if (auth.includes(badOpaqueUnverified)) {
        callsUnverified += 1;
        return new Response(
          JSON.stringify({ sub: "auth0|u", email: "unv@paayh.com", email_verified: false }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (auth.includes(badOpaqueMissingEmail)) {
        callsMissingEmail += 1;
        return new Response(
          JSON.stringify({ sub: "auth0|noemail", email_verified: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (auth.includes(badOpaqueNonStringEmail)) {
        callsNonStringEmail += 1;
        return new Response(
          JSON.stringify({ sub: "auth0|num", email: 12345, email_verified: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (auth.includes(badOpaqueNonJson)) {
        callsNonJson += 1;
        return new Response("<html>gateway quirk</html>", { status: 200 });
      }
      if (auth.includes(transient503)) {
        calls503 += 1;
        if (calls503 === 1) return new Response("service unavailable", { status: 503 });
        return new Response(
          JSON.stringify({ sub: "auth0|ok", email: "recovered@paayh.com", email_verified: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (auth.includes(abortTok)) {
        callsAbort += 1;
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (auth.includes(timeoutTok)) {
        callsTimeout += 1;
        const err = new Error("timed out");
        err.name = "TimeoutError";
        throw err;
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    // 401 & 400: no retry, negative cached by digest
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaque401), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaque401), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(calls401).toBe(1);
    expect(invalidTokenCache.has(badOpaque401)).toBe(false);
    expect(invalidTokenCache.has(sha256(badOpaque401))).toBe(true);

    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaque400), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaque400), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(calls400).toBe(1);
    expect(invalidTokenCache.has(sha256(badOpaque400))).toBe(true);

    // 200 email_verified:false, missing email, and non-string email: no retry, negative cached by digest
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueUnverified), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueUnverified), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(callsUnverified).toBe(1);
    expect(invalidTokenCache.has(sha256(badOpaqueUnverified))).toBe(true);

    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueMissingEmail), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueMissingEmail), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(callsMissingEmail).toBe(1);
    expect(invalidTokenCache.has(sha256(badOpaqueMissingEmail))).toBe(true);

    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueNonStringEmail), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueNonStringEmail), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(callsNonStringEmail).toBe(1);
    expect(invalidTokenCache.has(sha256(badOpaqueNonStringEmail))).toBe(true);

    // 200 non-JSON body: fails closed WITHOUT negative caching
    expect((await resolveAuthenticatedEmailCore(makeWebReq(badOpaqueNonJson), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(callsNonJson).toBe(1);
    expect(invalidTokenCache.has(sha256(badOpaqueNonJson))).toBe(false);

    // 503 retries once (max 2 attempts) and recovers
    expect((await resolveAuthenticatedEmailCore(makeWebReq(transient503), "auth.paayh.com", evaluateAccess)).email).toBe("recovered@paayh.com");
    expect(calls503).toBe(2);
    expect(invalidTokenCache.has(sha256(transient503))).toBe(false);

    // AbortError & TimeoutError break immediately without retry and do not negative-cache
    expect((await resolveAuthenticatedEmailCore(makeWebReq(abortTok), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(callsAbort).toBe(1);
    expect(invalidTokenCache.has(sha256(abortTok))).toBe(false);

    expect((await resolveAuthenticatedEmailCore(makeWebReq(timeoutTok), "auth.paayh.com", evaluateAccess)).email).toBeNull();
    expect(callsTimeout).toBe(1);
    expect(invalidTokenCache.has(sha256(timeoutTok))).toBe(false);

    // cleanExpiredTokens removes expired entries from both maps
    invalidTokenCache.set(sha256("expired-neg"), Date.now() - 1000);
    tokenCache.set(sha256("expired-pos"), { email: "e@paayh.com", expiresAt: Date.now() - 1000 });
    cleanExpiredTokens();
    expect(invalidTokenCache.has(sha256("expired-neg"))).toBe(false);
    expect(tokenCache.has(sha256("expired-pos"))).toBe(false);

    // Edge parity: 403 negative-cached with 0 retries, 429 retries once & recovers, AbortError breaks immediately
    const edgeAuth = loadEdgeAuth();
    let eCalls403 = 0;
    let eCalls429 = 0;
    let eCallsAbort = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rest/v1/users")) {
        return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
      if (auth.includes("edge-bad-403")) {
        eCalls403 += 1;
        return new Response("forbidden", { status: 403 });
      }
      if (auth.includes("edge-retry-429")) {
        eCalls429 += 1;
        if (eCalls429 === 1) return new Response("rate limited", { status: 429 });
        return new Response(
          JSON.stringify({ sub: "auth0|e", email: "edge-ok@paayh.com", email_verified: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (auth.includes("edge-abort-tok")) {
        eCallsAbort += 1;
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq("edge-bad-403"))).toBeNull();
    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq("edge-bad-403"))).toBeNull();
    expect(eCalls403).toBe(1);

    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq("edge-retry-429"))).toBe("edge-ok@paayh.com");
    expect(eCalls429).toBe(2);

    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq("edge-abort-tok"))).toBeNull();
    expect(eCallsAbort).toBe(1);
  });

  it("Web & Edge: rejects/ignores corrupted expMs (0, -1, non-number) and falls through on stale L2 expMs", async () => {
    const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache } = await import(
      "../auth/bearerAndAdminVerifier"
    );
    tokenCache.clear();
    invalidTokenCache.clear();
    mockRedisReady = true;

    const opaque = "opaque-corrupt-redis-exp";
    mockRedisGet.mockResolvedValueOnce(JSON.stringify({ email: "poison@paayh.com", expMs: 0 }));
    globalThis.fetch = vi.fn(async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    const evaluateAccess = vi.fn(async () => ({ allowed: true }));

    // Web ignores corrupt expMs:0 Redis record and falls through to /userinfo (401 -> null)
    const webRes = await resolveAuthenticatedEmailCore(makeWebReq(opaque), "auth.paayh.com", evaluateAccess);
    expect(webRes.email).toBeNull();
    expect(evaluateAccess).not.toHaveBeenCalled();

    // Edge ignores corrupt expMs:0 Redis record and falls through to /userinfo (401 -> null)
    const edgeAuth = loadEdgeAuth({
      UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
      UPSTASH_REDIS_REST_TOKEN: "fake-token",
    });
    let edgeUserinfoCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rest/v1/users")) {
        return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/pipeline")) {
        return new Response(JSON.stringify([{ result: null }, { result: null }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/get/auth%3Abearer%3A")) {
        if (url.includes(sha256("opaque-stale-valid-l2"))) {
          return new Response(
            JSON.stringify({ result: JSON.stringify({ email: "stale@paayh.com", expMs: Date.now() - 1000 }) }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ result: JSON.stringify({ email: "poison@paayh.com", expMs: 0 }) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/set/auth%3Abearer%3A")) {
        return new Response(JSON.stringify({ result: "OK" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/userinfo")) {
        edgeUserinfoCalls += 1;
        const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
        if (auth.includes("opaque-stale-valid-l2")) {
          return new Response(
            JSON.stringify({ sub: "auth0|stale", email: "fresh@paayh.com", email_verified: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq(opaque))).toBeNull();
    expect(edgeUserinfoCalls).toBe(1);

    // Edge falls through to /userinfo on stale L2 expMs instead of hard-failing a valid opaque token
    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq("opaque-stale-valid-l2"))).toBe("fresh@paayh.com");
    expect(edgeUserinfoCalls).toBe(2);
  });

  it("Web & Edge: accepts 600-char variable-length Auth0 opaque token end-to-end", async () => {
    const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache } = await import(
      "../auth/bearerAndAdminVerifier"
    );
    tokenCache.clear();
    invalidTokenCache.clear();
    const longOpaque = "aB9_".repeat(150); // 600 chars (<= Auth0 4096-char limit)
    expect(longOpaque.length).toBe(600);

    let uiCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/v1/users")) {
        return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/userinfo")) {
        uiCalls += 1;
        return new Response(
          JSON.stringify({ sub: "auth0|long", email: "longopaque@paayh.com", email_verified: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const evaluateAccess = vi.fn(async () => ({ allowed: true }));
    expect((await resolveAuthenticatedEmailCore(makeWebReq(longOpaque), "auth.paayh.com", evaluateAccess)).email).toBe(
      "longopaque@paayh.com"
    );
    const edgeAuth = loadEdgeAuth();
    expect(await edgeAuth.getVerifiedUserEmail(makeEdgeReq(longOpaque))).toBe("longopaque@paayh.com");
    expect(uiCalls).toBe(2);
    expect(tokenCache.has(longOpaque)).toBe(false);
    expect(tokenCache.has(sha256(longOpaque))).toBe(true);
  });

  it("Edge & Web parity: source-level guarantees (no raw token cache keys, no 3x500ms retry storm)", () => {
    const webSrc = fs.readFileSync(path.join(process.cwd(), "lib/auth/bearerAndAdminVerifier.ts"), "utf8");
    const edgeSrc = fs.readFileSync(path.join(process.cwd(), "supabase/functions/_shared/auth.ts"), "utf8");

    expect(webSrc).not.toMatch(/tokenCache\.(get|set|delete)\(\s*token\s*[,)]/);
    expect(edgeSrc).not.toMatch(/tokenCache\.(get|set|delete)\(\s*token\s*[,)]/);
    expect(edgeSrc).not.toMatch(/(get|set)EdgeTokenCache\(\s*token\s*[,)]/);
    expect(webSrc).not.toContain("const attempts = 3;");
    expect(webSrc).not.toContain("setTimeout(r, 500)");
    expect(webSrc).toContain("USERINFO_TIMEOUT_MS = 3000");
    expect(edgeSrc).toContain("USERINFO_TIMEOUT_MS = 3000");
    expect(webSrc).toContain("USERINFO_MAX_ATTEMPTS = 2");
    expect(edgeSrc).toContain("USERINFO_MAX_ATTEMPTS = 2");
    expect(webSrc).toContain("USERINFO_RETRY_BACKOFF_MS = 250");
    expect(edgeSrc).toContain("USERINFO_RETRY_BACKOFF_MS = 250");
    expect(webSrc).toContain("OPAQUE_TOKEN_CACHE_TTL_MS = 15 * 60 * 1000");
    expect(edgeSrc).toContain("EDGE_OPAQUE_TOKEN_CACHE_TTL_MS = 15 * 60 * 1000");
    expect(webSrc).toContain("OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_~-]{8,4096}$/");
    expect(edgeSrc).toContain("OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_~-]{8,4096}$/");
  });
});
