import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";
import { NextRequest } from "next/server";

const TEST_EMAIL = "viral.user@example.com";
const TEST_UUID = "11111111-2222-4333-8444-555555555555";
const TEST_AD_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TEST_NOTIF_ID = "99999999-8888-4777-8666-555555555555";

const mockResolveUserId = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => TEST_UUID);
const mockPrimeUserId = vi.fn<(...args: unknown[]) => void>();
const mockCheckRateLimit = vi.fn<(...args: unknown[]) => Promise<{ allowed: boolean; response: Response | null }>>(async () => ({ allowed: true, response: null }));
const mockGetAuthenticatedEmail = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => TEST_EMAIL);
const mockGetCachedProfile = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null);
const mockGetCachedUserCampaigns = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null);
const mockSetCachedUserCampaigns = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});

vi.mock("@/lib/auth/userIdResolver", () => ({
  resolveUserIdByEmail: (...args: unknown[]) => mockResolveUserId(...args),
  primeUserIdCache: (...args: unknown[]) => mockPrimeUserId(...args),
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: (...args: unknown[]) => mockGetAuthenticatedEmail(...args),
  getAuthenticatedEmailWithBlockInfo: async () => ({ email: TEST_EMAIL, blocked: null }),
  isEmailDeactivated: async () => false,
  isAdminEmail: () => false,
}));

vi.mock("@/lib/edgeRateLimit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}));

vi.mock("@/lib/utils/cache", () => ({
  getCachedProfile: (...args: unknown[]) => mockGetCachedProfile(...args),
  getCachedUserCampaigns: (...args: unknown[]) => mockGetCachedUserCampaigns(...args),
  setCachedUserCampaigns: (...args: unknown[]) => mockSetCachedUserCampaigns(...args),
  invalidateCachedProfile: async () => {},
  invalidateCachedUserCampaigns: async () => {},
  registerL1FeedEvictionHandler: () => {},
  evictAdFromL1FeedCaches: () => {},
}));

vi.mock("@/lib/redis", () => ({
  default: {
    get: async () => null,
    set: async () => "OK",
    del: async () => 1,
    incr: async () => 1,
    hget: async () => null,
    hset: async () => 1,
    hsetnx: async () => 1,
    sadd: async () => 1,
    expire: async () => 1,
    exists: async () => 0,
    mget: async () => [],
    eval: async () => null,
    pipeline: () => {
      const p: any = {
        get: () => p,
        set: () => p,
        del: () => p,
        hset: () => p,
        hsetnx: () => p,
        sadd: () => p,
        expire: () => p,
        exists: () => p,
        smismember: () => p,
        sismember: () => p,
        exec: async () => [],
      };
      return p;
    },
  },
  isRedisReady: () => false,
}));

interface RecordedOp {
  table: string;
  op: "select" | "insert" | "upsert" | "update" | "delete" | "rpc";
  filters: Array<{ method: string; args: unknown[] }>;
  payload?: unknown;
  options?: unknown;
}

const recordedOps: RecordedOp[] = [];
let mockDbResponder: (op: RecordedOp) => { data?: unknown; error?: unknown; count?: number } = () => ({
  data: [],
  error: null,
  count: 0,
});

function createMockSupabase() {
  return {
    rpc: async (name: string, params: unknown) => {
      const rec: RecordedOp = { table: name, op: "rpc", filters: [], payload: params };
      recordedOps.push(rec);
      return mockDbResponder(rec);
    },
    from: (table: string) => {
      const rec: RecordedOp = { table, op: "select", filters: [] };
      const builder: any = {
        select: (...args: unknown[]) => {
          if (rec.op === "select") rec.filters.push({ method: "select", args });
          return builder;
        },
        insert: (payload: unknown, options?: unknown) => {
          rec.op = "insert";
          rec.payload = payload;
          rec.options = options;
          return builder;
        },
        upsert: (payload: unknown, options?: unknown) => {
          rec.op = "upsert";
          rec.payload = payload;
          rec.options = options;
          return builder;
        },
        update: (payload: unknown) => {
          rec.op = "update";
          rec.payload = payload;
          return builder;
        },
        delete: () => {
          rec.op = "delete";
          return builder;
        },
        eq: (col: string, val: unknown) => {
          rec.filters.push({ method: "eq", args: [col, val] });
          return builder;
        },
        neq: (col: string, val: unknown) => {
          rec.filters.push({ method: "neq", args: [col, val] });
          return builder;
        },
        not: (...args: unknown[]) => {
          rec.filters.push({ method: "not", args });
          return builder;
        },
        in: (col: string, vals: unknown) => {
          rec.filters.push({ method: "in", args: [col, vals] });
          return builder;
        },
        is: (col: string, val: unknown) => {
          rec.filters.push({ method: "is", args: [col, val] });
          return builder;
        },
        gte: (...args: unknown[]) => {
          rec.filters.push({ method: "gte", args });
          return builder;
        },
        lt: (...args: unknown[]) => {
          rec.filters.push({ method: "lt", args });
          return builder;
        },
        or: (...args: unknown[]) => {
          rec.filters.push({ method: "or", args });
          return builder;
        },
        order: (...args: unknown[]) => {
          rec.filters.push({ method: "order", args });
          return builder;
        },
        limit: (...args: unknown[]) => {
          rec.filters.push({ method: "limit", args });
          return builder;
        },
        maybeSingle: async () => {
          recordedOps.push(rec);
          return mockDbResponder(rec);
        },
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
          recordedOps.push(rec);
          return Promise.resolve(mockDbResponder(rec)).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

const mockSupabase = createMockSupabase();

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockSupabase,
  supabaseAdmin: mockSupabase,
  supabaseReadOnly: mockSupabase,
}));

vi.mock("@/lib/notifications/notificationCache", () => ({
  getL1UserNotifWithEtag: () => null,
  setL1UserNotif: () => 'W/"etag"',
  getL1PrivateUserNotif: () => null,
  setL1PrivateUserNotif: () => {},
  invalidateL1PrivateUserNotif: () => {},
  invalidateUserNotificationCaches: async () => {},
  getUserNotifCacheKey: (e: string) => `notif:${e}`,
  getUserPrivateNotifCacheKey: (e: string) => `notif:priv:${e}`,
  getUserNotifVersionKey: (e: string) => `notif:ver:${e}`,
  computeWeakEtag: () => 'W/"etag"',
  isIfNoneMatchHit: () => false,
  GLOBAL_ANN_CACHE_KEY: "ann:global",
  GLOBAL_ANN_VER_KEY: "ann:global:ver",
  getL1GlobalAnnouncements: () => [],
  setL1GlobalAnnouncements: () => {},
}));

vi.mock("@/lib/targeting/behavioralSegments", () => ({
  getUserBehavioralSnapshot: async () => null,
  matchesBehavioralTargeting: () => true,
}));

vi.mock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
  getBookmarkRestrictionStatus: async () => ({ restricted: false }),
}));

