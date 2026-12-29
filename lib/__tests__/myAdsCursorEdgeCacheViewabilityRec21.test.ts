import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  DEFAULT_CAMPAIGNS_PAGE_SIZE,
  MAX_CAMPAIGNS_PAGE_SIZE,
  buildCampaignKeysetOrFilter,
  decodeCampaignsCursor,
  encodeCampaignsCursor,
  parseCampaignsLimit,
} from "@/lib/ads/campaignCursor";
import {
  IAB_MRC_CONTINUOUS_DWELL_MS,
  IAB_MRC_MIN_VISIBILITY_RATIO,
  isEntryIabMrcViewable,
} from "@/components/ui/ad-card/useAdCardDerivedMeta";

function loadEdgeModule(
  relPath: string,
  mocks: Record<string, Record<string, unknown>> = {},
  env: Record<string, string | undefined> = {}
) {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  });
  const customRequire = (specifier: string) => {
    if (specifier in mocks) return mocks[specifier];
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", mocks, env);
    }
    if (specifier === "../_shared/moderation.ts" || specifier === "./moderation.ts") {
      return loadEdgeModule("supabase/functions/_shared/moderation.ts", mocks, env);
    }
    if (specifier === "./analytics.ts") {
      return loadEdgeModule("supabase/functions/campaigns-action/analytics.ts", mocks, env);
    }
    if (specifier === "../_shared/bookmarkSendToken.ts") {
      return loadEdgeModule("supabase/functions/_shared/bookmarkSendToken.ts", mocks, env);
    }
    if (specifier === "../_shared/cors.ts" || specifier === "./cors.ts") {
      return loadEdgeModule("supabase/functions/_shared/cors.ts", mocks, env);
    }
    if (specifier === "./engagementPollVote.ts") {
      return {
        normalizePollCountsEdge: (v: unknown) => (Array.isArray(v) ? v : []),
        normalizePollOptionsEdge: (v: unknown) => (Array.isArray(v) ? v : []),
      };
    }
    if (specifier === "./bufferShards.ts" || specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", mocks, env);
    }
    if (specifier === "./geoDistribution.ts" || specifier === "../_shared/geoDistribution.ts") {
      return loadEdgeModule("supabase/functions/_shared/geoDistribution.ts", mocks, env);
    }
    if (specifier === "./crypto.ts" || specifier === "../_shared/crypto.ts") {
      return loadEdgeModule("supabase/functions/_shared/crypto.ts", mocks, env);
    }
    if (specifier === "./cnsa2Crypto.ts" || specifier === "../_shared/cnsa2Crypto.ts") {
      return loadEdgeModule("supabase/functions/_shared/cnsa2Crypto.ts", mocks, env);
    }
    if (specifier === "./phoneFormat.ts" || specifier === "../_shared/phoneFormat.ts") {
      return loadEdgeModule("supabase/functions/_shared/phoneFormat.ts", mocks, env);
    }
    if (specifier === "./securitySignals.ts" || specifier === "../_shared/securitySignals.ts") {
      return loadEdgeModule("supabase/functions/_shared/securitySignals.ts", mocks, env);
    }
    if (specifier === "./rateLimit.ts" && "../_shared/rateLimit.ts" in mocks) {
      return mocks["../_shared/rateLimit.ts"];
    }
    if (specifier === "./manageBoostPlan.ts") {
      return { buildBoostPlan: async () => ({ ok: false }) };
    }
    if (
      specifier === "../_shared/paymentActivation.ts" ||
      specifier === "../_shared/payoutProvider.ts" ||
      specifier === "../_shared/categoryPool.ts" ||
      specifier === "./feedAds.ts" ||
      specifier === "./feedHighlights.ts" ||
      specifier === "../_shared/securityControls.ts" ||
      specifier === "../_shared/urlValidation.ts" ||
      specifier === "../_shared/walletPin.ts"
    ) {
      return {};
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("exports", "require", "module", "__filename", "__dirname", outputText);
  fn(mod.exports, customRequire, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

/**
 * Minimal in-memory PostgREST query simulator that supports eq, is, in, gte, or (keyset),
 * order (multi-column), and limit for deterministic pagination tests.
 */
function createFakeSupabase(tables: Record<string, Array<Record<string, any>>>) {
  const selectCalls: Array<{ table: string; columns: string }> = [];
  const tableHits = new Map<string, number>();

  function parseOrKeyset(orExpr: string) {
    // Supports: created_at.lt.<ts>,and(created_at.eq.<ts>,id.lt.<id>)
    const m = orExpr.match(/^created_at\.lt\.([^,]+),and\(created_at\.eq\.([^,]+),id\.lt\.([^)]+)\)$/);
    if (!m) return null;
    return { ts: m[1], id: m[3] };
  }

  function toMicrosPair(iso: string): [number, number] {
    const m = String(iso || "").match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]+))?(Z|[+-][0-9]{2}:?[0-9]{2})$/);
    if (!m) return [Date.parse(iso) || 0, 0];
    const offset = m[4] === "Z" || m[4].includes(":") ? m[4] : `${m[4].slice(0, 3)}:${m[4].slice(3)}`;
    const secMs = Date.parse(`${m[1]}T${m[2]}${offset}`);
    const micros = Number((m[3] || "").padEnd(6, "0").slice(0, 6));
    return [secMs, micros];
  }

  function cmpMicrosPair(a: [number, number], b: [number, number]): number {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  }

  const from = vi.fn((table: string) => {
    tableHits.set(table, (tableHits.get(table) || 0) + 1);
    const filters: Array<(row: Record<string, any>) => boolean> = [];
    const orders: Array<{ col: string; asc: boolean }> = [];
    let limitVal: number | null = null;
    let isHeadCount = false;

    const execute = () => {
      let rows = (tables[table] || []).slice();
      for (const f of filters) rows = rows.filter(f);
      if (isHeadCount) {
        return { data: null, count: rows.length, error: null };
      }
      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const o of orders) {
            const av = a[o.col] ?? "";
            const bv = b[o.col] ?? "";
            if (av === bv) continue;
            const cmp = av < bv ? -1 : 1;
            return o.asc ? cmp : -cmp;
          }
          return 0;
        });
      }
      if (limitVal !== null) rows = rows.slice(0, limitVal);
      return { data: rows, error: null };
    };

    const chain: any = {
      select: vi.fn((cols = "*", opts?: { count?: string; head?: boolean }) => {
        selectCalls.push({ table, columns: cols });
        if (opts?.head) isHeadCount = true;
        return chain;
      }),
      eq: vi.fn((col: string, val: any) => {
        filters.push((r) => String(r[col] ?? "").toLowerCase() === String(val ?? "").toLowerCase());
        return chain;
      }),
      is: vi.fn((col: string, val: any) => {
        filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
        return chain;
      }),
      in: vi.fn((col: string, vals: any[]) => {
        const set = new Set(vals.map((v) => String(v)));
        filters.push((r) => set.has(String(r[col] ?? "")));
        return chain;
      }),
      gte: vi.fn((col: string, val: any) => {
        filters.push((r) => String(r[col] ?? "") >= String(val));
        return chain;
      }),
      or: vi.fn((expr: string) => {
        const kp = parseOrKeyset(expr);
        if (kp) {
          const kpPair = toMicrosPair(kp.ts);
          filters.push((r) => {
            const cmp = cmpMicrosPair(toMicrosPair(String(r.created_at || "")), kpPair);
            if (cmp < 0) return true;
            if (cmp === 0) return String(r.id || "") < kp.id;
            return false;
          });
        }
        return chain;
      }),
      order: vi.fn((col: string, opts?: { ascending?: boolean }) => {
        orders.push({ col, asc: opts?.ascending !== false });
        return chain;
      }),
      limit: vi.fn((n: number) => {
        limitVal = n;
        return chain;
      }),
      maybeSingle: vi.fn(async () => {
        const res = execute();
        return { data: res.data?.[0] ?? null, error: res.error };
      }),
      then: (resolve: (v: any) => void, reject?: (e: any) => void) =>
        Promise.resolve(execute()).then(resolve, reject),
    };
    return chain;
  });

  return {
    supabase: {
      from,
      rpc: vi.fn(async (fn: string) => {
        if (fn === "get_campaign_moderation_counts") {
          return { data: { reportsMap: {}, dismissalsMap: {}, escalatedReportsMap: {} }, error: null };
        }
        return { data: [], error: null };
      }),
    },
    selectCalls,
    tableHits,
  };
}

