import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_EARN_SECRET = "step7b-earn-secret-strong-32chars!!";
const TEST_BM_SECRET = "step7b-bm-secret-distinct-32chars!!";

function signSha256(payload: string, secret = TEST_EARN_SECRET): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function signSha384(payload: string, secret = TEST_EARN_SECRET): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
) {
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

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
    UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
    EARN_TOKEN_SECRET: TEST_EARN_SECRET,
    BOOKMARK_SEND_TOKEN_SECRET: TEST_BM_SECRET,
    DENO_ENV: "test",
    ...(mocks.env || {}),
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/kinematics.ts") {
      return loadEdgeModule("supabase/functions/_shared/kinematics.ts", { env: mocks.env });
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("exports", "require", "module", "Deno", transpiled);
  fn(mod.exports, customRequire, mod, denoStub);
  return mod.exports;
}

const makeJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const makeError = (error: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error, ...extra }, status);

describe("Step 7B: Web/Edge highlight pause, idempotency release, sendToken strict prod, isExpiredPlatformPost & accessibleTrigger", () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origVitest = process.env.VITEST;
  const origEarn = process.env.EARN_TOKEN_SECRET;
  const origBm = process.env.BOOKMARK_SEND_TOKEN_SECRET;
  const origAllowV1 = process.env.ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.EARN_TOKEN_SECRET = TEST_EARN_SECRET;
    process.env.BOOKMARK_SEND_TOKEN_SECRET = TEST_BM_SECRET;
    delete process.env.ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1;
  });

  afterEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = origNodeEnv;
    if (origVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = origVitest;
    if (origEarn === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = origEarn;
    if (origBm === undefined) delete process.env.BOOKMARK_SEND_TOKEN_SECRET;
    else process.env.BOOKMARK_SEND_TOKEN_SECRET = origBm;
    if (origAllowV1 === undefined) delete process.env.ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1;
    else process.env.ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1 = origAllowV1;
    vi.restoreAllMocks();
  });

  describe("1. POST /api/highlights/pause returns 500 on partial write failure", () => {
    function setupPauseMocks(opts: {
      activeRow: Record<string, unknown> | null;
      newsRow: Record<string, unknown> | null;
      activeUpdateErr?: { message: string } | null;
      newsUpdateErr?: { message: string } | null;
      email?: string;
    }) {
      const invalidateAllHighlights = vi.fn(async () => {});
      const invalidateCachedUserCampaigns = vi.fn(async () => {});

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => opts.email || "owner@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights,
        invalidateCachedUserCampaigns,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: () => {
              const chain: any = {
                eq: () => chain,
                maybeSingle: async () => ({
                  data: table === "newsactive" ? opts.activeRow : opts.newsRow,
                  error: null,
                }),
              };
              return chain;
            },
            update: () => {
              const err = table === "newsactive" ? opts.activeUpdateErr ?? null : opts.newsUpdateErr ?? null;
              const chain: any = {
                eq: () => chain,
                then: (resolve: (v: unknown) => void) => Promise.resolve({ error: err }).then(resolve),
              };
              return chain;
            },
          })),
        },
      }));
      return { invalidateAllHighlights, invalidateCachedUserCampaigns };
    }

    it("returns 500 with partialFailure: true when news fails while newsactive succeeds (and vice versa)", async () => {
      const m1 = setupPauseMocks({
        activeRow: { id: "hl-1", user_email: "owner@paayh.com", admin_statement: null },
        newsRow: { id: "hl-1", user_email: "owner@paayh.com", admin_statement: null },
        newsUpdateErr: { message: "news write failed" },
        activeUpdateErr: null,
      });
      const { POST: POST1 } = await import("@/app/api/highlights/pause/route");
      const r1 = await POST1(
        new NextRequest("http://localhost/api/highlights/pause", {
          method: "POST",
          body: JSON.stringify({ highlightId: "hl-1", isPaused: true }),
        })
      );
      expect(r1.status).toBe(500);
      expect((await r1.json()).partialFailure).toBe(true);
      expect(m1.invalidateAllHighlights).toHaveBeenCalledTimes(1);

      vi.resetModules();
      const m2 = setupPauseMocks({
        activeRow: { id: "hl-2", user_email: "owner@paayh.com", admin_statement: null },
        newsRow: { id: "hl-2", user_email: "owner@paayh.com", admin_statement: null },
        newsUpdateErr: null,
        activeUpdateErr: { message: "newsactive write failed" },
      });
      const { POST: POST2 } = await import("@/app/api/highlights/pause/route");
      const r2 = await POST2(
        new NextRequest("http://localhost/api/highlights/pause", {
          method: "POST",
          body: JSON.stringify({ highlightId: "hl-2", isPaused: true }),
        })
      );
      expect(r2.status).toBe(500);
      expect((await r2.json()).partialFailure).toBe(true);
      expect(m2.invalidateAllHighlights).toHaveBeenCalledTimes(1);
    });

    it("returns 403 if non-admin does not own either table's row and 200 when both succeed", async () => {
      setupPauseMocks({
        activeRow: { id: "hl-3", user_email: "owner@paayh.com", admin_statement: null },
        newsRow: { id: "hl-3", user_email: "other@paayh.com", admin_statement: null },
      });
      const { POST: POST1 } = await import("@/app/api/highlights/pause/route");
      const r1 = await POST1(
        new NextRequest("http://localhost/api/highlights/pause", {
          method: "POST",
          body: JSON.stringify({ highlightId: "hl-3", isPaused: true }),
        })
      );
      expect(r1.status).toBe(403);

      vi.resetModules();
      setupPauseMocks({
        activeRow: { id: "hl-4", user_email: "owner@paayh.com", admin_statement: null },
        newsRow: null,
        activeUpdateErr: null,
      });
      const { POST: POST2 } = await import("@/app/api/highlights/pause/route");
      const r2 = await POST2(
        new NextRequest("http://localhost/api/highlights/pause", {
          method: "POST",
          body: JSON.stringify({ highlightId: "hl-4", isPaused: true }),
        })
      );
      expect(r2.status).toBe(200);
      expect((await r2.json()).success).toBe(true);
    });

    it("returns 500 when initial SELECT errors on newsactive instead of falsely returning 404 or updating only news", async () => {
      const updateSpy = vi.fn();
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: () => {
              const chain: any = {
                eq: () => chain,
                maybeSingle: async () =>
                  table === "newsactive"
                    ? { data: null, error: { message: "db timeout" } }
                    : { data: { id: "hl-sel-err", user_email: "owner@paayh.com", admin_statement: null }, error: null },
              };
              return chain;
            },
            update: updateSpy,
          })),
        },
      }));
      const { POST } = await import("@/app/api/highlights/pause/route");
      const res = await POST(
        new NextRequest("http://localhost/api/highlights/pause", {
          method: "POST",
          body: JSON.stringify({ highlightId: "hl-sel-err", isPaused: true }),
        })
      );
      expect(res.status).toBe(500);
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });

  describe("2. Idempotency key release on non-committed failures", () => {
    it("bookmark-message releases idemRedisKey on 400, 404, 500, and thrown errors, never on 200", async () => {
      const delCalls: string[] = [];
      let nextResult: Record<string, unknown> | "throw" = { success: false, status: 400, error: "bad" };

      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          del: vi.fn(async (k: string) => {
            delCalls.push(k);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        sendBookmarkSalesMessage: vi.fn(async () => {
          if (nextResult === "throw") throw new Error("boom");
          return nextResult;
        }),
      }));

      const { POST } = await import("@/app/api/campaigns/bookmark-message/route");
      const makeReq = (k: string) =>
        new NextRequest("http://localhost/api/campaigns/bookmark-message", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": k },
          body: JSON.stringify({ adId: "11111111-1111-4111-8111-111111111111", message: "Hi" }),
        });

      for (const [status, key] of [
        [400, "idem-key-400"],
        [404, "idem-key-404"],
        [500, "idem-key-500"],
      ] as const) {
        nextResult = { success: false, status, error: `err-${status}` };
        const res = await POST(makeReq(key));
        expect(res.status).toBe(status);
        expect(delCalls).toContain(`idempotency:bookmark_msg:adv@paayh.com:${key}`);
      }

      nextResult = "throw";
      const resThrow = await POST(makeReq("idem-key-throw"));
      expect(resThrow.status).toBe(500);
      expect(delCalls).toContain("idempotency:bookmark_msg:adv@paayh.com:idem-key-throw");

      delCalls.length = 0;
      nextResult = { success: true };
      const resOk = await POST(makeReq("idem-key-ok"));
      expect(resOk.status).toBe(200);
      expect(delCalls).toHaveLength(0);
    });

    it("poll/vote releases idemRedisKey on pre-commit 404/400/throw, never after persistence starts", async () => {
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const email = "voter@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);
      const delCalls: string[] = [];
      const store = new Map<string, string>();
      let dbAd: Record<string, unknown> | null = null;
      let rpcThrows = false;

      vi.doUnmock("@/lib/security/kinematicsEvaluator");
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({ evaluateKinematics: () => ({ isHuman: true }) }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async (k: string, v: string) => {
            store.set(k, v);
            return "OK";
          }),
          del: vi.fn(async (k: string) => {
            store.delete(k);
            delCalls.push(k);
            return 1;
          }),
          eval: vi.fn(async (lua: string, _n: number, key: string, owner: string) => {
            if (lua.includes("GET") && store.get(key) === String(owner)) {
              store.delete(key);
              delCalls.push(key);
              return 1;
            }
            return [1, 1];
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map(),
        l1SharedCampaignsPool: new Map(),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdPollVote: vi.fn(async () => true),
        recordCoalescedAdSeen: vi.fn(async () => 1),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: dbAd, error: null })),
          })),
          rpc: vi.fn(async () => {
            if (rpcThrows) throw new Error("post-commit crash");
            return { data: { success: true, already_voted: false, option_index: 0, counts: [1, 0], total_votes: 1 }, error: null };
          }),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/poll/vote/route");
      const makeReq = (k: string, optIdx = 0) =>
        new NextRequest("http://localhost/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": k },
          body: JSON.stringify({ adId, optionIndex: optIdx, token, servedAt, accessibleTrigger: "keyboard" }),
        });

      // 404 (missing ad) -> releases idemRedisKey
      dbAd = null;
      const r404 = await POST(makeReq("poll-idem-404"));
      expect(r404.status).toBe(404);
      expect(delCalls).toContain(`idempotency:poll_vote:${email}:poll-idem-404`);

      // 400 (no poll) -> releases idemRedisKey
      dbAd = { id: adId, user_email: "owner@paayh.com", is_paused: false, poll_options: [] };
      const r400 = await POST(makeReq("poll-idem-400"));
      expect(r400.status).toBe(400);
      expect(delCalls).toContain(`idempotency:poll_vote:${email}:poll-idem-400`);

      // 400 (owner) -> releases idemRedisKey
      dbAd = { id: adId, user_email: email, is_paused: false, poll_options: ["A", "B"] };
      const rOwner = await POST(makeReq("poll-idem-owner"));
      expect(rOwner.status).toBe(400);
      expect(delCalls).toContain(`idempotency:poll_vote:${email}:poll-idem-owner`);

      // Post-persistence throw -> MUST NOT release idemRedisKey (use distinct adId to avoid l1AdDetailsCache hit from owner test)
      delCalls.length = 0;
      const adIdThrow = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const tokenThrow = signSha256(`${adIdThrow}:${email}:${servedAt}`);
      dbAd = { id: adIdThrow, user_email: "owner@paayh.com", is_paused: false, poll_options: ["A", "B"] };
      rpcThrows = true;
      const rAfter = await POST(
        new NextRequest("http://localhost/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": "poll-idem-after" },
          body: JSON.stringify({ adId: adIdThrow, optionIndex: 0, token: tokenThrow, servedAt, accessibleTrigger: "keyboard" }),
        })
      );
      expect(rAfter.status).toBe(500);
      expect(delCalls).not.toContain(`idempotency:poll_vote:${email}:poll-idem-after`);
    });
  });

  describe("3. Edge bookmarks.ts checks plan.isExpiredPlatformPost on sendToken fast-path", () => {
    it("rejects expired platform posts with 400 CAMPAIGN_EXPIRED", async () => {
      const adId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const selectedCols: string[] = [];
      const edgeBookmarks = loadEdgeModule("supabase/functions/campaigns-action/bookmarks.ts", {
        moduleExports: {
          "../_shared/cors.ts": { jsonResponse: makeJson, errorResponse: makeError },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
            upstashPipeline: vi.fn(async () => [{ result: ["0"] }]),
          },
          "../_shared/bookmarkRestrictionGuard.ts": {
            getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false, permanent: false })),
          },
          "../_shared/bookmarkSendToken.ts": {
            verifyBookmarkSendTokenEdge: vi.fn(async () => ({ valid: true, recipientCount: 5 })),
          },
          "../_shared/bookmarkCostGuard.ts": {
            coalesceEdgeRequest: async (_k: string, fn: () => Promise<unknown>) => fn(),
            deleteEdgeL1Summary: vi.fn(),
            getEdgeL1MessageCooldown: () => null,
            getEdgeL1Summary: () => null,
            isEdgeDbCircuitOpen: () => false,
            isEdgeUpstashConfigured: () => true,
            markEdgeLastViewedFallbackWritten: vi.fn(),
            recordEdgeDbFailure: vi.fn(),
            recordEdgeDbSuccess: vi.fn(),
            setEdgeL1MessageCooldown: vi.fn(),
            setEdgeL1Summary: vi.fn(),
            shouldThrottleEdgeLastViewedFallback: () => false,
            tryAcquireEdgeDbSlot: () => () => {},
          },
          "./feedProfiles.ts": {
            hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
            sanitizeEdgePublicFeedItems: (items: unknown[]) => items,
            signEarnTokenEdge: vi.fn(async () => "tok"),
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, isExpiredPlatformPost: true }),
          },
        },
      });

      const sb = {
        from: () => ({
          select: (cols: string) => {
            selectedCols.push(cols);
            return {
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: adId,
                    user_email: "adv@paayh.com",
                    is_admin_post: true,
                    post_style: "standard",
                    cost_per_impression: 0,
                    created_at: new Date(Date.now() - 40 * 86_400_000).toISOString(),
                    completed_at: null,
                    is_paused: false,
                    impressions: 0,
                    impression_count: 0,
                    campaign_days: 7,
                    last_bookmark_message_at: null,
                    bookmark_count: 10,
                  },
                  error: null,
                }),
              }),
            };
          },
        }),
      };

      const res = await (edgeBookmarks.handleSendBookmarkMessage as any)(sb, "adv@paayh.com", {
        adId,
        message: "Still available",
        sendToken: "v2.fake",
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("CAMPAIGN_EXPIRED");
      expect(selectedCols[0]).toContain("is_admin_post");
      expect(selectedCols[0]).toContain("campaign_days");
    });
  });

  describe("4. sendToken strict prod requires BOOKMARK_SEND_TOKEN_SECRET and rejects legacy v1 unless opted in", () => {
    it("Web sendToken refuses EARN_TOKEN_SECRET fallback and legacy v1 in strict production", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;
      delete process.env.BOOKMARK_SEND_TOKEN_SECRET;
      process.env.EARN_TOKEN_SECRET = TEST_EARN_SECRET;

      const { signBookmarkSendToken, verifyBookmarkSendToken } = await import("@/lib/bookmarks/sendToken");
      const adId = "11111111-1111-4111-8111-111111111111";
      expect(signBookmarkSendToken(adId, "adv@paayh.com", 5)).toBeNull();

      process.env.BOOKMARK_SEND_TOKEN_SECRET = TEST_BM_SECRET;
      const v2 = signBookmarkSendToken(adId, "adv@paayh.com", 5);
      expect(v2).toMatch(/^v2\./);
      expect(verifyBookmarkSendToken(v2, adId, "adv@paayh.com").valid).toBe(true);

      const expSec = Math.floor(Date.now() / 1000) + 600;
      const v1Sig = signSha256(`bm_send:v1:${adId}:adv@paayh.com:5:${expSec}`, TEST_BM_SECRET);
      const v1 = `v1.${expSec}.5.${v1Sig}`;
      expect(verifyBookmarkSendToken(v1, adId, "adv@paayh.com").valid).toBe(false);

      process.env.ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1 = "true";
      expect(verifyBookmarkSendToken(v1, adId, "adv@paayh.com").valid).toBe(true);
    });

    it("Edge bookmarkSendToken refuses EARN_TOKEN_SECRET fallback and legacy v1 in strict production", async () => {
      const adId = "11111111-1111-4111-8111-111111111111";
      const prodMissingBm = loadEdgeModule("supabase/functions/_shared/bookmarkSendToken.ts", {
        env: { DENO_ENV: "production", BOOKMARK_SEND_TOKEN_SECRET: "", EARN_TOKEN_SECRET: TEST_EARN_SECRET },
      }) as { signBookmarkSendTokenEdge: (id: string, e: string, c: number) => Promise<string | null> };
      expect(await prodMissingBm.signBookmarkSendTokenEdge(adId, "adv@paayh.com", 5)).toBeNull();

      const prodWithBm = loadEdgeModule("supabase/functions/_shared/bookmarkSendToken.ts", {
        env: { DENO_ENV: "production", BOOKMARK_SEND_TOKEN_SECRET: TEST_BM_SECRET },
      }) as {
        signBookmarkSendTokenEdge: (id: string, e: string, c: number) => Promise<string | null>;
        verifyBookmarkSendTokenEdge: (t: unknown, id: string, e: string) => Promise<{ valid: boolean }>;
      };
      const v2 = await prodWithBm.signBookmarkSendTokenEdge(adId, "adv@paayh.com", 5);
      expect(await prodWithBm.verifyBookmarkSendTokenEdge(v2, adId, "adv@paayh.com")).toMatchObject({ valid: true });

      const expSec = Math.floor(Date.now() / 1000) + 600;
      const v1 = `v1.${expSec}.5.${signSha256(`bm_send:v1:${adId}:adv@paayh.com:5:${expSec}`, TEST_BM_SECRET)}`;
      expect(await prodWithBm.verifyBookmarkSendTokenEdge(v1, adId, "adv@paayh.com")).toEqual({
        valid: false,
        recipientCount: 0,
      });

      const prodOptInV1 = loadEdgeModule("supabase/functions/_shared/bookmarkSendToken.ts", {
        env: {
          DENO_ENV: "production",
          BOOKMARK_SEND_TOKEN_SECRET: TEST_BM_SECRET,
          ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1: "true",
        },
      }) as { verifyBookmarkSendTokenEdge: (t: unknown, id: string, e: string) => Promise<{ valid: boolean }> };
      expect(await prodOptInV1.verifyBookmarkSendTokenEdge(v1, adId, "adv@paayh.com")).toMatchObject({ valid: true });
    });
  });

  describe("5. Accessible triggers preserve bot defenses across Web & Edge click and poll/vote", () => {
    it("Web click accepts valid accessibleTrigger once per token+channel, rejects empty {}, isTrusted:false, bad telemetry, and replay", async () => {
      const adId = "22222222-2222-4222-8222-222222222222";
      const email = "a11y@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);
      const seenKeys = new Set<string>();
      const counters = new Map<string, number>();
      const fraudSpy = vi.fn(async () => {});

      vi.doUnmock("@/lib/security/kinematicsEvaluator");
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: fraudSpy }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) =>
            k === `ad:detail:${adId}`
              ? JSON.stringify({
                  id: adId,
                  ad_type: "business",
                  user_email: "owner@paayh.com",
                  is_paused: false,
                  completed_at: null,
                  cost_per_impression: 25,
                  impressions: 500,
                  impression_count: 1,
                })
              : null
          ),
          set: vi.fn(async (k: string, _v: string, ...args: string[]) => {
            if (args.includes("NX")) {
              if (seenKeys.has(k)) return null;
              seenKeys.add(k);
            }
            return "OK";
          }),
          del: vi.fn(async (k: string) => {
            seenKeys.delete(k);
            return 1;
          }),
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => "0"),
          eval: vi.fn(async (_lua: string, _n: number, key: string, _ttl: number, limit?: number) => {
            if (typeof limit === "number") {
              const next = (counters.get(key) || 0) + 1;
              if (next > limit) return [0, next - 1];
              counters.set(key, next);
              return [1, next];
            }
            seenKeys.delete(key);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 2),
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({ clicksCount: 5, isMonetized: false, atwTier: "ATW1" })),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          })),
          rpc: vi.fn(async () => ({ data: { allowed: true }, error: null })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/click/route");
      const req = (body: Record<string, unknown>) =>
        new NextRequest("http://localhost/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      // Empty {} without accessibleTrigger -> STILL 403 FRAUD_INTERCEPTED
      expect((await POST(req({ adId, clickType: "website", token, servedAt }))).status).toBe(403);
      // isTrusted: false with accessibleTrigger -> 403 FRAUD_INTERCEPTED
      expect((await POST(req({ adId, clickType: "website", token, servedAt, accessibleTrigger: "assistive_tech", isTrusted: false }))).status).toBe(403);
      // Bad non-empty telemetry with accessibleTrigger -> 403 FRAUD_INTERCEPTED
      expect((await POST(req({ adId, clickType: "website", token, servedAt, accessibleTrigger: "assistive_tech", telemetry: [{ x: 1, y: 2, t: 0 }] }))).status).toBe(403);
      // Invalid accessibleTrigger value -> 403 FRAUD_INTERCEPTED
      expect((await POST(req({ adId, clickType: "website", token, servedAt, accessibleTrigger: "bot_bypass" }))).status).toBe(403);
      expect(fraudSpy).toHaveBeenCalledTimes(4);

      // Valid accessibleTrigger -> 200
      const okRes = await POST(req({ adId, clickType: "website", token, servedAt, accessibleTrigger: "assistive_tech" }));
      expect(okRes.status).toBe(200);

      // Replay with same token + channel after 15s l1ClickLocks expires -> 403 FRAUD_INTERCEPTED via used:accessible:*
      vi.useFakeTimers();
      vi.setSystemTime(servedAt + 16_000);
      seenKeys.delete(`lock:click:${email}:${adId}:website`);
      const replayRes = await POST(req({ adId, clickType: "website", token, servedAt, accessibleTrigger: "assistive_tech" }));
      vi.useRealTimers();
      expect(replayRes.status).toBe(403);
      expect((await replayRes.json()).code).toBe("FRAUD_INTERCEPTED");
      expect(fraudSpy).toHaveBeenCalledTimes(5);
    });

    it("Edge handleRecordClick enforces accessibleTrigger single-use replay & 6/min rate limit", async () => {
      const seenKeys = new Set<string>();
      const counters = new Map<string, number>();
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          if (cmd[0] === "SET" && cmd[5] === "NX") {
            const k = String(cmd[1]);
            if (seenKeys.has(k)) return { result: null };
            seenKeys.add(k);
            return { result: "OK" };
          }
          if (cmd[0] === "EVAL" && String(cmd[3]).startsWith("rl:accessible:")) {
            const k = String(cmd[3]);
            const limit = Number(cmd[5]);
            const next = (counters.get(k) || 0) + 1;
            if (next > limit) return { result: [0, next - 1] };
            counters.set(k, next);
            return { result: [1, next] };
          }
          if (cmd[0] === "HGET") return { result: "0" };
          return { result: "OK" };
        })
      );
      const rpc = vi.fn(async () => ({ data: null, error: null }));
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 29, retryAfter: 0 })),
            upstashPipeline: pipe,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: vi.fn(async () => ({ allowed: true })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(async () => 1),
            evictExhaustedAdCachesEdge: vi.fn(),
            finalizeSeenUserProgress: vi.fn(async () => makeJson({ success: true })),
            handleRecordHighlightImpression: vi.fn(),
            releaseCampaignBudgetSlotEdge: vi.fn(),
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: false, exhausted: false })),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "duplicate"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: "tok-a11y-edge",
              nowMs: Date.now(),
              tokenScope: "feed",
            })),
          },
        },
      }) as { handleRecordClick: (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };

      const sb = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: "ad-e1",
                  ad_type: "business",
                  user_email: "owner@paayh.com",
                  is_paused: false,
                  completed_at: null,
                  cost_per_impression: 20,
                  impressions: 100,
                  impression_count: 1,
                },
                error: null,
              }),
            }),
          }),
        }),
        rpc,
      };

      const r1 = await mod.handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-e1",
        clickType: "website",
        accessibleTrigger: "assistive_tech",
      });
      expect(r1.status).toBe(200);

      const rReplay = await mod.handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-e1",
        clickType: "website",
        accessibleTrigger: "assistive_tech",
      });
      expect(rReplay.status).toBe(403);
      expect((await rReplay.json()).code).toBe("FRAUD_INTERCEPTED");

      // Exhaust 6/min across distinct channels -> 429 ACCESSIBLE_RATE_LIMITED
      const channels = ["phone", "whatsapp", "email", "ios", "android", "share"];
      let lastStatus = 0;
      for (const ch of channels) {
        const rr = await mod.handleRecordClick(sb, "u@paayh.com", {
          adId: "ad-e1",
          clickType: ch,
          accessibleTrigger: "keyboard",
        });
        lastStatus = rr.status;
      }
      expect(lastStatus).toBe(429);
    });

    it("Web poll/vote releases idemRedisKey on cached alreadyVoted hit, enforces accessibleTrigger replay & 6/min rate limit, and rejects isTrusted:false", async () => {
      const adId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const email = "poll-a11y@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);
      const store = new Map<string, string>();
      const counters = new Map<string, number>();
      const fraudSpy = vi.fn(async () => {});
      let redisVoted: string | null = null;

      vi.doUnmock("@/lib/security/kinematicsEvaluator");
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: fraudSpy }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => {
            if (k === `poll:voted:${adId}:${email}`) return redisVoted;
            return null;
          }),
          set: vi.fn(async (k: string, v: string, ...args: string[]) => {
            if (args.includes("NX")) {
              if (store.has(k)) return null;
            }
            store.set(k, v);
            return "OK";
          }),
          del: vi.fn(async (k: string) => {
            store.delete(k);
            return 1;
          }),
          eval: vi.fn(async (lua: string, _n: number, key: string, arg1: string | number, limit?: number) => {
            if (typeof limit === "number") {
              const next = (counters.get(key) || 0) + 1;
              if (next > limit) return [0, next - 1];
              counters.set(key, next);
              return [1, next];
            }
            if (lua.includes("GET") && store.get(key) === String(arg1)) {
              store.delete(key);
              return 1;
            }
            return 0;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map(),
        l1SharedCampaignsPool: new Map(),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdPollVote: vi.fn(async () => true),
        recordCoalescedAdSeen: vi.fn(async () => 1),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: { id: adId, user_email: "owner@paayh.com", is_paused: false, poll_options: ["Yes", "No"] },
              error: null,
            })),
          })),
          rpc: vi.fn(async () => ({
            data: { success: true, already_voted: false, option_index: 0, counts: [1, 0], total_votes: 1 },
            error: null,
          })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/poll/vote/route");
      const send = (body: Record<string, unknown>, idem?: string) =>
        POST(
          new NextRequest("http://localhost/api/campaigns/poll/vote", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(idem ? { "x-idempotency-key": idem } : {}) },
            body: JSON.stringify(body),
          })
        );

      // isTrusted: false with accessibleTrigger -> 403 FRAUD_INTERCEPTED
      expect((await send({ adId, optionIndex: 0, token, servedAt, accessibleTrigger: "assistive_tech", isTrusted: false })).status).toBe(403);
      // Malformed/non-empty telemetry with accessibleTrigger -> 403 FRAUD_INTERCEPTED
      expect((await send({ adId, optionIndex: 0, token, servedAt, accessibleTrigger: "keyboard", telemetry: [{ x: 1, y: 2, t: 0 }] })).status).toBe(403);

      // Cached alreadyVoted short-circuit releases idemRedisKey & accessibleTrigger lock
      redisVoted = "1";
      const dupRes = await send({ adId, optionIndex: 0, token, servedAt, accessibleTrigger: "assistive_tech" }, "poll-cached-dup");
      expect(dupRes.status).toBe(200);
      expect((await dupRes.json()).alreadyVoted).toBe(true);
      expect(store.has(`idempotency:poll_vote:${email}:poll-cached-dup`)).toBe(false);
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      expect(store.has(`used:accessible:${email}:${tokenHash}:poll`)).toBe(false);

      // Fresh vote accepts once, replay returns 403 FRAUD_INTERCEPTED, and 7th distinct token hits 429
      redisVoted = null;
      expect((await send({ adId, optionIndex: 0, token, servedAt, accessibleTrigger: "keyboard" }, "poll-ok-1")).status).toBe(200);
      expect((await send({ adId, optionIndex: 0, token, servedAt, accessibleTrigger: "keyboard" }, "poll-replay-1")).status).toBe(403);

      counters.set(`rl:accessible:m:${email}`, 6);
      const servedAt2 = servedAt + 1;
      const token2 = signSha256(`${adId}:${email}:${servedAt2}`);
      const rlRes = await send({ adId, optionIndex: 0, token: token2, servedAt: servedAt2, accessibleTrigger: "keyboard" });
      expect(rlRes.status).toBe(429);
      expect((await rlRes.json()).code).toBe("ACCESSIBLE_RATE_LIMITED");
    });

    it("bookmark-message owner-checked Lua release never deletes another request's lock", async () => {
      const store = new Map<string, string>();
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async (k: string, v: string) => {
            store.set(k, v);
            return "OK";
          }),
          eval: vi.fn(async (lua: string, _n: number, key: string, owner: string) => {
            if (lua.includes("GET") && store.get(key) === owner) {
              store.delete(key);
              return 1;
            }
            return 0;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        sendBookmarkSalesMessage: vi.fn(async () => {
          // Simulate lock expiring and another request taking ownership before failure returns
          store.set("idempotency:bookmark_msg:adv@paayh.com:idem-owner-check", "other-request-owner");
          return { success: false, status: 400, error: "bad" };
        }),
      }));

      const { POST } = await import("@/app/api/campaigns/bookmark-message/route");
      const res = await POST(
        new NextRequest("http://localhost/api/campaigns/bookmark-message", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": "idem-owner-check" },
          body: JSON.stringify({ adId: "11111111-1111-4111-8111-111111111111", message: "Hi" }),
        })
      );
      expect(res.status).toBe(400);
      expect(store.get("idempotency:bookmark_msg:adv@paayh.com:idem-owner-check")).toBe("other-request-owner");
    });

    it("Edge handleVotePoll releases accessibleTrigger lock on lookup throw and alreadyVoted", async () => {
      const store = new Map<string, string>();
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          if (cmd[0] === "SET" && cmd[5] === "NX") {
            const k = String(cmd[1]);
            if (store.has(k)) return { result: null };
            store.set(k, String(cmd[2]));
            return { result: "OK" };
          }
          if (cmd[0] === "EVAL" && String(cmd[1]).includes('redis.call("GET", KEYS[1]) == ARGV[1]')) {
            const k = String(cmd[3]);
            if (store.get(k) === String(cmd[4])) {
              store.delete(k);
              return { result: 1 };
            }
            return { result: 0 };
          }
          if (cmd[0] === "EVAL") return { result: [1, 1] };
          return { result: "OK" };
        })
      );
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1" }) },
          "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
            upstashPipeline: pipe,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(async () => 1),
            evictExhaustedAdCachesEdge: vi.fn(),
            getFeedSigningCandidateSecrets: () => [TEST_EARN_SECRET],
            releaseCampaignBudgetSlotEdge: vi.fn(),
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: false, exhausted: false })),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "ok"),
          },
        },
      }) as { handleVotePoll: (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };

      const adId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const email = "ep@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);

      const throwingSb = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                throw new Error("db crash");
              },
            }),
          }),
        }),
      };
      await expect(
        mod.handleVotePoll(throwingSb, email, { adId, optionIndex: 0, token, servedAt, accessibleTrigger: "assistive_tech" })
      ).rejects.toThrow("db crash");
      expect([...store.keys()].filter((k) => k.startsWith("used:accessible:"))).toHaveLength(0);

      const dupSb = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: adId, user_email: "owner@paayh.com", is_paused: false, poll_options: ["A", "B"] },
                error: null,
              }),
            }),
          }),
        }),
        rpc: vi.fn(async () => ({ data: { success: true, already_voted: true, option_index: 0, counts: [1, 0], total_votes: 1 }, error: null })),
      };
      const dupRes = await mod.handleVotePoll(dupSb, email, { adId, optionIndex: 0, token, servedAt, accessibleTrigger: "keyboard" });
      expect(dupRes.status).toBe(200);
      expect([...store.keys()].filter((k) => k.startsWith("used:accessible:"))).toHaveLength(0);
    });
  });
});