vi.mock("@/lib/bookmarks/bookmarkBuffers", () => ({
  bufferAdBookmarkCountDelta: async () => true,
  getBufferedBookmarkLastViewed: async () => null,
  bufferUserBookmarkLastViewed: async () => true,
  getPendingBookmarkMessagesByAdIds: async () => new Map(),
}));

vi.mock("@/lib/feed/publisherProfiles", () => ({
  hydratePublisherProfiles: async () => {},
  sanitizePublicFeedItems: (items: unknown[]) => ({ items, profiles: {} }),
  isPublisherAccountBlocked: () => false,
}));

vi.mock("@/lib/feed/pollVoteCache", () => ({
  hydrateFeedPollAndStyleMetadata: async (_db: unknown, items: unknown[]) => items,
}));

vi.mock("@/lib/targeting/tokensAndGeo", () => ({
  signAdImpressionToken: () => "tok",
}));

vi.mock("@/lib/bookmarks/pitchService", () => ({
  getPitchStateMapForBuyer: async () => new Map(),
}));

vi.mock("@/lib/ads/campaignAnalytics", () => ({
  buildCampaignAnalyticsPayload: async () => ({
    analyticsSeries: [],
    analyticsSummary: {},
    adAnalyticsMap: {},
  }),
  fetchCampaignAnalyticsSnapshot: async () => ({
    dates: [],
    windowStartDate: "2026-01-01",
    clickhouseDeliveryCounts: {},
    dailyRows: [],
  }),
  buildCampaignAnalyticsFromSnapshot: () => ({
    analyticsSeries: [],
    analyticsSummary: {},
    adAnalyticsMap: {},
  }),
}));

vi.mock("@/lib/bookmarks/sendToken", () => ({
  signBookmarkSendToken: () => null,
}));

vi.mock("@/lib/impressionBuffer", () => ({
  overlayPendingCampaignMetrics: async (a: unknown[]) => a,
  overlayPendingHighlightMetrics: async (a: unknown[]) => a,
  getPendingImpressionDeltas: async () => ({}),
  getPendingClickDeltas: async () => ({}),
  bufferAdImpression: async () => {},
  recordCoalescedAdSeen: async () => 1,
}));

vi.mock("@/lib/services/cleanupService", () => ({
  cleanupExpiredApprovedCampaigns: async () => {},
}));

vi.mock("@/lib/services/cronOrchestrator", () => ({
  triggerSelfHealingJobsIfDue: async () => {},
}));

vi.mock("@/lib/affiliateEngine", () => ({
  creditAffiliatePlatformShare: async () => {},
}));

vi.mock("@/lib/notifications/milestoneNotifications", () => ({
  checkAndNotifyClickAndAtwMilestones: async () => null,
}));

vi.mock("@/lib/ads/retargetCohort", () => ({
  evaluateFreshCohortEnrollment: () => ({ allowed: true }),
  loadReservedSlotsByAdIds: async () => ({}),
}));

function hasEqFilter(op: RecordedOp, col: string, val: unknown): boolean {
  return op.filters.some((f) => f.method === "eq" && f.args[0] === col && f.args[1] === val);
}

function hasEqCol(op: RecordedOp, col: string): boolean {
  return op.filters.some((f) => f.method === "eq" && f.args[0] === col);
}