describe("Recommendation #21 (P2 #6): Cursor pagination, Edge Redis caching, IAB/MRC viewability", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("1. campaignCursor helper validation & bounds", () => {
    it("bounds limit to [1, 100] with default 50 and validates opaque keyset cursors", () => {
      expect(parseCampaignsLimit(undefined)).toEqual({ limit: DEFAULT_CAMPAIGNS_PAGE_SIZE, isDefaultLimit: true });
      expect(parseCampaignsLimit("0")).toEqual({ limit: 50, isDefaultLimit: true });
      expect(parseCampaignsLimit("-5")).toEqual({ limit: 50, isDefaultLimit: true });
      expect(parseCampaignsLimit("abc")).toEqual({ limit: 50, isDefaultLimit: true });
      expect(parseCampaignsLimit("500")).toEqual({ limit: MAX_CAMPAIGNS_PAGE_SIZE, isDefaultLimit: false });
      expect(parseCampaignsLimit("10")).toEqual({ limit: 10, isDefaultLimit: false });
      expect(parseCampaignsLimit("50")).toEqual({ limit: 50, isDefaultLimit: true });

      const encoded = encodeCampaignsCursor({
        active: { ts: "2026-12-20T12:00:00.000Z", id: "ad-5" },
        queue: { ts: "2026-12-19T12:00:00.000Z", id: "q-2" },
      });
      expect(encoded).toBeTruthy();
      const decoded = decodeCampaignsCursor(encoded);
      expect(decoded).toEqual({
        ok: true,
        cursor: {
          v: 1,
          active: { ts: "2026-12-20T12:00:00.000Z", id: "ad-5" },
          queue: { ts: "2026-12-19T12:00:00.000Z", id: "q-2" },
        },
      });
      expect(buildCampaignKeysetOrFilter({ ts: "2026-12-20T12:00:00.000Z", id: "ad-5" })).toBe(
        "created_at.lt.2026-12-20T12:00:00.000Z,and(created_at.eq.2026-12-20T12:00:00.000Z,id.lt.ad-5)"
      );

      // Reject corrupt / injected / empty-payload cursors
      expect(decodeCampaignsCursor("not-valid-base64!!!").ok).toBe(false);
      expect(decodeCampaignsCursor(Buffer.from(JSON.stringify({ v: 2, active: null })).toString("base64url")).ok).toBe(false);
      expect(decodeCampaignsCursor(Buffer.from(JSON.stringify({ v: 1, active: null, queue: null })).toString("base64url")).ok).toBe(false);
      expect(
        decodeCampaignsCursor(
          Buffer.from(JSON.stringify({ v: 1, active: { ts: "2026-12-20T12:00:00.000Z", id: "a,b)" } })).toString("base64url")
        ).ok
      ).toBe(false);
      expect(decodeCampaignsCursor("x".repeat(600)).ok).toBe(false);

      // Preserve Postgres microsecond precision & normalize non-UTC offsets
      const microEncoded = encodeCampaignsCursor({
        active: { ts: "2026-12-25T12:00:00.123456+02:00", id: "ad-micro" },
      });
      expect(decodeCampaignsCursor(microEncoded)).toEqual({
        ok: true,
        cursor: {
          v: 1,
          active: { ts: "2026-12-25T10:00:00.123456Z", id: "ad-micro" },
          queue: null,
        },
      });
    });
  });

  describe("2. Web GET /api/campaigns deterministic cursor pagination & KPI preservation", () => {
    it("pages across active & queue ads with zero duplicates/misses, ties broken by id DESC, preserves page-1 KPIs & rejects bad cursors", async () => {
      const email = "pager@paayh.com";
      const activeRows = [
        { id: "ad-05", user_email: email, created_at: "2026-12-25T10:00:00.123900Z", impressions: 100, impression_count: 10, total_cost: 500 },
        { id: "ad-04", user_email: email, created_at: "2026-12-25T10:00:00.123456Z", impressions: 100, impression_count: 20, total_cost: 500 },
        { id: "ad-03", user_email: email, created_at: "2026-12-25T10:00:00.123100Z", impressions: 100, impression_count: 30, total_cost: 500 },
        { id: "ad-02", user_email: email, created_at: "2026-12-23T10:00:00.000Z", impressions: 100, impression_count: 40, total_cost: 500 },
        { id: "ad-01", user_email: email, created_at: "2026-12-22T10:00:00.000Z", impressions: 100, impression_count: 50, total_cost: 500 },
      ];
      const queueRows = [
        { id: "q-03", user_email: email, created_at: "2026-12-25T09:00:00.000Z", impressions: 100, completed_at: null },
        { id: "q-02", user_email: email, created_at: "2026-12-24T09:00:00.000Z", impressions: 100, completed_at: null },
        { id: "q-01", user_email: email, created_at: "2026-12-23T09:00:00.000Z", impressions: 100, completed_at: null },
      ];

      const { supabase, tableHits } = createFakeSupabase({
        addsactive: activeRows,
        adds: queueRows,
        completed_ads: [],
        news: [],
        newsactive: [],
        completed_ads_ratings: [],
        blocked_advertisers: [],
        payments: [],
      });

      const cacheSetSpy = vi.fn(async () => {});
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getCampaignDeliveryCounts: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        resolveBaseBookmarkCounts: vi.fn(async () => ({})),
        overlayCampaignBookmarkCounts: vi.fn(async (ads: any[]) => ads),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
        getPendingBookmarkCountDeltas: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/services/cronOrchestrator", () => ({
        triggerSelfHealingJobsIfDue: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedUserCampaigns: vi.fn(async () => null),
        setCachedUserCampaigns: cacheSetSpy,
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: supabase,
        supabaseReadOnly: supabase,
      }));

      const { GET } = await import("@/app/api/campaigns/route");

      // Invalid cursor -> 400
      const badRes = await GET(new NextRequest("http://localhost:3000/api/campaigns?cursor=bad!!!"));
      expect(badRes.status).toBe(400);

      // Page 1 (limit=2) -> must NOT poison default Redis cache
      const p1Res = await GET(new NextRequest("http://localhost:3000/api/campaigns?limit=2"));
      expect(p1Res.status).toBe(200);
      expect(p1Res.headers.get("x-cache")).toBe("BYPASS");
      const p1 = await p1Res.json();
      expect(p1.adsActive.map((a: any) => a.id)).toEqual(["ad-05", "ad-04"]);
      expect(p1.adsQueue.map((q: any) => q.id)).toEqual(["q-03", "q-02"]);
      expect(p1.adsHasMore).toBe(true);
      expect(p1.hasMore).toBe(true);
      expect(p1.nextCursor).toBe(p1.adsNextCursor);
      expect(p1.analyticsSummary).toBeDefined();
      expect(cacheSetSpy).not.toHaveBeenCalled();

      // Page 2 (limit=2) -> omits analyticsSummary & does NOT write Redis cache
      tableHits.clear();
      const p2Res = await GET(
        new NextRequest(`http://localhost:3000/api/campaigns?limit=2&cursor=${encodeURIComponent(p1.adsNextCursor)}`)
      );
      expect(p2Res.status).toBe(200);
      const p2 = await p2Res.json();
      expect(p2.adsActive.map((a: any) => a.id)).toEqual(["ad-03", "ad-02"]);
      expect(p2.adsQueue.map((q: any) => q.id)).toEqual(["q-01"]);
      expect(p2.adsHasMore).toBe(true);
      expect(p2.analyticsSummary).toBeUndefined();
      expect(p2.reportsMap).toBeDefined();
      expect(p2.dismissalsMap).toBeDefined();
      expect(p2.escalatedReportsMap).toBeDefined();
      expect(tableHits.has("completed_ads")).toBe(false);
      expect(tableHits.has("news")).toBe(false);
      expect(cacheSetSpy).not.toHaveBeenCalled();

      // Page 3 (limit=2) -> queue cursor already null so adds is skipped entirely!
      tableHits.clear();
      const p3Res = await GET(
        new NextRequest(`http://localhost:3000/api/campaigns?limit=2&cursor=${encodeURIComponent(p2.adsNextCursor)}`)
      );
      expect(p3Res.status).toBe(200);
      const p3 = await p3Res.json();
      expect(p3.adsActive.map((a: any) => a.id)).toEqual(["ad-01"]);
      expect(p3.adsQueue).toEqual([]);
      expect(p3.adsHasMore).toBe(false);
      expect(p3.adsNextCursor).toBeNull();
      expect(p3.hasMore).toBe(false);
      expect(p3.nextCursor).toBeNull();
      expect(tableHits.has("adds")).toBe(false);

      const allActive = [...p1.adsActive, ...p2.adsActive, ...p3.adsActive].map((a: any) => a.id);
      const allQueue = [...p1.adsQueue, ...p2.adsQueue, ...p3.adsQueue].map((q: any) => q.id);
      expect(allActive).toEqual(["ad-05", "ad-04", "ad-03", "ad-02", "ad-01"]);
      expect(allQueue).toEqual(["q-03", "q-02", "q-01"]);
      expect(new Set(allActive).size).toBe(5);
      expect(new Set(allQueue).size).toBe(3);
    });
  });

  describe("3. Edge handleListCampaigns Redis caching, ETag 304, refresh bypass, projection & cursor pagination", () => {
    it("caches under dedicated edge:campaigns:v1 key, overlays live Redis deltas on HIT, returns 304, bypasses on refresh=true, pages cleanly & avoids select('*')", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-25T10:00:01.000Z"));
      const edgeEnv = {
        EARN_TOKEN_SECRET: "edge-test-secret-rec21",
        UPSTASH_REDIS_REST_URL: "https://mock-upstash.local",
        UPSTASH_REDIS_REST_TOKEN: "tok",
      };
      vi.stubGlobal("Deno", { env: { get: (k: string) => edgeEnv[k as keyof typeof edgeEnv] } });

      const email = "edgeadv@paayh.com";
      const ad1 = "11111111-1111-4111-8111-111111111111";
      const ad2 = "22222222-2222-4222-8222-222222222222";
      const ad3 = "33333333-3333-4333-8333-333333333333";

      const redisStrings = new Map<string, string>();
      const redisHashes = new Map<string, Map<string, string>>();
      const setKeys: string[] = [];

      const upstashPipelineMock = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "GET") return { result: redisStrings.get(String(cmd[1])) ?? null };
          if (op === "SET") {
            setKeys.push(String(cmd[1]));
            redisStrings.set(String(cmd[1]), String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            for (const k of cmd.slice(1)) redisStrings.delete(String(k));
            return { result: 1 };
          }
          if (op === "HMGET") {
            const h = redisHashes.get(String(cmd[1]));
            return { result: cmd.slice(2).map((f) => h?.get(String(f)) ?? null) };
          }
          return { result: null };
        })
      );

      const { supabase, selectCalls, tableHits } = createFakeSupabase({
        addsactive: [
          { id: ad3, user_email: email, created_at: "2026-12-25T10:00:00.000Z", impressions: 500, impression_count: 10, bookmark_count: 2, total_cost: 500 },
          { id: ad2, user_email: email, created_at: "2026-12-24T10:00:00.000Z", impressions: 500, impression_count: 20, bookmark_count: 0, total_cost: 500 },
          { id: ad1, user_email: email, created_at: "2026-12-23T10:00:00.000Z", impressions: 500, impression_count: 30, bookmark_count: 0, total_cost: 500 },
        ],
        adds: [],
        completed_ads: [],
        addscompleted: [],
        news: [],
        newsactive: [],
        completed_ads_ratings: [],
        blocked_advertisers: [],
        payments: [],
      });

      const { handleListCampaigns } = loadEdgeModule(
        "supabase/functions/campaigns-action/manageBoostAndList.ts",
        {
          "../_shared/rateLimit.ts": {
            upstashPipeline: upstashPipelineMock,
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true })),
          },
          "../_shared/userIdResolver.ts": {
            resolveUserIdByEmailEdge: vi.fn(async () => null),
            primeUserIdCacheEdge: vi.fn(),
          },
          "../_shared/bookmarkRestrictionGuard.ts": {
            getBookmarkRestrictionStatusEdge: vi.fn(async () => null),
          },
        },
        edgeEnv
      );

      // 1. MISS uses narrow projection (not "*") and stores under dedicated edge:campaigns:v1:* key
      const missRes = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns" }
      );
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get("x-cache")).toBe("MISS");
      const etag1 = missRes.headers.get("etag");
      expect(etag1).toMatch(/^W\/"[a-f0-9]{16}"$/);
      expect(setKeys).toEqual([`edge:campaigns:v1:${email}`]);
      expect(redisStrings.has(`user:campaigns:${email}`)).toBe(false);
      const addsactiveSel = selectCalls.find((c) => c.table === "addsactive");
      expect(addsactiveSel?.columns).not.toBe("*");
      expect(addsactiveSel?.columns).toContain("impression_count");

      // 2. HIT skips DB queries completely and returns 304 when ETag matches even 2s later (rotating send token!)
      tableHits.clear();
      vi.setSystemTime(new Date("2026-12-25T10:00:03.000Z"));
      const hit304 = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", {
          method: "POST",
          headers: { "if-none-match": etag1! },
        }),
        { action: "list_campaigns" }
      );
      expect(hit304.status).toBe(304);
      expect(hit304.headers.get("x-cache")).toBe("HIT");
      expect(tableHits.size).toBe(0);

      // 3. Live Redis delta overlaid on HIT without touching DB
      redisHashes.set("buffer:{ad_impressions}", new Map([[ad3, "5"]]));
      redisHashes.set("buffer:{clicks_whatsapp}", new Map([[ad3, "2"]]));
      redisHashes.set("buffer:{ad_bookmark_deltas}", new Map([[ad3, "3"]]));

      const hitLive = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", {
          method: "POST",
          headers: { "if-none-match": etag1! },
        }),
        { action: "list_campaigns" }
      );
      expect(hitLive.status).toBe(200);
      expect(hitLive.headers.get("x-cache")).toBe("HIT");
      expect(tableHits.size).toBe(0);
      const liveJson = await hitLive.json();
      const liveAd3 = liveJson.adsActive.find((a: any) => a.id === ad3);
      expect(liveAd3.impression_count).toBe(15);
      expect(liveAd3.clicks_whatsapp).toBe(2);
      expect(liveAd3.bookmark_count).toBe(5);
      expect(liveJson.analyticsSummary.totalViews).toBe(65); // 60 base + 5 delta
      expect(liveJson.analyticsSummary.totalClicks).toBe(2);

      // 3b. Signed negative bookmark delta (-1 on unbookmark) must decrement bookmark_count cleanly
      redisHashes.set("buffer:{ad_bookmark_deltas}", new Map([[ad3, "-1"]]));
      const hitNegBm = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns" }
      );
      const negBmJson = await hitNegBm.json();
      expect(negBmJson.adsActive.find((a: any) => a.id === ad3).bookmark_count).toBe(1);
      redisHashes.set("buffer:{ad_bookmark_deltas}", new Map([[ad3, "-10"]]));
      const hitClampBm = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns" }
      );
      const clampBmJson = await hitClampBm.json();
      expect(clampBmJson.adsActive.find((a: any) => a.id === ad3).bookmark_count).toBe(0);
      redisHashes.delete("buffer:{ad_bookmark_deltas}");

      // 4. refresh=true bypasses Redis cache and queries DB
      tableHits.clear();
      const refreshRes = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action?refresh=true", { method: "POST" }),
        { action: "list_campaigns", refresh: true }
      );
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.headers.get("x-cache")).toBe("MISS");
      expect(tableHits.get("addsactive")).toBe(1);

      // 5. Cursor pagination on Edge (limit=2 -> page 1 = [ad3, ad2], page 2 = [ad1])
      const ep1Res = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns", limit: 2 }
      );
      const ep1 = await ep1Res.json();
      expect(ep1.adsActive.map((a: any) => a.id)).toEqual([ad3, ad2]);
      expect(ep1.adsHasMore).toBe(true);
      expect(ep1.nextCursor).toBe(ep1.adsNextCursor);

      const ep2Res = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns", limit: 2, cursor: ep1.adsNextCursor }
      );
      const ep2 = await ep2Res.json();
      expect(ep2.adsActive.map((a: any) => a.id)).toEqual([ad1]);
      expect(ep2.adsHasMore).toBe(false);
      expect(ep2.adsNextCursor).toBeNull();
      expect(ep2.analyticsSummary).toBeUndefined();
      expect(ep2.reportsMap).toBeDefined();
      expect(ep2.dismissalsMap).toBeDefined();
      expect(ep2.escalatedReportsMap).toBeDefined();

      // 6. Malformed cursor -> 400
      const badEdge = await handleListCampaigns(
        supabase,
        email,
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns", cursor: "bad-cursor" }
      );
      expect(badEdge.status).toBe(400);

      // 7. Transient primary DB error must NOT poison edge:campaigns:v1 cache
      const setCountBeforeErr = setKeys.length;
      const errSupabase = {
        from: vi.fn((table: string) => {
          const c: any = {
            select: () => c,
            eq: () => c,
            is: () => c,
            in: () => c,
            gte: () => c,
            or: () => c,
            order: () => c,
            limit: () => c,
            then: (resolve: (v: any) => void) =>
              Promise.resolve(
                table === "addsactive"
                  ? { data: null, error: { message: "transient replica timeout" } }
                  : { data: [], count: 0, error: null }
              ).then(resolve),
          };
          return c;
        }),
        rpc: vi.fn(async () => ({ data: {}, error: null })),
      };
      const errRes = await handleListCampaigns(
        errSupabase,
        "erruser@paayh.com",
        new Request("https://edge.local/campaigns-action", { method: "POST" }),
        { action: "list_campaigns" }
      );
      expect(errRes.status).toBe(200);
      expect(setKeys.length).toBe(setCountBeforeErr);
    });

    it("Web and Edge invalidators both delete edge:campaigns:v1:${email}", async () => {
      const cachePoolSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/_shared/categoryPool.ts"),
        "utf8"
      );
      const webCacheSrc = fs.readFileSync(
        path.join(process.cwd(), "lib/utils/cache/campaignsCache.ts"),
        "utf8"
      );
      const engManageSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/engagementManage.ts"),
        "utf8"
      );
      const bookmarkBuffersSrc = fs.readFileSync(
        path.join(process.cwd(), "lib/bookmarks/bookmarkBuffers.ts"),
        "utf8"
      );
      expect(webCacheSrc).toContain("edge:campaigns:v1:");
      expect(cachePoolSrc).toContain("edge:campaigns:v1:");
      expect(engManageSrc).toContain("edge:campaigns:v1:");
      expect(bookmarkBuffersSrc).toContain("edge:campaigns:v1:");
    });
  });

  describe("4. Web IAB/MRC viewability (>=50% pixels, >=1000ms continuous, no scroll-out/unmount instant seen)", () => {
    it("isEntryIabMrcViewable strictly enforces >=50% with safe tall-card fallback only when cardHeight > rootHeight", () => {
      expect(IAB_MRC_MIN_VISIBILITY_RATIO).toBe(0.5);
      expect(IAB_MRC_CONTINUOUS_DWELL_MS).toBe(1000);

      // Not intersecting -> false
      expect(isEntryIabMrcViewable({ isIntersecting: false, intersectionRatio: 1 })).toBe(false);

      // Normal card (height 300 in 800 viewport): 49% -> false, 50% -> true
      expect(
        isEntryIabMrcViewable({
          isIntersecting: true,
          intersectionRatio: 0.49,
          boundingClientRect: { height: 300 },
          intersectionRect: { height: 147 },
          rootBounds: { height: 800 },
        })
      ).toBe(false);
      expect(
        isEntryIabMrcViewable({
          isIntersecting: true,
          intersectionRatio: 0.5,
          boundingClientRect: { height: 300 },
          intersectionRect: { height: 150 },
          rootBounds: { height: 800 },
        })
      ).toBe(true);

      // Tall card (height 1200 > 800 viewport): 399px -> false, 400px (50% of viewport) -> true
      expect(
        isEntryIabMrcViewable({
          isIntersecting: true,
          intersectionRatio: 0.33,
          boundingClientRect: { height: 1200 },
          intersectionRect: { height: 399 },
          rootBounds: { height: 800 },
        })
      ).toBe(false);
      expect(
        isEntryIabMrcViewable({
          isIntersecting: true,
          intersectionRatio: 0.34,
          boundingClientRect: { height: 1200 },
          intersectionRect: { height: 400 },
          rootBounds: { height: 800 },
        })
      ).toBe(true);
    });

    it("AdCard.tsx uses isPlatformViewable (>=50%) + IAB_MRC_CONTINUOUS_DWELL_MS and removed scroll-out/unmount instant seen firing", () => {
      const adCardSrc = fs.readFileSync(
        path.join(process.cwd(), "components/ui/AdCard.tsx"),
        "utf8"
      );
      expect(adCardSrc).toContain("IAB_MRC_CONTINUOUS_DWELL_MS");
      expect(adCardSrc).toContain("if (!isPlatformViewable || autoSeenDispatchedRef.current) return;");
      expect(adCardSrc).not.toContain("wasViewableForAutoSeenRef");
      expect(adCardSrc).not.toContain("triggerAutoSeenOnceRef");
      expect(adCardSrc).not.toContain("const isCardViewableNow = isCardVisible || isPlatformViewable;");
      expect(adCardSrc).toContain("!isBookmarkView && !isOwner && !hasEarnButton");
    });
  });
});
