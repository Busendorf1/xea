import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import ts from "typescript";
import { NextRequest, NextResponse } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

function loadEdgeModule<T = Record<string, any>>(
  relPath: string,
  env: Record<string, string> = {}
): T {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const prevDeno = (globalThis as any).Deno;
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => env[k] ?? "",
    },
  };

  const mod = { exports: {} as T };
  const fn = new Function("exports", "require", "module", transpiled);
  try {
    fn(mod.exports, () => ({}), mod);
  } finally {
    if (prevDeno === undefined) delete (globalThis as any).Deno;
    else (globalThis as any).Deno = prevDeno;
  }
  return mod.exports;
}

describe("Recommendation #9: Edge CORS, Unified IP, Atomic Rate Limits, Secret Separation & Nonce CSP", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("1. Edge CORS allow/expose headers", () => {
    it("emits mobile & conditional-GET headers in Access-Control-Allow-Headers and exposes ETag/Retry-After/X-Cache/X-Guard on preflight and responses", () => {
      vi.stubGlobal("Deno", {
        env: { get: (k: string) => (k === "ENVIRONMENT" ? "production" : "") },
      });
      const cors = loadEdgeModule("supabase/functions/_shared/cors.ts", {
        ENVIRONMENT: "production",
      });
      vi.stubGlobal("Deno", {
        env: { get: (k: string) => (k === "ENVIRONMENT" ? "production" : "") },
      });

      const reqAllowed = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "OPTIONS",
        headers: { Origin: "https://paayh.com" },
      });

      const preflight = cors.handleCorsOptions(reqAllowed);
      expect(preflight.status).toBe(200);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://paayh.com");

      const allowHeaders = (preflight.headers.get("Access-Control-Allow-Headers") || "")
        .split(",")
        .map((h: string) => h.trim().toLowerCase());
      for (const expected of [
        "authorization",
        "x-client-info",
        "apikey",
        "content-type",
        "x-supabase-auth",
        "x-user-authorization",
        "x-user-email",
        "x-idempotency-key",
        "x-device-id",
        "x-client-platform",
        "x-device-name",
        "x-application-name",
        "x-session-start",
        "x-country-code",
        "if-none-match",
      ]) {
        expect(allowHeaders).toContain(expected);
      }

      const exposeHeaders = (preflight.headers.get("Access-Control-Expose-Headers") || "")
        .split(",")
        .map((h: string) => h.trim().toLowerCase());
      for (const expected of [
        "etag",
        "retry-after",
        "x-cache",
        "x-guard",
        "x-ratelimit-limit",
        "x-ratelimit-remaining",
        "x-ratelimit-reset",
      ]) {
        expect(exposeHeaders).toContain(expected);
      }

      // withCors must emit the exact same allow/expose headers
      const wrapped = cors.withCors(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { ETag: 'W/"abc"', "X-Cache": "HIT" },
        }),
        reqAllowed
      );
      expect(wrapped.headers.get("Access-Control-Allow-Origin")).toBe("https://paayh.com");
      expect(wrapped.headers.get("Access-Control-Allow-Headers")).toBe(
        preflight.headers.get("Access-Control-Allow-Headers")
      );
      expect(wrapped.headers.get("Access-Control-Expose-Headers")).toBe(
        preflight.headers.get("Access-Control-Expose-Headers")
      );

      // Untrusted browser origin rejected on preflight with 403
      const reqBad = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      });
      const badPreflight = cors.handleCorsOptions(reqBad);
      expect(badPreflight.status).toBe(403);
      expect(badPreflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });
  });

  describe("2. Unified trusted IP header priority & validation", () => {
    it("matches canonical priority across clientIp helper and edgeRateLimit, rejecting malformed/spoofed headers", async () => {
      const {
        canonicalizeClientIp,
        getTrustedClientIpFromHeaders,
        ipv4Subnet24,
      } = await import("../security/clientIp");
      const { getTrustedClientIp } = await import("../edgeRateLimit");

      // Priority: cf-connecting-ip > x-real-ip > x-vercel-forwarded-for (rightmost) > x-forwarded-for (rightmost)
      const allHeaders = new NextRequest("https://paayh.com/api/feed", {
        headers: {
          "cf-connecting-ip": "203.0.113.10",
          "x-real-ip": "198.51.100.20",
          "x-vercel-forwarded-for": "10.0.0.1, 192.0.2.30",
          "x-forwarded-for": "1.2.3.4, 192.0.2.40",
        },
      });
      expect(getTrustedClientIpFromHeaders(allHeaders.headers)).toBe("203.0.113.10");
      expect(getTrustedClientIp(allHeaders)).toBe("203.0.113.10");

      // IPv4-mapped IPv6 canonicalized cleanly
      expect(canonicalizeClientIp("::FFFF:203.0.113.5")).toBe("203.0.113.5");
      expect(canonicalizeClientIp("0:0:0:0:0:ffff:192.0.2.1")).toBe("192.0.2.1");
      expect(canonicalizeClientIp("2001:0db8::1")).toBe("2001:db8::1");
      expect(ipv4Subnet24("::ffff:203.0.113.42")).toBe("203.0.113.0/24");

      // Malformed/unspecified values rejected
      for (const bad of [
        "",
        "fake_ip",
        "999.999.999.999",
        "01.02.03.04",
        "0.0.0.0",
        "::",
        "dead::beef::1",
        "1:2:3:4:5:6:7:8:9",
      ]) {
        expect(canonicalizeClientIp(bad)).toBe("");
      }

      // Falls through malformed cf-connecting-ip to valid rightmost x-forwarded-for hop
      const fallbackReq = new NextRequest("https://paayh.com/api/feed", {
        headers: {
          "cf-connecting-ip": "not-an-ip",
          "x-real-ip": "999.1.1.1",
          "x-forwarded-for": "8.8.8.8, 197.210.52.11, garbage",
        },
      });
      expect(getTrustedClientIpFromHeaders(fallbackReq.headers)).toBe("197.210.52.11");
      expect(getTrustedClientIp(fallbackReq)).toBe("197.210.52.11");

      // Missing headers -> "" from helper, "127.0.0.1" from getTrustedClientIp
      const emptyReq = new NextRequest("https://paayh.com/api/feed");
      expect(getTrustedClientIpFromHeaders(emptyReq.headers)).toBe("");
      expect(getTrustedClientIp(emptyReq)).toBe("127.0.0.1");

      // Verify middleware.ts actually uses getTrustedClientIpFromHeaders & ipv4Subnet24
      const mwSrc = fs.readFileSync(path.join(process.cwd(), "middleware.ts"), "utf8");
      expect(mwSrc).toContain('from "./lib/security/clientIp"');
      expect(mwSrc).toContain("getTrustedClientIpFromHeaders(request.headers)");
      expect(mwSrc).not.toContain("function canonicalizeEdgeIp");
    });
  });

  describe("3. Atomic Lua INCR+EXPIRE & CGNAT-safe feed_ip_guard", () => {
    it("Web edgeRateLimit executes atomic Lua EVAL when available", async () => {
      const evalMock = vi.fn(async () => [3, 45]);
      vi.doMock("../redis", () => ({
        isRedisReady: () => true,
        default: {
          status: "ready",
          eval: evalMock,
          ttl: vi.fn(async () => -2),
          pipeline: vi.fn(),
          expire: vi.fn(),
        },
      }));

      const { checkRateLimit, ATOMIC_INCR_EXPIRE_LUA } = await import("../edgeRateLimit");
      const req = new NextRequest("https://paayh.com/api/feed", {
        headers: { "cf-connecting-ip": "197.210.52.1" },
      });

      const res = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 60,
        identifierPrefix: "lua_test",
      });

      expect(res.allowed).toBe(true);
      expect(res.remaining).toBe(2);
      expect(res.reset).toBe(45);
      expect(evalMock).toHaveBeenCalledTimes(1);
      expect(evalMock).toHaveBeenCalledWith(
        ATOMIC_INCR_EXPIRE_LUA,
        1,
        "ratelimit:lua_test:197.210.52.1",
        "60"
      );
    });

    it("Web edgeRateLimit falls back cleanly to pipeline INCR+TTL+EXPIRE when Redis mock lacks eval", async () => {
      const expireMock = vi.fn(async () => 1);
      const execMock = vi.fn(async () => [
        [null, 1],
        [null, -1],
      ]);
      const pipelineMock = vi.fn(() => ({
        incr: vi.fn(),
        ttl: vi.fn(),
        exec: execMock,
      }));
      vi.doMock("../redis", () => ({
        isRedisReady: () => true,
        default: {
          status: "ready",
          ttl: vi.fn(async () => -2),
          pipeline: pipelineMock,
          expire: expireMock,
        },
      }));

      const { checkRateLimit } = await import("../edgeRateLimit");
      const req = new NextRequest("https://paayh.com/api/feed", {
        headers: { "cf-connecting-ip": "197.210.52.2" },
      });

      const res = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 60,
        identifierPrefix: "fallback_test",
      });

      expect(res.allowed).toBe(true);
      expect(res.remaining).toBe(4);
      expect(pipelineMock).toHaveBeenCalledTimes(1);
      expect(expireMock).toHaveBeenCalledWith("ratelimit:fallback_test:197.210.52.2", 60);
    });

    it("Edge checkEdgeRateLimit uses atomic Lua EVAL in Upstash pipeline and falls back cleanly if EVAL unsupported", async () => {
      const seenBatches: Array<Array<Array<string | number>>> = [];
      let simulateEvalUnsupported = false;

      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) => {
            if (k === "UPSTASH_REDIS_REST_URL") return "https://mock.upstash.io";
            if (k === "UPSTASH_REDIS_REST_TOKEN") return "tok";
            return "";
          },
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const cmds = JSON.parse(String(init?.body || "[]"));
          seenBatches.push(cmds);
          if (cmds[0]?.[0] === "EVAL") {
            if (simulateEvalUnsupported) {
              return new Response(
                JSON.stringify([{ error: "ERR unknown command 'EVAL'" }]),
                { status: 200 }
              );
            }
            return new Response(
              JSON.stringify([{ result: [2, 58] }, { result: null }, { result: null }]),
              { status: 200 }
            );
          }
          if (cmds[0]?.[0] === "INCR") {
            return new Response(
              JSON.stringify([
                { result: 1 },
                { result: -1 },
                { result: null },
                { result: null },
              ]),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify([{ result: 1 }]), { status: 200 });
        })
      );

      const edgeRl = loadEdgeModule("supabase/functions/_shared/rateLimit.ts", {
        UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "tok",
      });
      // Re-stub Deno because loadEdgeModule restores previous Deno
      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) => {
            if (k === "UPSTASH_REDIS_REST_URL") return "https://mock.upstash.io";
            if (k === "UPSTASH_REDIS_REST_TOKEN") return "tok";
            return "";
          },
        },
      });

      const okRes = await edgeRl.checkEdgeRateLimit("feed:u1", 10, 60, {
        clientIp: "197.210.52.9",
      });
      expect(okRes.allowed).toBe(true);
      expect(okRes.remaining).toBe(8);
      expect(seenBatches[0][0][0]).toBe("EVAL");
      expect(seenBatches[0][1][0]).toBe("GET");
      expect(seenBatches[0][2][0]).toBe("GET");

      // Fallback when EVAL is unsupported
      seenBatches.length = 0;
      simulateEvalUnsupported = true;
      const fbRes = await edgeRl.checkEdgeRateLimit("feed:u2", 10, 60, {
        clientIp: "197.210.52.9",
      });
      expect(fbRes.allowed).toBe(true);
      expect(fbRes.remaining).toBe(9);
      expect(seenBatches[0][0][0]).toBe("EVAL");
      expect(seenBatches[1][0][0]).toBe("INCR");
      expect(seenBatches[2][0][0]).toBe("EXPIRE");
    });

    it("Edge checkEdgeRateLimit does NOT double-INCR when EVAL succeeds and GET blocked_ip errors, and fails closed on malformed EVAL result", async () => {
      const seenBatches: Array<Array<Array<string | number>>> = [];
      let mode: "get_noperm" | "malformed_null" | "malformed_nan" = "get_noperm";

      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) => {
            if (k === "UPSTASH_REDIS_REST_URL") return "https://mock.upstash.io";
            if (k === "UPSTASH_REDIS_REST_TOKEN") return "tok";
            return "";
          },
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const cmds = JSON.parse(String(init?.body || "[]"));
          seenBatches.push(cmds);
          if (mode === "get_noperm") {
            return new Response(
              JSON.stringify([
                { result: [1, 60] },
                { error: "NOPERM GET is not allowed" },
                { result: null },
              ]),
              { status: 200 }
            );
          }
          if (mode === "malformed_null") {
            return new Response(
              JSON.stringify([{ result: null }, { result: null }, { result: null }]),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify([{ result: ["bad", 60] }, { result: null }, { result: null }]),
            { status: 200 }
          );
        })
      );

      const edgeRl = loadEdgeModule("supabase/functions/_shared/rateLimit.ts", {
        UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "tok",
      });
      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) => {
            if (k === "UPSTASH_REDIS_REST_URL") return "https://mock.upstash.io";
            if (k === "UPSTASH_REDIS_REST_TOKEN") return "tok";
            return "";
          },
        },
      });

      // 1) EVAL succeeded, GET blocked_ip returned NOPERM -> must NOT retry with INCR
      const noDouble = await edgeRl.checkEdgeRateLimit("feed:nd", 10, 60, {
        clientIp: "197.210.52.9",
        failClosed: true,
      });
      expect(noDouble.allowed).toBe(false);
      expect(noDouble.degraded).toBe(true);
      expect(noDouble.unavailable).toBe(true);
      expect(seenBatches).toHaveLength(1);
      expect(seenBatches[0][0][0]).toBe("EVAL");

      // 2) Malformed null EVAL result -> must NOT silently allow with count=0
      mode = "malformed_null";
      const nullRes = await edgeRl.checkEdgeRateLimit("feed:null", 10, 60, {
        clientIp: "197.210.52.9",
        failClosed: true,
      });
      expect(nullRes.allowed).toBe(false);
      expect(nullRes.unavailable).toBe(true);

      // 3) Malformed non-numeric EVAL result -> must NOT silently allow with NaN
      mode = "malformed_nan";
      const nanRes = await edgeRl.checkEdgeRateLimit("feed:nan", 10, 60, {
        clientIp: "197.210.52.9",
        failClosed: true,
      });
      expect(nanRes.allowed).toBe(false);
      expect(nanRes.unavailable).toBe(true);
    });

    it("Web edgeRateLimit falls back cleanly on non-numeric eval result and NOPERM ACL error", async () => {
      const expireMock = vi.fn(async () => 1);
      const execMock = vi.fn(async () => [
        [null, 2],
        [null, 55],
      ]);
      const pipelineMock = vi.fn(() => ({
        incr: vi.fn(),
        ttl: vi.fn(),
        exec: execMock,
      }));
      const evalMock = vi
        .fn()
        .mockResolvedValueOnce(["not-a-number", 60])
        .mockRejectedValueOnce(new Error("NOPERM user has no permissions to run 'eval'"));

      vi.doMock("../redis", () => ({
        isRedisReady: () => true,
        default: {
          status: "ready",
          eval: evalMock,
          ttl: vi.fn(async () => -2),
          pipeline: pipelineMock,
          expire: expireMock,
        },
      }));

      const { checkRateLimit } = await import("../edgeRateLimit");
      const req = new NextRequest("https://paayh.com/api/feed", {
        headers: { "cf-connecting-ip": "197.210.52.3" },
      });

      const nanFallback = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 60,
        identifierPrefix: "nan_fb",
      });
      expect(nanFallback.allowed).toBe(true);
      expect(nanFallback.remaining).toBe(3);

      const nopermFallback = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 60,
        identifierPrefix: "noperm_fb",
      });
      expect(nopermFallback.allowed).toBe(true);
      expect(nopermFallback.remaining).toBe(3);
      expect(pipelineMock).toHaveBeenCalledTimes(2);
    });

    it("Edge engagementManage uses atomic Lua EVAL for ratelimit:report:* (fallback only when EVAL unsupported) and feed_ip_guard is raised above 600", () => {
      const engSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/engagementManage.ts"),
        "utf8"
      );
      expect(engSrc).toContain("REPORT_RATE_INCR_LUA_EDGE");
      expect(engSrc).toContain('["EVAL", REPORT_RATE_INCR_LUA_EDGE, 1, reportRateKey, 86400, 4]');
      expect(engSrc).toContain("if (evalUnsupported)");

      const feedRouteSrc = fs.readFileSync(
        path.join(process.cwd(), "app/api/feed/route.ts"),
        "utf8"
      );
      const match = feedRouteSrc.match(
        /limit:\s*(\d+)[\s\S]{0,80}identifierPrefix:\s*"feed_ip_guard"/
      );
      expect(match).not.toBeNull();
      const limitVal = Number(match![1]);
      expect(limitVal).toBeGreaterThanOrEqual(2400);
    });
  });

  describe("4. EARN_TOKEN_SECRET separation from AUTH0_SECRET / NEXTAUTH_SECRET", () => {
    it("Web strictly uses EARN_TOKEN_SECRET alone when configured and rejects AUTH0_SECRET-forged tokens", async () => {
      process.env.EARN_TOKEN_SECRET = "dedicated-earn-secret-32-chars-min!";
      process.env.AUTH0_SECRET = "separate-auth0-secret-32-chars-min!";
      process.env.NEXTAUTH_SECRET = "separate-nextauth-secret-32-chars!";

      const {
        getEarnTokenCandidateSecrets,
        getEarnTokenSecret,
        signAdImpressionToken,
        verifyHmacSignature,
      } = await import("../targeting/tokensAndGeo");

      const candidates = getEarnTokenCandidateSecrets();
      expect(candidates).toEqual(["dedicated-earn-secret-32-chars-min!"]);
      expect(candidates).not.toContain("separate-auth0-secret-32-chars-min!");
      expect(candidates).not.toContain("separate-nextauth-secret-32-chars!");
      expect(getEarnTokenSecret()).toBe("dedicated-earn-secret-32-chars-min!");

      const servedAt = Date.now();
      const payload = `ad-1:user@paayh.com:${servedAt}`;
      const validTok = signAdImpressionToken("ad-1", "user@paayh.com", servedAt);
      expect(verifyHmacSignature([payload], validTok, candidates)).toBe(true);

      const auth0Forged = crypto
        .createHmac("sha384", "separate-auth0-secret-32-chars-min!")
        .update(payload)
        .digest("hex");
      expect(verifyHmacSignature([payload], auth0Forged, candidates)).toBe(false);
    });

    it("Web warns and falls back only when EARN_TOKEN_SECRET is unset", async () => {
      delete process.env.EARN_TOKEN_SECRET;
      process.env.AUTH0_SECRET = "legacy-auth0-secret-32-chars-min!!";
      process.env.NEXTAUTH_SECRET = "legacy-nextauth-secret-32-chars!!";
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const { getEarnTokenCandidateSecrets } = await import("../targeting/tokensAndGeo");
      const candidates = getEarnTokenCandidateSecrets();
      expect(candidates).toContain("legacy-auth0-secret-32-chars-min!!");
      expect(candidates).toContain("legacy-nextauth-secret-32-chars!!");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("DEPRECATION: EARN_TOKEN_SECRET"));
    });

    it("Edge engagementHelpers, earn-payout/tokenAndArchive, and feedProfiles reject placeholder secret and warn on reuse", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const engHelpers = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        EARN_TOKEN_SECRET: "edge-dedicated-earn-secret-32ch!",
        AUTH0_SECRET: "edge-auth0-secret-32-chars-long!",
        NEXTAUTH_SECRET: "edge-nextauth-secret-32-chars!!",
      });
      const earnArchive = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        EARN_TOKEN_SECRET: "edge-dedicated-earn-secret-32ch!",
        AUTH0_SECRET: "edge-auth0-secret-32-chars-long!",
        NEXTAUTH_SECRET: "edge-nextauth-secret-32-chars!!",
      });
      const feedProfiles = loadEdgeModule("supabase/functions/campaigns-action/feedProfiles.ts", {
        EARN_TOKEN_SECRET: "edge-dedicated-earn-secret-32ch!",
      });

      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) =>
            ({
              EARN_TOKEN_SECRET: "edge-dedicated-earn-secret-32ch!",
              AUTH0_SECRET: "edge-auth0-secret-32-chars-long!",
              NEXTAUTH_SECRET: "edge-nextauth-secret-32-chars!!",
            })[k] ?? "",
        },
      });
      expect(engHelpers.getFeedSigningCandidateSecrets()).toEqual(["edge-dedicated-earn-secret-32ch!"]);
      expect(earnArchive.getEarnSigningCandidateSecrets()).toEqual(["edge-dedicated-earn-secret-32ch!"]);

      // Placeholder secret must be rejected in favor of real legacy fallback (not returned directly)
      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) =>
            ({
              EARN_TOKEN_SECRET: "xea-default-auth0-secret-key-32ch",
              AUTH0_SECRET: "real-edge-auth0-secret-32-chars!",
            })[k] ?? "",
        },
      });
      expect(engHelpers.getFeedSigningCandidateSecrets()).toEqual(["real-edge-auth0-secret-32-chars!"]);
      expect(earnArchive.getEarnSigningCandidateSecrets()).toEqual(["real-edge-auth0-secret-32-chars!"]);

      // Secret reuse with AUTH0_SECRET must emit security warning
      vi.stubGlobal("Deno", {
        env: {
          get: (k: string) =>
            ({
              EARN_TOKEN_SECRET: "shared-secret-32-chars-reused!!",
              AUTH0_SECRET: "shared-secret-32-chars-reused!!",
            })[k] ?? "",
        },
      });
      expect(engHelpers.getFeedSigningCandidateSecrets()).toEqual(["shared-secret-32-chars-reused!!"]);
      expect(earnArchive.getEarnSigningCandidateSecrets()).toEqual(["shared-secret-32-chars-reused!!"]);
      const tok = await feedProfiles.signEarnTokenEdge("ad-1", "u@paayh.com", Date.now(), "feed");
      expect(typeof tok).toBe("string");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("EARN_TOKEN_SECRET matches AUTH0_SECRET/NEXTAUTH_SECRET")
      );
    });
  });

  describe("5. Nonce-based CSP & inline script nonce wiring", () => {
    it("generates unique nonces and builds strict prod CSP without unsafe-inline script-src or wildcard https:/wss:", async () => {
      const { generateCspNonce, buildContentSecurityPolicy } = await import("../security/csp");

      const n1 = generateCspNonce();
      const n2 = generateCspNonce();
      expect(n1).not.toBe(n2);
      expect(n1.length).toBeGreaterThanOrEqual(16);

      const prodCsp = buildContentSecurityPolicy(n1, {
        isProd: true,
        supabaseUrl: "https://proj.supabase.co",
        r2PublicUrl: "https://media.paayh.com",
        auth0Domain: "auth.paayh.com",
        sentryDsn: "https://pub@o123.ingest.us.sentry.io/456",
      });

      expect(prodCsp).toContain(`script-src 'self' 'nonce-${n1}' 'strict-dynamic'`);
      expect(prodCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(prodCsp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
      expect(prodCsp).not.toMatch(/img-src[^;]*\shttps:(?!\/\/)/);
      expect(prodCsp).not.toMatch(/media-src[^;]*\shttps:(?!\/\/)/);
      expect(prodCsp).not.toMatch(/connect-src[^;]*\shttps:(?!\/\/)/);
      expect(prodCsp).not.toMatch(/connect-src[^;]*\swss:(?!\/\/)/);
      expect(prodCsp).toContain("https://challenges.cloudflare.com");
      expect(prodCsp).toContain("https://checkout.korapay.com");
      expect(prodCsp).toContain("https://test-checkout.korapay.com");
      expect(prodCsp).toContain("https://api.korapay.com");
      expect(prodCsp).toContain("https://o123.ingest.us.sentry.io");
      expect(prodCsp).toContain("wss://proj.supabase.co");
      expect(prodCsp).toContain("upgrade-insecure-requests");

      const devCsp = buildContentSecurityPolicy(n2, { isProd: false });
      expect(devCsp).toContain("'unsafe-eval'");
      expect(devCsp).not.toContain("upgrade-insecure-requests");
    });

    it("middleware attaches per-request nonce CSP on public and auth0 pass-through responses without dropping cookies", async () => {
      vi.doMock("@/lib/auth0", () => ({
        auth0: {
          middleware: vi.fn(async () => {
            const res = NextResponse.next();
            res.headers.append("set-cookie", "appSession=abc; Path=/; HttpOnly");
            return res;
          }),
        },
      }));
      vi.doMock("@/lib/analytics/trafficTelemetry", () => ({
        recordEdgeTrafficNonBlocking: vi.fn(async () => {}),
      }));

      const { middleware } = await import("../../middleware");

      const pubReq = new NextRequest("https://paayh.com/faq");
      const pubRes = await middleware(pubReq);
      const pubCsp = pubRes.headers.get("Content-Security-Policy") || "";
      const pubNonce = pubRes.headers.get("x-middleware-request-x-nonce") || "";
      expect(pubNonce.length).toBeGreaterThanOrEqual(16);
      expect(pubCsp).toContain(`'nonce-${pubNonce}'`);
      expect(pubCsp).toContain("'strict-dynamic'");

      const authReq = new NextRequest("https://paayh.com/logged-in", {
        headers: { "x-nonce": "attacker-spoofed-nonce" },
      });
      const authRes = await middleware(authReq);
      const authCsp = authRes.headers.get("Content-Security-Policy") || "";
      const authNonce = authRes.headers.get("x-middleware-request-x-nonce") || "";
      expect(authNonce.length).toBeGreaterThanOrEqual(16);
      expect(authNonce).not.toBe(pubNonce);
      expect(authNonce).not.toBe("attacker-spoofed-nonce");
      expect(authCsp).toContain(`'nonce-${authNonce}'`);
      expect(authRes.headers.get("set-cookie")).toContain("appSession=abc");
    });

    it("middleware mergePassThroughWithNonce preserves overridden headers and set-cookie even when getSetCookie is missing", async () => {
      vi.doMock("@/lib/auth0", () => ({
        auth0: {
          middleware: vi.fn(async () => {
            const res = NextResponse.next();
            res.headers.set("x-middleware-override-headers", "cookie,x-nonce");
            res.headers.set("x-middleware-request-cookie", "appSession=rolled");
            res.headers.set("x-middleware-request-x-nonce", "bad-override");
            res.headers.append("set-cookie", "appSession=rolled; Path=/; HttpOnly");
            Object.defineProperty(res.headers, "getSetCookie", { value: undefined });
            return res;
          }),
        },
      }));
      vi.doMock("@/lib/analytics/trafficTelemetry", () => ({
        recordEdgeTrafficNonBlocking: vi.fn(async () => {}),
      }));

      const { middleware } = await import("../../middleware");
      const req = new NextRequest("https://paayh.com/logged-in");
      const res = await middleware(req);
      const nonce = res.headers.get("x-middleware-request-x-nonce") || "";
      expect(nonce.length).toBeGreaterThanOrEqual(16);
      expect(nonce).not.toBe("bad-override");
      expect(res.headers.get("x-middleware-request-cookie")).toBe("appSession=rolled");
      expect(res.headers.get("set-cookie")).toContain("appSession=rolled");
    });

    it("layout.tsx, page.tsx, faq/page.tsx, and mobile-callback/route.ts wire nonce to inline scripts", async () => {
      for (const file of ["app/layout.tsx", "app/page.tsx", "app/faq/page.tsx"]) {
        const src = fs.readFileSync(path.join(process.cwd(), file), "utf8");
        expect(src).toContain('headers()).get("x-nonce")');
        expect(src).toContain("nonce={nonce}");
      }

      const { GET } = await import("../../app/api/payments/mobile-callback/route");
      const res = await GET(
        new NextRequest("https://paayh.com/api/payments/mobile-callback?reference=ref-1")
      );
      const csp = res.headers.get("Content-Security-Policy") || "";
      const html = await res.text();
      const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
      expect(nonceMatch).not.toBeNull();
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(html).toContain(`<script nonce="${nonceMatch![1]}">`);
    });
  });
});