function loadEdgeModule(relPath: string, stubs: Record<string, unknown>) {
  const fullPath = path.join(process.cwd(), relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  });
  const errors = (transpiled.diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error
  );
  if (errors.length > 0) {
    const msgs = errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n");
    throw new Error(`Strict transpile errors in ${relPath}:\n${msgs}`);
  }
  const mod = { exports: {} as Record<string, any> };
  const fakeRequire = (id: string) => {
    if (id in stubs) return stubs[id];
    if (
      id === "../_shared/bufferShards.ts" ||
      id === "../_shared/completedAdSnapshot.ts" ||
      id === "../_shared/moderation.ts"
    ) {
      return loadEdgeModule(path.posix.join("supabase/functions/_shared", path.posix.basename(id)), {});
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, id);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected require('${id}') while loading ${relPath}`);
  };
  const fn = new Function("require", "exports", "module", transpiled.outputText);
  fn(fakeRequire, mod.exports, mod);
  return mod.exports;
}

describe("Phase 3.2 — Hot-Path UUID user_id Cutover & Dual-Write Parity", () => {
  beforeEach(() => {
    recordedOps.length = 0;
    mockResolveUserId.mockReset();
    mockResolveUserId.mockResolvedValue(TEST_UUID);
    mockPrimeUserId.mockReset();
    mockGetCachedProfile.mockReset();
    mockGetCachedProfile.mockResolvedValue(null);
    mockGetCachedUserCampaigns.mockReset();
    mockGetCachedUserCampaigns.mockResolvedValue(null);
    mockDbResponder = () => ({ data: [], error: null, count: 0 });
  });

  describe("Strict TypeScript compilation of all modified Edge modules", () => {
    const edgeFiles = [
      "supabase/functions/user-action/notificationsStatement.ts",
      "supabase/functions/user-action/syncState.ts",
      "supabase/functions/campaigns-action/bookmarks.ts",
      "supabase/functions/campaigns-action/feedAds.ts",
      "supabase/functions/campaigns-action/engagementSeenClick.ts",
      "supabase/functions/campaigns-action/engagementHelpers.ts",
      "supabase/functions/campaigns-action/engagementPollVote.ts",
      "supabase/functions/earn-payout/engagementActions.ts",
      "supabase/functions/earn-payout/claimFallback.ts",
      "supabase/functions/earn-payout/claimProcessor.ts",
      "supabase/functions/campaigns-action/manageBoostAndList.ts",
      "supabase/functions/user-action/sessionHistory.ts",
      "supabase/functions/user-action/monetizeAnalytics.ts",
    ];

    it.each(edgeFiles)("transpiles cleanly with strict: true — %s", (relPath) => {
      const fullPath = path.join(process.cwd(), relPath);
      const source = fs.readFileSync(fullPath, "utf8");
      const out = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          strict: true,
        },
        reportDiagnostics: true,
      });
      const errs = (out.diagnostics ?? []).filter(
        (d) => d.category === ts.DiagnosticCategory.Error
      );
      expect(errs).toEqual([]);
    });
  });

  describe("Web: notifications", () => {
    it("uses user_id on GET/POST/DELETE when resolver returns UUID and primes cache from users.id", async () => {
      const { GET, POST, DELETE } = await import("@/app/api/notifications/route");
      mockDbResponder = (op) => {
        if (op.table === "users") {
          return { data: { id: TEST_UUID, created_at: "2026-01-01T00:00:00Z", monetized: "true" }, error: null };
        }
        if (op.table === "notifications" && op.op === "select") {
          return { data: [{ id: TEST_NOTIF_ID, user_email: TEST_EMAIL, title: "T", message: "M", read: false, created_at: new Date().toISOString() }], error: null };
        }
        return { data: [], error: null };
      };

      const getRes = await GET(new NextRequest("http://localhost/api/notifications"));
      expect(getRes.status).toBe(200);
      expect(mockPrimeUserId).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
      const notifGet = recordedOps.find((o) => o.table === "notifications" && o.op === "select")!;
      expect(hasEqFilter(notifGet, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(notifGet, "user_email")).toBe(false);

      recordedOps.length = 0;
      await POST(
        new NextRequest("http://localhost/api/notifications", {
          method: "POST",
          body: JSON.stringify({ notificationId: TEST_NOTIF_ID }),
        })
      );
      const notifPost = recordedOps.find((o) => o.table === "notifications" && o.op === "update")!;
      expect(hasEqFilter(notifPost, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(notifPost, "user_email")).toBe(false);

      recordedOps.length = 0;
      await DELETE(
        new NextRequest("http://localhost/api/notifications", {
          method: "DELETE",
          body: JSON.stringify({ notificationIds: [TEST_NOTIF_ID] }),
        })
      );
      const notifDel = recordedOps.find((o) => o.table === "notifications" && o.op === "delete")!;
      expect(hasEqFilter(notifDel, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(notifDel, "user_email")).toBe(false);
    });

    it("falls back seamlessly to user_email when resolver returns null", async () => {
      mockResolveUserId.mockResolvedValue(null);
      const { GET } = await import("@/app/api/notifications/route");
      mockDbResponder = (op) => {
        if (op.table === "users") return { data: { created_at: "2026-01-01T00:00:00Z", monetized: "false" }, error: null };
        return { data: [], error: null };
      };
      const res = await GET(new NextRequest("http://localhost/api/notifications"));
      expect(res.status).toBe(200);
      const notifGet = recordedOps.find((o) => o.table === "notifications" && o.op === "select")!;
      expect(hasEqFilter(notifGet, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(notifGet, "user_id")).toBe(false);
    });
  });

  describe("Web: payments/history, sync, and campaigns", () => {
    it("cuts over /api/payments/history to user_id with null fallback", async () => {
      const { GET } = await import("@/app/api/payments/history/route");
      const resUuid = await GET(new NextRequest("http://localhost/api/payments/history?type=payments"));
      expect(resUuid.status).toBe(200);
      const payUuidOp = recordedOps.find((o) => o.table === "payments")!;
      expect(hasEqFilter(payUuidOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(payUuidOp, "user_email")).toBe(false);

      recordedOps.length = 0;
      mockResolveUserId.mockResolvedValue(null);
      const resFb = await GET(new NextRequest("http://localhost/api/payments/history?type=payments"));
      expect(resFb.status).toBe(200);
      const payFbOp = recordedOps.find((o) => o.table === "payments")!;
      expect(hasEqFilter(payFbOp, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(payFbOp, "user_id")).toBe(false);
    });

    it("cuts over /api/sync notifications and addsactive counts to user_id and primes cache", async () => {
      const { GET } = await import("@/app/api/sync/route");
      mockDbResponder = (op) => {
        if (op.table === "users") {
          return { data: { id: TEST_UUID, email: TEST_EMAIL, balance: 100, created_at: "2026-01-01T00:00:00Z" }, error: null };
        }
        return { data: [], error: null, count: 2 };
      };
      const res = await GET(new NextRequest("http://localhost/api/sync?sections=profile,notifications,campaigns"));
      expect(res.status).toBe(200);
      expect(mockPrimeUserId).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);

      const notifOp = recordedOps.find((o) => o.table === "notifications")!;
      expect(hasEqFilter(notifOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(notifOp, "user_email")).toBe(false);

      const addsActiveOp = recordedOps.find((o) => o.table === "addsactive")!;
      expect(hasEqFilter(addsActiveOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(addsActiveOp, "user_email")).toBe(false);
    });

    it("cuts over /api/campaigns addsactive and boost payments reads to user_id", async () => {
      const { GET } = await import("@/app/api/campaigns/route");
      const res = await GET(new NextRequest("http://localhost/api/campaigns?refresh=true"));
      expect(res.status).toBe(200);
      const addsActiveOp = recordedOps.find((o) => o.table === "addsactive")!;
      expect(hasEqFilter(addsActiveOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(addsActiveOp, "user_email")).toBe(false);
      const payOp = recordedOps.find((o) => o.table === "payments")!;
      expect(hasEqFilter(payOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(payOp, "user_email")).toBe(false);
    });
  });

  describe("Web: ad_bookmarks & ad_impressions", () => {
    it("toggleBookmarkForUser dual-writes user_id + user_email and preserves onConflict: user_email,ad_id", async () => {
      const { toggleBookmarkForUser, checkBookmarkedAdIdsForUser } = await import(
        "@/lib/bookmarks/bookmarkSummaryAndToggle"
      );
      mockDbResponder = (op) => {
        if (op.op === "rpc") {
          return { data: null, error: { code: "42883", message: "function does not exist" } };
        }
        if (op.table === "ad_bookmarks" && op.op === "select") {
          return { data: null, error: null, count: 0 };
        }
        if (op.table === "addsactive") {
          return {
            data: { id: TEST_AD_ID, impressions: 1000, impression_count: 10, allow_bookmark: true, created_at: new Date().toISOString() },
            error: null,
          };
        }
        return { data: [], error: null, count: 1 };
      };

      const toggleRes = await toggleBookmarkForUser(TEST_EMAIL, TEST_AD_ID, "add");
      expect(toggleRes.success).toBe(true);

      const lookupOp = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "select")!;
      expect(hasEqFilter(lookupOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(lookupOp, "user_email")).toBe(false);

      const upsertOp = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "upsert")!;
      expect(upsertOp.payload).toEqual([
        { user_email: TEST_EMAIL, user_id: TEST_UUID, ad_id: TEST_AD_ID },
      ]);
      expect(upsertOp.options).toEqual({ onConflict: "user_email,ad_id" });

      recordedOps.length = 0;
      await checkBookmarkedAdIdsForUser(TEST_EMAIL, [TEST_AD_ID]);
      const checkOp = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "select")!;
      expect(hasEqFilter(checkOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(checkOp, "user_email")).toBe(false);

      // Fallback when resolver returns null
      recordedOps.length = 0;
      mockResolveUserId.mockResolvedValue(null);
      await checkBookmarkedAdIdsForUser(TEST_EMAIL, [TEST_AD_ID]);
      const checkFbOp = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "select")!;
      expect(hasEqFilter(checkFbOp, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(checkFbOp, "user_id")).toBe(false);
    });

    it("feedCandidateResolver reads ad_impressions by user_id with email fallback", async () => {
      const { createImpressionDbVerifier } = await import("@/app/api/feed/feedCandidateResolver");
      const verifier = createImpressionDbVerifier({
        emailKey: TEST_EMAIL,
        todayDate: "2026-12-25",
        lastViewedHashKey: "lv",
        lifetimeFreqMap: {},
        userImpressionMap: new Map(),
      });
      await verifier.preloadInitialUserImpressionsIfEmpty(false, true);
      const preloadOp = recordedOps.find((o) => o.table === "ad_impressions")!;
      expect(hasEqFilter(preloadOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(preloadOp, "user_email")).toBe(false);

      // Fresh verifier so allDbImpressionsLoadedInRequest is false
      const verifier2 = createImpressionDbVerifier({
        emailKey: TEST_EMAIL,
        todayDate: "2026-12-25",
        lastViewedHashKey: "lv",
        lifetimeFreqMap: {},
        userImpressionMap: new Map(),
      });
      recordedOps.length = 0;
      await verifier2.verifyCandidateImpressionsFromDb([TEST_AD_ID]);
      const verifyOp = recordedOps.find((o) => o.table === "ad_impressions")!;
      expect(hasEqFilter(verifyOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(verifyOp, "user_email")).toBe(false);

      recordedOps.length = 0;
      mockResolveUserId.mockResolvedValue(null);
      await verifier2.verifyCandidateImpressionsFromDb([TEST_AD_ID]);
      const fbOp = recordedOps.find((o) => o.table === "ad_impressions")!;
      expect(hasEqFilter(fbOp, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(fbOp, "user_id")).toBe(false);
    });
  });

  describe("Web: earn/claimFallback dual-write", () => {
    it("primes cache, reads ad_impressions by user_id, and dual-writes ad_impressions + payments", async () => {
      const { runEarnClaimFallback } = await import("@/lib/earn/claimFallback");
      mockDbResponder = (op) => {
        if (op.table === "users") {
          return {
            data: {
              id: TEST_UUID,
              balance: 0,
              monetization_clicks: 600,
              monetized: "true",
              has_cancelled_monetization: false,
              atw_tier: "bronze",
            },
            error: null,
          };
        }
        if (op.table === "deactivated_users") return { data: null, error: null };
        if (op.table === "addsactive") {
          return {
            data: {
              id: TEST_AD_ID,
              user_email: "owner@example.com",
              cost_per_impression: 10,
              impressions: 1000,
              impression_count: 5,
              user_frequency_cap: 1,
              ad_type: "business",
              product_name: "Widget",
            },
            error: null,
          };
        }
        if (op.table === "ad_impressions" && op.op === "select") return { data: null, error: null };
        if (op.table === "ad_impressions" && op.op === "insert") return { data: null, error: null };
        if (op.table === "payments" && op.op === "insert") return { data: null, error: null };
        return { data: null, error: null };
      };

      const res = await runEarnClaimFallback({
        adId: TEST_AD_ID,
        emailKey: TEST_EMAIL,
        adIdToUnlock: null,
        rawCpi: 10,
        bonusSeconds: 0,
        now: Date.now(),
        evictExhaustedAdCaches: async () => {},
      });
      expect(res.errorResponse).toBeUndefined();
      expect(mockPrimeUserId).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);

      const impRead = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(impRead, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(impRead, "user_email")).toBe(false);

      const impInsert = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "insert")!;
      expect((impInsert.payload as Record<string, unknown>).user_id).toBe(TEST_UUID);
      expect((impInsert.payload as Record<string, unknown>).user_email).toBe(TEST_EMAIL);

      const payInsert = recordedOps.find((o) => o.table === "payments" && o.op === "insert")!;
      expect((payInsert.payload as Record<string, unknown>).user_id).toBe(TEST_UUID);
      expect((payInsert.payload as Record<string, unknown>).user_email).toBe(TEST_EMAIL);
    });
  });

  describe("Edge handlers: UUID cutover, dual-write, and null fallback", () => {
    it("user-action/notificationsStatement uses user_id for notifications & payments, falls back on null", async () => {
      let edgeUid: string | null = TEST_UUID;
      const edgePrime = vi.fn();
      const mod = loadEdgeModule("supabase/functions/user-action/notificationsStatement.ts", {
        "../_shared/cors.ts": { jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }) },
        "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: async () => edgeUid,
          primeUserIdCacheEdge: edgePrime,
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "users") return { data: { id: TEST_UUID, created_at: "2026-01-01T00:00:00Z", monetized: true }, error: null };
        return { data: [], error: null };
      };

      await mod.handleGetNotifications(mockSupabase, TEST_EMAIL);
      expect(edgePrime).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
      const nOp = recordedOps.find((o) => o.table === "notifications" && o.op === "select")!;
      expect(hasEqFilter(nOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(nOp, "user_email")).toBe(false);

      recordedOps.length = 0;
      await mod.handleGetStatement(mockSupabase, TEST_EMAIL);
      const pOp = recordedOps.find((o) => o.table === "payments" && o.op === "select")!;
      expect(hasEqFilter(pOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(pOp, "user_email")).toBe(false);

      recordedOps.length = 0;
      edgeUid = null;
      await mod.handleGetStatement(mockSupabase, TEST_EMAIL);
      const pFbOp = recordedOps.find((o) => o.table === "payments" && o.op === "select")!;
      expect(hasEqFilter(pFbOp, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(pFbOp, "user_id")).toBe(false);
    });

    it("user-action/syncState uses user_id for notifications, ad_bookmarks fallback, and addsactive", async () => {
      const edgePrime = vi.fn();
      const mod = loadEdgeModule("supabase/functions/user-action/syncState.ts", {
        "../_shared/cors.ts": {
          corsHeaders: {},
          errorResponse: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: async () => TEST_UUID,
          primeUserIdCacheEdge: edgePrime,
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "users") return { data: { id: TEST_UUID, email: TEST_EMAIL, balance: 0, created_at: "2026-01-01T00:00:00Z" }, error: null };
        return { data: [], error: null, count: 0 };
      };

      const res = await mod.handleGetSyncStateEdge(
        mockSupabase,
        TEST_EMAIL,
        new Request("http://localhost/sync"),
        { sections: ["profile", "notifications", "bookmarks", "campaigns"] }
      );
      expect(res.status).toBe(200);
      expect(edgePrime).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);

      for (const tbl of ["notifications", "ad_bookmarks", "addsactive"]) {
        const op = recordedOps.find((o) => o.table === tbl)!;
        expect(hasEqFilter(op, "user_id", TEST_UUID)).toBe(true);
        expect(hasEqCol(op, "user_email")).toBe(false);
      }
    });

    it("campaigns-action/engagementHelpers applySeenFallbackWrites reads by user_id and dual-writes insert", async () => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "bronze", isUnlimited: false, holdingCap: 100 }) },
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: vi.fn(), jsonResponse: vi.fn() },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: async () => null },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => TEST_UUID },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 1,
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 60,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 60,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: async () => false,
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "addsactive") return { data: { id: TEST_AD_ID, impression_count: 1, impressions: 100 }, error: null };
        if (op.table === "ad_impressions" && op.op === "select") return { data: null, error: null };
        return { data: null, error: null };
      };

      await mod.applySeenFallbackWrites({
        supabase: mockSupabase,
        adId: TEST_AD_ID,
        cleanEmail: TEST_EMAIL,
        capBefore: 1,
      });

      const readOp = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(readOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(readOp, "user_email")).toBe(false);

      const insOp = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "insert")!;
      expect((insOp.payload as Record<string, unknown>).user_id).toBe(TEST_UUID);
      expect((insOp.payload as Record<string, unknown>).user_email).toBe(TEST_EMAIL);
    });

    it("campaigns-action/bookmarks checkBookmarkedAdIdsEdge & handleToggleBookmark dual-write and keep onConflict", async () => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/bookmarks.ts", {
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status }),
          getCorsHeaders: () => ({}),
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: async () => null,
        },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: async () => TEST_UUID,
          primeUserIdCacheEdge: vi.fn(),
        },
        "../_shared/bookmarkCostGuard.ts": {
          coalesceEdgeRequest: async (_k: string, fn: () => unknown) => fn(),
          deleteEdgeL1Summary: () => {},
          getEdgeL1MessageCooldown: () => null,
          getEdgeL1Summary: () => null,
          isEdgeDbCircuitOpen: () => false,
          isEdgeUpstashConfigured: () => false,
          markEdgeLastViewedFallbackWritten: () => {},
          recordEdgeDbFailure: () => {},
          recordEdgeDbSuccess: () => {},
          setEdgeL1MessageCooldown: () => {},
          setEdgeL1Summary: () => {},
          shouldThrottleEdgeLastViewedFallback: () => false,
          tryAcquireEdgeDbSlot: () => () => {},
        },
        "../_shared/bookmarkSendToken.ts": { verifyBookmarkSendTokenEdge: async () => false },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
        "./feedProfiles.ts": {
          hydrateEdgePublisherProfiles: async () => ({}),
          sanitizeEdgePublicFeedItems: async (items: unknown[]) => items,
          signEarnTokenEdge: async () => null,
        },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ isExpiredPlatformPost: false }) },
      });

      mockDbResponder = (op) => {
        if (op.op === "rpc") return { data: null, error: { code: "PGRST202", message: "missing rpc" } };
        if (op.table === "ad_bookmarks" && op.op === "select") return { data: null, error: null, count: 0 };
        if (op.table === "addsactive") return { data: { id: TEST_AD_ID, impressions: 1000, impression_count: 5, allow_bookmark: true }, error: null };
        return { data: [], error: null, count: 1 };
      };

      const res = await mod.handleToggleBookmark(mockSupabase, TEST_EMAIL, { adId: TEST_AD_ID, toggleAction: "add" });
      expect(res.status).toBe(200);
      const bmSelect = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "select")!;
      expect(hasEqFilter(bmSelect, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(bmSelect, "user_email")).toBe(false);

      const bmUpsert = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "upsert")!;
      expect(bmUpsert.payload).toEqual([
        { user_email: TEST_EMAIL, user_id: TEST_UUID, ad_id: TEST_AD_ID },
      ]);
      expect(bmUpsert.options).toEqual({ onConflict: "user_email,ad_id" });
    });

    it("campaigns-action/manageBoostAndList handleListCampaigns reads addsactive & payments by user_id", async () => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status }),
          isAdminEmail: () => false,
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => null },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
        "../_shared/paymentActivation.ts": { deductWalletAtomic: vi.fn(), refundWalletAtomic: vi.fn() },
        "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(),
          invalidateHighlightsPoolCacheEdge: vi.fn(),
          invalidateUserCampaignsCacheEdge: vi.fn(),
          syncBiddedAdActivationEdge: vi.fn(),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => TEST_UUID },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
        "../_shared/securityControls.ts": { checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }) },
        "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: false }) },
        "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
        "./analytics.ts": {
          buildEdgeCampaignAnalyticsPayload: async () => ({ analyticsSeries: [], analyticsSummary: {}, adAnalyticsMap: {} }),
          computeAdSpendMetricsEdge: () => ({ total_spend: 0, effective_cpc: 0, total_clicks: 0, ctr: 0 }),
        },
        "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
        "./manageBoostPlan.ts": { buildBoostPlan: vi.fn() },
      });

      const res = await mod.handleListCampaigns(mockSupabase, TEST_EMAIL);
      expect(res.status).toBe(200);
      const activeOp = recordedOps.find((o) => o.table === "addsactive")!;
      expect(hasEqFilter(activeOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(activeOp, "user_email")).toBe(false);
      const payOp = recordedOps.find((o) => o.table === "payments")!;
      expect(hasEqFilter(payOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(payOp, "user_email")).toBe(false);
    });

    it("earn-payout/claimFallback primes cache, reads ad_impressions by user_id, and dual-writes insert", async () => {
      const edgePrime = vi.fn();
      const mod = loadEdgeModule("supabase/functions/earn-payout/claimFallback.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "bronze", isUnlimited: false, holdingCap: 1000 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set(),
          errorResponse: (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status }),
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: async () => TEST_UUID,
          primeUserIdCacheEdge: edgePrime,
        },
        "./tokenAndArchive.ts": { archiveExhaustedAd: async () => {} },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1, minSpacingMs: 0, broadeningStage: 0, isUnpaidPlatform: false }),
        },
        "../_shared/retargetCohort.ts": {
          evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true }),
          loadReservedSlotsByAdIdsEdge: async () => ({}),
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "users") {
          return {
            data: { id: TEST_UUID, email: TEST_EMAIL, balance: 0, monetization_clicks: 600, monetized: "true", atw_tier: "bronze" },
            error: null,
          };
        }
        if (op.table === "addsactive" && op.op === "update") return { data: { id: TEST_AD_ID }, error: null };
        if (op.table === "ad_impressions" && op.op === "select") return { data: null, error: null };
        return { data: null, error: null };
      };

      const res = await mod.executeDirectDbEarnFallback({
        supabase: mockSupabase,
        adId: TEST_AD_ID,
        cleanEmail: TEST_EMAIL,
        adRow: { id: TEST_AD_ID, user_email: "owner@example.com", impressions: 1000, impression_count: 5, user_frequency_cap: 1 },
        currentImpCount: 5,
        targetImpressions: 1000,
        rawCpi: 10,
        earnedRate: 5,
        onRecordPayment: async () => {},
      });
      expect(res.status).toBe(200);
      expect(edgePrime).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
      const impRead = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(impRead, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(impRead, "user_email")).toBe(false);
      const impInsert = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "insert")!;
      expect((impInsert.payload as Array<Record<string, unknown>>)[0].user_id).toBe(TEST_UUID);
      expect((impInsert.payload as Array<Record<string, unknown>>)[0].user_email).toBe(TEST_EMAIL);
    });
  });

  describe("Web: bookmarkService lazy user_id + claimPostProcess cooldown", () => {
    it("getBookmarkedFeedForUser primes cache from viewerRes.id and uses user_id without extra resolver call", async () => {
      const { getBookmarkedFeedForUser } = await import("@/lib/bookmarks/bookmarkService");
      mockDbResponder = (op) => {
        if (op.table === "get_user_bookmarks_page_atomic") return { data: null, error: { code: "PGRST202", message: "missing" } };
        if (op.table === "users") return { data: { id: TEST_UUID, mutuals: [], bookmarks_last_viewed_at: null }, error: null };
        if (op.table === "ad_bookmarks") return { data: [{ ad_id: TEST_AD_ID, created_at: "2026-12-01T00:00:00Z" }], error: null };
        if (op.table === "ad_impressions") return { data: [], error: null };
        if (op.table === "addsactive") return { data: [], error: null };
        return { data: [], error: null };
      };

      await getBookmarkedFeedForUser(TEST_EMAIL, { markViewed: false, limit: 10 });
      expect(mockPrimeUserId).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
      expect(mockResolveUserId).not.toHaveBeenCalled();
      const bmOp = recordedOps.find((o) => o.table === "ad_bookmarks" && o.op === "select")!;
      expect(hasEqFilter(bmOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(bmOp, "user_email")).toBe(false);
      const impOp = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(impOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(impOp, "user_email")).toBe(false);
    });

    it("toggleBookmarkForUser resolves userId lazily (0 calls on fast-path RPC success)", async () => {
      const { toggleBookmarkForUser } = await import("@/lib/bookmarks/bookmarkSummaryAndToggle");
      mockDbResponder = (op) => {
        if (op.table === "toggle_ad_bookmark_atomic") {
          return { data: { success: true, bookmarked: true, changed: true, bookmarkCount: 1 }, error: null };
        }
        return { data: null, error: null };
      };

      const res = await toggleBookmarkForUser(TEST_EMAIL, TEST_AD_ID, "add");
      expect(res.success).toBe(true);
      expect(mockResolveUserId).not.toHaveBeenCalled();
    });

    it("checkRetargetCooldownGate reads ad_impressions by user_id and falls back to user_email when null", async () => {
      const { checkRetargetCooldownGate } = await import("@/lib/earn/claimPostProcess");
      mockDbResponder = (op) => {
        if (op.table === "ad_impressions") return { data: null, error: null };
        return { data: null, error: null };
      };

      mockResolveUserId.mockResolvedValueOnce(TEST_UUID);
      await checkRetargetCooldownGate({
        adId: TEST_AD_ID,
        emailKey: TEST_EMAIL,
        earnCdKey: `ad:earn_cd:${TEST_EMAIL}:${TEST_AD_ID}`,
        adIdToUnlock: null,
        dailyRetargetCap: 1,
        now: Date.now(),
      });
      const uuidOp = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(uuidOp, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(uuidOp, "user_email")).toBe(false);

      recordedOps.length = 0;
      mockResolveUserId.mockResolvedValueOnce(null);
      await checkRetargetCooldownGate({
        adId: TEST_AD_ID,
        emailKey: TEST_EMAIL,
        earnCdKey: `ad:earn_cd:${TEST_EMAIL}:${TEST_AD_ID}`,
        adIdToUnlock: null,
        dailyRetargetCap: 1,
        now: Date.now(),
      });
      const fbOp = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(fbOp, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(fbOp, "user_id")).toBe(false);
    });
  });

  describe("Edge: sessionHistory, monetizeAnalytics & claimProcessor user_id cutover", () => {
    it("sessionHistory finance/posts/all read indexed tables by user_id and fall back to user_email", async () => {
      const edgePrime = vi.fn();
      const edgeResolve = vi.fn<() => Promise<string | null>>(async () => TEST_UUID);
      const mod = loadEdgeModule("supabase/functions/user-action/sessionHistory.ts", {
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: edgeResolve,
          primeUserIdCacheEdge: edgePrime,
        },
        "./sessions.ts": {
          extractDeviceIdEdge: () => "",
          hashDeviceIdEdge: async () => "",
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "users") {
          return { data: [{ id: TEST_UUID, email: TEST_EMAIL, monetized: "true", monetization_clicks: 600 }], error: null };
        }
        return { data: [], error: null };
      };

      const req = new Request("https://edge.local/user-action", { method: "POST" });
      await mod.handleGetSessionHistoryEdge(mockSupabase, TEST_EMAIL, req, { tab: "finance", refresh: true });
      expect(edgePrime).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
      const finPay = recordedOps.find((o) => o.table === "payments" && o.op === "select")!;
      expect(hasEqFilter(finPay, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(finPay, "user_email")).toBe(false);

      recordedOps.length = 0;
      await mod.handleGetSessionHistoryEdge(mockSupabase, TEST_EMAIL, req, { tab: "all", refresh: true });
      for (const tbl of ["payments", "ad_bookmarks", "addsactive", "ad_impressions", "ad_cta_clicks", "notifications"]) {
        const op = recordedOps.find((o) => o.table === tbl && o.op === "select")!;
        expect(hasEqFilter(op, "user_id", TEST_UUID)).toBe(true);
        expect(hasEqCol(op, "user_email")).toBe(false);
      }

      recordedOps.length = 0;
      edgeResolve.mockResolvedValueOnce(null);
      await mod.handleGetSessionHistoryEdge(mockSupabase, TEST_EMAIL, req, { tab: "finance", refresh: true });
      const fbPay = recordedOps.find((o) => o.table === "payments" && o.op === "select")!;
      expect(hasEqFilter(fbPay, "user_email", TEST_EMAIL)).toBe(true);
      expect(hasEqCol(fbPay, "user_id")).toBe(false);
    });

    it("monetizeAnalytics reads ad_impressions, ad_cta_clicks, and payments by user_id (and falls back when null)", async () => {
      const edgePrime = vi.fn();
      const edgeResolve = vi.fn<() => Promise<string | null>>(async () => TEST_UUID);
      const mod = loadEdgeModule("supabase/functions/user-action/monetizeAnalytics.ts", {
        "../_shared/cors.ts": {
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: async () => null,
        },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: edgeResolve,
          primeUserIdCacheEdge: edgePrime,
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "users") {
          return { data: [{ id: TEST_UUID, email: TEST_EMAIL, monetized: "true", monetization_clicks: 600 }], error: null };
        }
        return { data: [], error: null };
      };

      await mod.handleGetMonetizationAnalyticsEdge(mockSupabase, TEST_EMAIL, { range: "7D" });
      expect(edgePrime).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
      for (const tbl of ["ad_impressions", "ad_cta_clicks", "payments"]) {
        const op = recordedOps.find((o) => o.table === tbl && o.op === "select")!;
        expect(hasEqFilter(op, "user_id", TEST_UUID)).toBe(true);
        expect(hasEqCol(op, "user_email")).toBe(false);
      }

      recordedOps.length = 0;
      edgeResolve.mockResolvedValueOnce(null);
      await mod.handleGetMonetizationAnalyticsEdge(mockSupabase, TEST_EMAIL, { range: "7D" });
      for (const tbl of ["ad_impressions", "ad_cta_clicks", "payments"]) {
        const op = recordedOps.find((o) => o.table === tbl && o.op === "select")!;
        expect(hasEqFilter(op, "user_email", TEST_EMAIL)).toBe(true);
        expect(hasEqCol(op, "user_id")).toBe(false);
      }
    });

    it("claimProcessor dual-writes user_id on fallback payments.insert and reads cooldown ad_impressions by user_id", async () => {
      const edgeResolve = vi.fn<() => Promise<string | null>>(async () => TEST_UUID);
      let capturedOnRecordPayment: ((ctx: Record<string, unknown>) => Promise<unknown>) | null = null;
      const mod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ blocked: false, riskScore: 0 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set(),
          isAdminEmail: () => false,
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, score: 1 }) },
        "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => {} },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: edgeResolve,
        },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 2, maxPossibleUserCap: 2, dailyUserCap: 1, minSpacingMs: 3600000 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockKey: "k", lockOwner: "o", lockedInRedis: false }),
          archiveExhaustedAd: async () => {},
          buildEdgeTelemetryReplayKey: async () => "replay:key:test",
          buildEdgeTelemetryReplayKeys: async () => ({
            primary: "replay:key:test",
            coarse: "",
            extraKeys: [],
          }),
          checkEdgeEarnTokenReplay: async () => ({ ok: true }),
          commitEdgeEarnTokens: async () => ({ ok: true }),
          extractFeedTokenParams: () => ({ token: "t", servedAtRaw: String(Date.now()) }),
          releaseEdgeEarnClaimLockAndPace: async () => {},
          verifyEarnDwellAndTokens: async () => ({ ok: true, bonusSeconds: 0, tokenScope: "feed", viewDuration: 20 }),
        },
        "./claimGuards.ts": {
          checkPollVoteSatisfiedEdge: async () => ({ ok: true }),
          clearEdgePerAdPohRetry: async () => {},
          enrichRpcEarningPaymentMetadata: async () => {},
          incrementEdgePerAdPohRetry: async () => 1,
          MAX_POH_RETRIES: 3,
          POH_CHALLENGE_TYPES: new Set(),
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false }),
        },
        "./claimFallback.ts": {
          executeDirectDbEarnFallback: async (params: { onRecordPayment: (ctx: Record<string, unknown>) => Promise<unknown> }) => {
            capturedOnRecordPayment = params.onRecordPayment;
            await params.onRecordPayment({
              adId: TEST_AD_ID,
              cleanEmail: TEST_EMAIL,
              adOwnerEmail: "owner@example.com",
              senderUserId: null,
              recipientUserId: TEST_UUID,
              recipientBalanceKobo: 500,
              brandName: "Acme",
              categoryKey: "business",
              isBidded: false,
              isPoll: false,
              rawCpi: 10,
              netCredited: 5,
            });
            return new Response(JSON.stringify({ success: true }), { status: 200 });
          },
        },
      });

      mockDbResponder = (op) => {
        if (op.table === "addsactive") {
          return {
            data: { id: TEST_AD_ID, user_email: "owner@example.com", cost_per_impression: 10, impressions: 100, impression_count: 1, user_frequency_cap: 1 },
            error: null,
          };
        }
        if (op.table === "claim_ad_earning_atomic") {
          return { data: null, error: { code: "PGRST202", message: "missing rpc" } };
        }
        if (op.table === "write_double_entry_ledger_pair") {
          return { data: null, error: null };
        }
        return { data: null, error: null };
      };

      const res = await mod.handleEarnClaim(mockSupabase, TEST_EMAIL, TEST_EMAIL, {
        adId: TEST_AD_ID,
        bonusSeconds: 0,
      });
      expect(res.status).toBe(200);
      expect(capturedOnRecordPayment).not.toBeNull();
      const payInsert = recordedOps.find((o) => o.table === "payments" && o.op === "insert")!;
      expect((payInsert.payload as Record<string, unknown>).user_id).toBe(TEST_UUID);
      expect((payInsert.payload as Record<string, unknown>).user_email).toBe(TEST_EMAIL);
      const cdImpRead = recordedOps.find((o) => o.table === "ad_impressions" && o.op === "select")!;
      expect(hasEqFilter(cdImpRead, "user_id", TEST_UUID)).toBe(true);
      expect(hasEqCol(cdImpRead, "user_email")).toBe(false);
    });
  });
});
