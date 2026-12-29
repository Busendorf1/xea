import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";
import ts from "typescript";

const mockRpc = vi.fn<(...args: unknown[]) => unknown>();
const mockRedisDel = vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
const mockRedisSet = vi.fn<(...args: unknown[]) => Promise<string>>(async () => "OK");
const mockRedisEval = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRedisGet = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => null);
const mockRedisMget = vi.fn<(...args: unknown[]) => Promise<Array<string | null>>>(async (...keys: unknown[]) =>
  keys.map(() => null)
);
const mockPipeExec = vi.fn(async () => []);
const mockPipeSet = vi.fn(() => ({ set: mockPipeSet, exec: mockPipeExec }));
const mockRedisPipeline = vi.fn(() => ({ set: mockPipeSet, exec: mockPipeExec }));
const mockGetAuthEmail = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => "owner@paayh.com");
const mockResolveUserId = vi.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => "11111111-1111-4111-8111-111111111111"
);
const mockCheckRateLimit = vi.fn<(...args: unknown[]) => Promise<{ allowed: boolean }>>(
  async () => ({ allowed: true })
);

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: { rpc: (...args: unknown[]) => mockRpc(...args) },
  supabaseReadOnly: { rpc: (...args: unknown[]) => mockRpc(...args) },
}));

vi.mock("@/lib/redis", () => ({
  default: {
    get: (...args: unknown[]) => mockRedisGet(...args),
    mget: (...args: unknown[]) => mockRedisMget(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
    del: (...args: unknown[]) => mockRedisDel(...args),
    pipeline: () => mockRedisPipeline(),
  },
  isRedisReady: () => true,
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: (...args: unknown[]) => mockGetAuthEmail(...args),
}));

vi.mock("@/lib/auth/userIdResolver", () => ({
  resolveUserIdByEmail: (...args: unknown[]) => mockResolveUserId(...args),
}));

vi.mock("@/lib/edgeRateLimit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}));

import crypto from "node:crypto";
import redisConnection from "@/lib/redis";
import {
  clearSavedAudienceForAdvertiser,
  getActiveRetargetAdvertiserIds,
  getSavedAudienceFilteredCount,
  getSavedAudienceSummary,
  invalidateSavedAudienceCacheByEmail,
  invalidateSavedAudienceCacheForAdvertiser,
  matchViewerSavedAudiences,
} from "../ads/savedAudienceServer";
import { DELETE as deleteSavedAudienceRoute } from "../../app/api/campaigns/saved-audience/route";
import { getCampaignDaysInfo } from "../../components/MyAds/adUtils";
import { NextRequest } from "next/server";

function loadEdgeModule(relPath: string, mocks: Record<string, unknown>) {
  const root = process.cwd();
  const absPath = path.join(root, relPath);
  const src = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, any> };
  const nativeReq = Module.createRequire(absPath);
  const req = (id: string) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    return nativeReq(id);
  };
  const fn = new Function("require", "module", "exports", "__filename", "__dirname", outputText);
  fn(req, mod, mod.exports, absPath, path.dirname(absPath));
  return mod.exports;
}

describe("Saved Audience O(1) Clear & Visibility Gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisGet.mockResolvedValue(null);
    mockRedisMget.mockImplementation(async (...keys: unknown[]) => keys.map(() => null));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("migration enforces O(1) epoch clear, clear_epoch race protection, cross-path cleared_at guards, and schema reload", () => {
    const sqlPath = path.join(
      process.cwd(),
      "supabase/migrations/20261229020000_saved_audience_clear_and_visibility.sql"
    );
    expect(fs.existsSync(sqlPath)).toBe(true);
    const sql = fs.readFileSync(sqlPath, "utf8");

    expect(sql).toContain("ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ NULL");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS hidden_until_completion BOOLEAN NOT NULL DEFAULT TRUE");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS has_completed_ad BOOLEAN NOT NULL DEFAULT FALSE");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS audience_version BIGINT NOT NULL DEFAULT 1");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS clear_epoch BIGINT NOT NULL DEFAULT 0");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.clear_advertiser_audience");
    expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.advertiser_audience\s+WHERE/i);
    expect(sql).toContain("trg_reveal_saved_audience_on_ad_complete");
    expect(sql).toContain("trg_reveal_saved_audience_on_completed_insert");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.clear_advertiser_audience");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.reveal_advertiser_saved_audience_on_complete() FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("a.last_seen_at > st.cleared_at");
    expect(sql).toContain("v_was_stale := TRUE");
    expect(sql).toContain("WHERE public.advertiser_audience_stats_shards.clear_epoch <= EXCLUDED.clear_epoch");
    expect(sql).toContain("WHERE d.clear_epoch >= COALESCE(st.clear_epoch, 0)");
    expect(sql).toContain("HAVING SUM(s.total_delta) > 0");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.flush_advertiser_audience_stats_shards_batch(");
    expect(sql).toContain("WHEN lock_not_available OR deadlock_detected THEN");
    expect(sql).toContain("FROM unnest(v_adv_ids) AS u(adv_id)");
    expect(sql).toContain("IF v_clear_epoch_now > v_clear_epoch THEN");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_impression()");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.delete_advertiser_audience_for_user(");
    expect(sql).toContain("WHERE st.cleared_at IS NULL OR d.last_seen_at > st.cleared_at");
    expect(sql).toContain("SELECT COALESCE((SELECT COUNT(*)::INT FROM del_v), 0)::INT");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(");
    expect(sql).toContain("v_hold_strict_targeting");
    expect(sql).toContain("v_is_final_seen_completion");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
    // Reveal guards: skip paused, 0-impression (safe cast), rejected/blocked/cancelled/deactivated/banned closures
    expect(sql).toContain("COALESCE((to_jsonb(NEW)->>'is_paused')::boolean, FALSE)");
    expect(sql).toContain("to_jsonb(NEW)->>'impression_count'");
    expect(sql).toContain(") <= 0");
    expect(sql).toContain("~ '^(REJECTED|BLOCKED|CANCELLED|DEACTIVATED|BANNED):'");
    expect(sql).toContain("IN ('cancelled', 'canceled', 'rejected', 'blocked', 'deactivated', 'banned')");
    // Defense-in-depth mask sanitization on paayh_saved_audience_row_matches
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.paayh_saved_audience_row_matches(");
    expect(sql).toContain("& ~v_include");
    // Unbounded active retarget advertiser RPC
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.get_active_retarget_advertiser_ids()");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_active_retarget_advertiser_ids() FROM PUBLIC, anon, authenticated;");
    // apply_advertiser_audience_event clear race fixes:
    // 1. fast-path rollback clamps both last_seen_at and last_engaged_at and checks first_seen_at
    expect(sql).toContain("v_force_stale_reset := TRUE;");
    expect(sql).toContain("IF v_add = 0 AND v_vdelta = 0 THEN");
    expect(sql).toContain("v_orig_flags");
    expect(sql).toContain("WHEN p_is_engaged AND a.last_engaged_at = v_ts THEN v_cleared_at_now");
    expect(sql).toContain("AND (a.first_seen_at IS NULL OR a.first_seen_at <= v_cleared_at_now)");
    // 2. slow-path post-UPDATE clear_epoch re-check runs BEFORE the zero-delta early return
    const applyFnStart = sql.indexOf("CREATE OR REPLACE FUNCTION public.apply_advertiser_audience_event(");
    const applyFnBody = sql.slice(applyFnStart, sql.indexOf("-- 5. Update O(1) Summary RPC", applyFnStart));
    const postUpdateEpochCheckIdx = applyFnBody.indexOf(
      "-- Re-verify clear_epoch BEFORE any early return or shard INSERT"
    );
    const zeroDeltaReturnIdx = applyFnBody.indexOf(
      "IF v_d_total = 0 AND v_d_viewed = 0 AND v_d_clicked = 0"
    );
    expect(postUpdateEpochCheckIdx).toBeGreaterThan(-1);
    expect(zeroDeltaReturnIdx).toBeGreaterThan(postUpdateEpochCheckIdx);
    // 3. engaged-index count query checks both last_engaged_at and last_seen_at against v_cleared_at
    expect(sql).toContain("a.last_engaged_at > v_cleared_at AND a.last_seen_at > v_cleared_at");
    // Ensure dollar-quoted PL/pgSQL bodies are balanced and never corrupted to single-$
    const dollarTokens = (sql.match(/\$\$/g) || []).length;
    expect(dollarTokens % 2).toBe(0);
    expect(dollarTokens).toBeGreaterThanOrEqual(26);
    expect(sql).not.toMatch(/AS \$(?!\$)/);
    expect((sql.match(/^BEGIN;/gm) || []).length).toBe(1);
    expect((sql.match(/^COMMIT;/gm) || []).length).toBe(1);
  });

  it("clearSavedAudienceForAdvertiser calls O(1) RPC, purges L1, updates Redis version/summary without SCAN/KEYS", async () => {
    const advId = "11111111-1111-4111-8111-111111111111";
    const clearedAt = "2026-12-29T00:25:00.000Z";
    mockRpc.mockResolvedValueOnce({
      data: { success: true, clearedAt, hidden: true, hasCompletedAd: false, audienceVersion: 3 },
      error: null,
    });

    const res = await clearSavedAudienceForAdvertiser(advId);
    expect(res.success).toBe(true);
    expect(res.audienceVersion).toBe(3);
    expect(res.summary?.hidden).toBe(true);
    expect(res.summary?.totalCount).toBe(0);
    expect(mockRpc).toHaveBeenCalledWith("clear_advertiser_audience", { p_advertiser_id: advId });
    expect(mockRedisSet).toHaveBeenCalledWith(
      `aud:summary:v1:${advId}`,
      expect.stringContaining('"hidden":true'),
      "EX",
      60
    );
    expect(mockRedisSet).toHaveBeenCalledWith(`aud:ver:v1:${advId}`, "3", "EX", 86400 * 30);

    // Subsequent summary read hits L1 cache -> 0 extra DB round trips
    mockRpc.mockClear();
    const sumAfter = await getSavedAudienceSummary(advId);
    expect(mockRpc).not.toHaveBeenCalled();
    expect(sumAfter.available).toBe(true);
    expect(sumAfter.summary.hidden).toBe(true);
    expect(sumAfter.summary.totalCount).toBe(0);
  });

  it("Web Redis count/summary/match keys respect aud:ver:v1:, avoid :v1: poisoning, and ignore expired L1", async () => {
    vi.useFakeTimers();
    const advId = "22222222-2222-4222-8222-222222222222";
    const viewerId = "33333333-3333-4333-8333-333333333333";

    // Cold L1: aud:ver:v1: = "5" -> count key MUST use :v5:, never :v1:
    mockRedisGet.mockImplementation(async (key: unknown) => {
      if (key === `aud:ver:v1:${advId}`) return "5";
      return null;
    });
    mockRpc.mockImplementation(async (name: unknown) => {
      if (name === "get_advertiser_audience_summary") {
        return {
          data: { totalCount: 12, viewedCount: 12, hidden: false, audienceVersion: 6 },
          error: null,
        };
      }
      if (name === "get_advertiser_audience_count") {
        return {
          data: { count: 4, isEstimate: false, capped: false, audienceVersion: 7 },
          error: null,
        };
      }
      if (name === "match_viewer_saved_audiences") {
        return {
          data: [
            {
              advertiser_id: advId,
              flags: 1,
              cta_mask: 0,
              category_mask: 0,
              view_count: 1,
              last_seen_at: "2026-12-29T01:00:00.000Z",
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });

    // Summary fast-path fetches fresh summary (version 6) -> writes :v6:, NOT :v1: or :v5:
    const fast = await getSavedAudienceFilteredCount(advId, { includeMask: 0 });
    expect(fast.count).toBe(12);
    expect(
      mockRedisSet.mock.calls.some(
        (c) => typeof c[0] === "string" && c[0].startsWith(`aud:cnt:v1:${advId}:v6:`)
      )
    ).toBe(true);
    expect(
      mockRedisSet.mock.calls.some(
        (c) => typeof c[0] === "string" && c[0].startsWith(`aud:cnt:v1:${advId}:v1:`)
      )
    ).toBe(false);

    // Advance clock past L1 TTL so summary cache is expired
    mockRedisSet.mockClear();
    mockRedisGet.mockImplementation(async (key: unknown) => {
      if (key === `aud:ver:v1:${advId}`) return "7";
      return null;
    });
    vi.advanceTimersByTime(25_000);

    // Multi-variable combo uses authoritative version 7 from RPC and writes :v7:
    const combo = await getSavedAudienceFilteredCount(advId, {
      includeMask: 1,
      recencyDays: 7,
      ctaMask: 1,
    });
    expect(combo.count).toBe(4);
    expect(
      mockRedisSet.mock.calls.some(
        (c) => typeof c[0] === "string" && c[0].startsWith(`aud:cnt:v1:${advId}:v7:`)
      )
    ).toBe(true);

    // Stale Redis summary (v2) vs newer aud:ver:v1: (v7) forces DB refetch on cold L1
    await invalidateSavedAudienceCacheForAdvertiser(advId);
    vi.advanceTimersByTime(25_000); // expire refreshed L1 summary
    mockRpc.mockClear();
    mockRedisMget.mockResolvedValueOnce([
      JSON.stringify({ totalCount: 999, hidden: false, audienceVersion: 2 }),
      "7",
    ]);
    const refreshed = await getSavedAudienceSummary(advId);
    expect(mockRpc).toHaveBeenCalledWith("get_advertiser_audience_summary", {
      p_advertiser_id: advId,
    });
    expect(refreshed.summary.totalCount).toBe(12);

    // Completion reveal cache invalidation by email deletes summary, refreshes authoritative version,
    // and NEVER deletes aud:ver:v1: (preventing cold pods from regressing to pre-clear :v1: keys)
    mockRedisDel.mockClear();
    mockRedisSet.mockClear();
    mockRpc.mockImplementationOnce(async () => ({
      data: { totalCount: 15, viewedCount: 15, hidden: false, audienceVersion: 8 },
      error: null,
    }));
    await invalidateSavedAudienceCacheByEmail("owner@paayh.com");
    expect(mockRedisDel).toHaveBeenCalledWith("aud:summary:v1:11111111-1111-4111-8111-111111111111");
    expect(mockRedisDel).not.toHaveBeenCalledWith("aud:ver:v1:11111111-1111-4111-8111-111111111111");
    expect(mockRedisSet).toHaveBeenCalledWith("aud:ver:v1:11111111-1111-4111-8111-111111111111", "8", "EX", 86400 * 30);
    expect(mockRedisSet).toHaveBeenCalledWith(
      "aud:summary:v1:11111111-1111-4111-8111-111111111111",
      expect.stringContaining('"hidden":false'),
      "EX",
      60
    );

    // Match lookup versions Redis keys with :v{ver} after cold L1 reads aud:ver:v1:
    // (DB refresh returns null/error here so aud:ver:v1: stays safely untouched and Redis returns v7)
    mockRpc.mockImplementationOnce(async () => ({ data: null, error: { code: "PGRST202" } }));
    await invalidateSavedAudienceCacheForAdvertiser(advId);
    mockPipeSet.mockClear();
    mockRedisMget.mockImplementation(async (...keys: unknown[]) => {
      if (keys[0] === `aud:ver:v1:${advId}`) return ["7"];
      return keys.map(() => null);
    });
    await matchViewerSavedAudiences(viewerId, [advId], undefined, { useCache: true });
    expect(
      mockPipeSet.mock.calls.some(
        (c) => (c as unknown[])[0] === `aud:match:v1:${viewerId}:${advId}:v7`
      )
    ).toBe(true);
  });

  it("Edge clearSavedAudienceEdge, handleClearSavedAudienceEdge, count versioning, and match versioning work end-to-end", async () => {
    const advId = "44444444-4444-4444-8444-444444444444";
    const viewerId = "55555555-5555-4555-8555-555555555555";
    const redisStore = new Map<string, string>();
    const pipelineCalls: Array<Array<Array<string | number>>> = [];
    const deletedKeys: string[] = [];

    const mockRateLimit = {
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        pipelineCalls.push(cmds);
        return cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "GET") {
            return { result: redisStore.get(String(cmd[1])) ?? null };
          }
          if (op === "SET") {
            redisStore.set(String(cmd[1]), String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            redisStore.delete(String(cmd[1]));
            return { result: 1 };
          }
          if (op === "EVAL") {
            const key = String(cmd[3]);
            const nextVal = Number(cmd[4] || 0);
            const curVal = Number(redisStore.get(key) || 0);
            if (nextVal > curVal) {
              redisStore.set(key, String(nextVal));
              return { result: nextVal };
            }
            return { result: curVal };
          }
          return { result: null };
        });
      },
      delEdgeRedisKeys: async (keys: string[]) => {
        deletedKeys.push(...keys);
        for (const k of keys) redisStore.delete(k);
      },
    };

    const edgeShared = loadEdgeModule("supabase/functions/_shared/savedAudience.ts", {
      "./rateLimit.ts": mockRateLimit,
    });
    const edgeHandlers = loadEdgeModule("supabase/functions/campaigns-action/savedAudience.ts", {
      "../_shared/cors.ts": {
        jsonResponse: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
        errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
          new Response(JSON.stringify({ success: false, error, ...extra }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      },
      "../_shared/userIdResolver.ts": {
        resolveUserIdByEmailEdge: async (_db: unknown, email: string) =>
          email === "edge@paayh.com" ? advId : null,
      },
      "../_shared/savedAudience.ts": edgeShared,
    });

    const dbClient = {
      rpc: vi.fn(async (name: string) => {
        if (name === "clear_advertiser_audience") {
          return {
            data: {
              success: true,
              clearedAt: "2026-12-29T02:00:00.000Z",
              hidden: true,
              hasCompletedAd: false,
              audienceVersion: 4,
            },
            error: null,
          };
        }
        if (name === "get_advertiser_audience_summary") {
          return {
            data: { totalCount: 10, viewedCount: 10, hidden: false, audienceVersion: 5 },
            error: null,
          };
        }
        if (name === "match_viewer_saved_audiences") {
          return { data: [], error: null };
        }
        return { data: null, error: null };
      }),
    };

    // Unresolvable account -> 404
    const notFoundRes = await edgeHandlers.handleClearSavedAudienceEdge(dbClient, "missing@paayh.com");
    expect(notFoundRes.status).toBe(404);

    // Pre-migration RPC error -> 503
    const pendingRes = await edgeHandlers.handleClearSavedAudienceEdge(
      {
        rpc: async () => ({ data: null, error: { code: "PGRST202", message: "Could not find function" } }),
      },
      "edge@paayh.com"
    );
    expect(pendingRes.status).toBe(503);

    // Success -> 200 and updates aud:summary:v1: + aud:ver:v1:
    const okRes = await edgeHandlers.handleClearSavedAudienceEdge(dbClient, "edge@paayh.com");
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.success).toBe(true);
    expect(okJson.audienceVersion).toBe(4);
    expect(okJson.summary.hidden).toBe(true);
    expect(redisStore.get(`aud:ver:v1:${advId}`)).toBe("4");

    // Completion invalidation deletes summary ONLY (never deletes aud:ver:v1:), and when dbClient
    // is passed it refreshes both summary & authoritative version.
    deletedKeys.length = 0;
    await edgeShared.invalidateSavedAudienceCacheForAdvertiserEdge(advId);
    expect(deletedKeys).toContain(`aud:summary:v1:${advId}`);
    expect(deletedKeys).not.toContain(`aud:ver:v1:${advId}`);
    expect(redisStore.get(`aud:ver:v1:${advId}`)).toBe("4");

    await edgeShared.invalidateSavedAudienceCacheForAdvertiserEdge(advId, dbClient);
    expect(redisStore.get(`aud:ver:v1:${advId}`)).toBe("5");
    expect(redisStore.get(`aud:summary:v1:${advId}`)).toContain('"totalCount":10');

    // Cold L1 count lookup uses version 5 after summary fetch, never poisoning :v1:,
    // and uses SHA-256 24-hex hash matching Web aud:cnt:v1: key format.
    const expectedHash = crypto.createHash("sha256").update("0:0:0:0:0:0:1").digest("hex").slice(0, 24);
    await edgeShared.invalidateSavedAudienceCacheForAdvertiserEdge(advId);
    const cntRes = await edgeShared.getSavedAudienceFilteredCountCachedEdge(dbClient, advId, {
      includeMask: 0,
    });
    expect(cntRes.count).toBe(10);
    expect(redisStore.has(`aud:cnt:v1:${advId}:v5:${expectedHash}`)).toBe(true);
    expect(
      Array.from(redisStore.keys()).some((k) => k.startsWith(`aud:cnt:v1:${advId}:v1:`))
    ).toBe(false);

    // Monotonic Edge version guard: stale summary (v2) must NEVER regress Redis or L1 version (v5)
    await edgeShared.invalidateSavedAudienceCacheForAdvertiserEdge(advId);
    const staleDbClient = {
      rpc: vi.fn(async (name: string) => {
        if (name === "get_advertiser_audience_summary") {
          return {
            data: { totalCount: 1, viewedCount: 1, hidden: false, audienceVersion: 2 },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
    };
    await edgeShared.getSavedAudienceSummaryCachedEdge(staleDbClient, advId);
    expect(redisStore.get(`aud:ver:v1:${advId}`)).toBe("5");

    // Edge getActiveRetargetAdvertiserIdsEdge uses RPC first and paginates/filters fallback
    const rpcAdvDb = {
      rpc: vi.fn(async (name: string) =>
        name === "get_active_retarget_advertiser_ids"
          ? { data: [advId, "bad-id"], error: null }
          : { data: null, error: null }
      ),
    };
    const activeFromRpc = await edgeShared.getActiveRetargetAdvertiserIdsEdge(rpcAdvDb, {
      useCache: false,
    });
    expect(activeFromRpc).toEqual([advId]);

    const otherAdvId = "66666666-6666-4666-8666-666666666666";
    const blockedAdvId = "77777777-7777-4777-8777-777777777777";
    const page1Rows = Array.from({ length: 1000 }, (_, i) => ({
      id: `id-${i}`,
      retarget_spec: { advertiserId: i === 0 ? advId : i === 1 ? blockedAdvId : advId },
      admin_statement: i === 1 ? "REJECTED:policy" : null,
    }));
    const page2Rows = [
      { id: "id-1000", retarget_spec: { advertiserId: otherAdvId }, admin_statement: "APPROVED:2026-12-01" },
    ];
    const fallbackDb = {
      from: () => {
        const chain: Record<string, any> = {
          select: () => chain,
          is: () => chain,
          or: () => chain,
          not: () => chain,
          order: () => chain,
          range: async (from: number) => ({
            data: from === 0 ? page1Rows : page2Rows,
            error: null,
          }),
        };
        return chain;
      },
    };
    const activeFromPages = await edgeShared.getActiveRetargetAdvertiserIdsEdge(fallbackDb, {
      useCache: false,
    });
    expect(activeFromPages).toEqual([advId, otherAdvId]);

    // Match lookup writes versioned :v5 key
    await edgeShared.matchViewerSavedAudiencesEdge(viewerId, [advId], dbClient, { useCache: true });
    expect(redisStore.has(`aud:match:v1:${viewerId}:${advId}:v5`)).toBe(true);
  });

  it("DELETE /api/campaigns/saved-audience returns 401 unauth, 503 pre-migration, and 200 on success", async () => {
    const req = new NextRequest("http://localhost/api/campaigns/saved-audience", { method: "DELETE" });

    mockGetAuthEmail.mockResolvedValueOnce(null);
    const unauth = await deleteSavedAudienceRoute(req);
    expect(unauth.status).toBe(401);

    mockGetAuthEmail.mockResolvedValueOnce("owner@paayh.com");
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function public.clear_advertiser_audience" },
    });
    const pending = await deleteSavedAudienceRoute(req);
    expect(pending.status).toBe(503);

    mockGetAuthEmail.mockResolvedValueOnce("owner@paayh.com");
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        clearedAt: "2026-12-29T00:30:00.000Z",
        hidden: true,
        hasCompletedAd: false,
        audienceVersion: 4,
      },
      error: null,
    });
    const ok = await deleteSavedAudienceRoute(req);
    expect(ok.status).toBe(200);
    const json = await ok.json();
    expect(json.success).toBe(true);
    expect(json.summary.hidden).toBe(true);
    expect(json.summary.totalCount).toBe(0);
  });

  it("Web getCampaignDaysInfo honors optional isActive guard matching Mobile rollover helper", () => {
    const startIso = "2026-12-20T00:00:00.000Z";
    const pastEndNow = Date.parse("2026-12-25T00:00:00.000Z");
    const ad = {
      id: "ad-1",
      created_at: startIso,
      approved_at: startIso,
      campaign_days: 2,
      impressions: 1000,
      impression_count: 100,
      cost_per_impression: 10,
      is_admin_post: false,
    } as any;

    // Default behavior unchanged (active -> rollover)
    expect(getCampaignDaysInfo(ad, pastEndNow).isRollover).toBe(true);
    // Inactive (paused/pending) -> no rollover
    const inactive = getCampaignDaysInfo(ad, pastEndNow, { isActive: false });
    expect(inactive.isRollover).toBe(false);
    expect(inactive.rolloverDays).toBe(0);
    expect(inactive.remaining).toBe(0);
  });

  it("Edge action classification, rate limits, and Web/Mobile UI guards are wired", () => {
    const webUi = fs.readFileSync(
      path.join(process.cwd(), "components/Ad/SavedAudienceSection.tsx"),
      "utf8"
    );
    const edgeFn = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/index.ts"),
      "utf8"
    );
    const mobileUi = fs.readFileSync(
      "C:\\Users\\USER\\Desktop\\xea-mobile\\components\\campaigns\\SavedAudienceCard.tsx",
      "utf8"
    );
    const mobileApi = fs.readFileSync(
      "C:\\Users\\USER\\Desktop\\xea-mobile\\lib\\api\\savedAudienceApi.ts",
      "utf8"
    );

    expect(webUi).toContain("shouldHideSection");
    expect(webUi).toContain("isEditingActive");
    expect(webUi).toContain("if (!summaryLoaded || !available || !value || isEditingActive) return;");
    expect(webUi).toContain("onChangeRef.current(null)");
    expect(webUi).toContain("Clear Saved Audience?");
    expect(webUi).toContain("Clear Audience");

    expect(edgeFn).toContain('"saved_audience_clear"');
    const readSetMatch = edgeFn.match(/const CAMPAIGN_READ_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
    expect(readSetMatch?.[1]).toContain('"saved_audience_summary"');
    expect(readSetMatch?.[1]).toContain('"saved_audience_count"');
    expect(edgeFn).toContain('action === "saved_audience_clear" ? 10 : 90');

    expect(mobileUi).toContain("shouldHideCard");
    expect(mobileUi).toContain("isEditingActive");
    expect(mobileUi).toContain("if (!summaryLoaded || !available || !value || isEditingActive) return;");
    expect(mobileUi).toContain("onChangeRef.current(null)");
    expect(mobileUi).toContain("Clear Saved Audience?");
    expect(mobileUi).toContain("clearSavedAudienceApi");
    expect(mobileApi).toContain("saved_audience_clear");

    // Verify all 4 submission paths check hidden/empty strip BEFORE rejecting stale autoBroaden: false
    for (const rel of [
      "app/api/adsubmit/route.ts",
      "app/api/campaigns/submit/route.ts",
      "app/api/campaigns/create/route.ts",
      "supabase/functions/campaigns-action/manageAds.ts",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      const stripIdx = src.indexOf("strippedStaleRetarget = true");
      const rejectIdx = src.indexOf("if (!strippedStaleRetarget && retargetDeclined)");
      expect(stripIdx).toBeGreaterThan(-1);
      expect(rejectIdx).toBeGreaterThan(stripIdx);
    }

    // Verify Math.max cap override AND Math.max dailyUserCap on both Web and Edge feed evaluators
    const feedWeb = fs.readFileSync(
      path.join(process.cwd(), "app/api/feed/feedCandidateResolver.ts"),
      "utf8"
    );
    const feedEdge = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/feedAds.ts"),
      "utf8"
    );
    expect(feedWeb).toContain("Math.max(plan.effectiveUserCap, savedDecision!.effectiveCapOverride!)");
    expect(feedEdge).toContain("Math.max(plan.effectiveUserCap, savedDecision!.effectiveCapOverride!)");
    expect(feedWeb).toContain("Math.max(plan.dailyUserCap, savedDailyUserCap)");
    expect(feedEdge).toContain("Math.max(plan.dailyUserCap, savedDailyUserCap)");

    // Verify RETARGET_ONLY enforcement across all 5 non-feed write paths
    for (const rel of [
      "app/api/seen/route.ts",
      "lib/earn/claimFallback.ts",
      "supabase/functions/campaigns-action/engagementSeenClick.ts",
      "supabase/functions/earn-payout/engagementActions.ts",
      "supabase/functions/earn-payout/claimFallback.ts",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src).toContain('"RETARGET_ONLY"');
    }
    for (const rel of [
      "supabase/functions/campaigns-action/engagementSeenClick.ts",
      "supabase/functions/earn-payout/engagementActions.ts",
      "supabase/functions/earn-payout/claimFallback.ts",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src).toContain("rCanBroadenNow");
      expect(src).toContain("graceOk");
      expect(src).toContain("rSpec.includeNew === true || rSpec.include_new === true");
      expect(src).not.toContain("Boolean(rSpec.includeNew ?? rSpec.include_new)");
    }

    // Verify active retarget cache invalidation on admin & payment activators
    for (const rel of [
      "lib/admin/adminCampaignAdActions.ts",
      "lib/admin/adminCampaignEditAndDirect.ts",
      "lib/payment/processPaymentAdActions.ts",
      "lib/payment/walletPayActivations.ts",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src).toContain("invalidateActiveRetargetAdvertisersCache()");
    }
    // Verify adminCampaignEditAndDirect invalidates AFTER addsactive update/insert, never before
    const adminEditSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/admin/adminCampaignEditAndDirect.ts"),
      "utf8"
    );
    const editFnStart = adminEditSrc.indexOf("export async function handleSaveAdEdit(");
    const directFnStart = adminEditSrc.indexOf("export async function handleDirectPostAd(");
    const editFnBody = adminEditSrc.slice(editFnStart, directFnStart);
    const directFnBody = adminEditSrc.slice(directFnStart);
    expect(editFnBody.indexOf("invalidateActiveRetargetAdvertisersCache()")).toBeGreaterThan(
      editFnBody.indexOf('.from("addsactive").update(fieldsToUpdate)')
    );
    expect(directFnBody.indexOf("invalidateActiveRetargetAdvertisersCache()")).toBeGreaterThan(
      directFnBody.indexOf("if (directAdErr) throw directAdErr;")
    );
    expect(
      fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/_shared/paymentResourceActivator.ts"),
        "utf8"
      )
    ).toContain("invalidateActiveRetargetAdvertisersEdge()");

    // Verify active-edit clear UX renders remove pill when hidden/empty + isEditingActive && value
    expect(webUi).toContain("if (isEditingActive && value)");
    expect(mobileUi).toContain("if (isEditingActive && value)");
  });

  it("Web getActiveRetargetAdvertiserIds uses RPC first and paginates/filters REJECTED/BLOCKED fallback", async () => {
    const advA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const advB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const advBlocked = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    const rpcDb = {
      rpc: vi.fn(async (name: string) =>
        name === "get_active_retarget_advertiser_ids"
          ? { data: [advA, "not-a-uuid", advA], error: null }
          : { data: null, error: null }
      ),
    };
    expect(await getActiveRetargetAdvertiserIds(rpcDb, { bypassCache: true })).toEqual([advA]);

    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: `row-${i}`,
      retarget_spec: { advertiserId: i === 5 ? advBlocked : advA },
      admin_statement: i === 5 ? "BLOCKED:fraud" : null,
    }));
    const page2 = [
      { id: "row-1000", retarget_spec: { advertiserId: advB }, admin_statement: null },
    ];
    const fallbackDb = {
      from: () => {
        const chain: Record<string, any> = {
          select: () => chain,
          is: () => chain,
          or: () => chain,
          not: () => chain,
          order: () => chain,
          range: async (from: number) => ({
            data: from === 0 ? page1 : page2,
            error: null,
          }),
        };
        return chain;
      },
    };
    expect(await getActiveRetargetAdvertiserIds(fallbackDb, { bypassCache: true })).toEqual([
      advA,
      advB,
    ]);
  });

  it("Web monotonic version guard prevents stale in-flight summary read from regressing L1 or Redis version", async () => {
    const advId = "88888888-8888-4888-8888-888888888888";
    const verStore = new Map<string, number>();
    const conn = redisConnection as unknown as Record<string, unknown>;
    mockRedisEval.mockImplementation(async (...args: unknown[]) => {
      const key = String(args[2]);
      const nxt = Number(args[3] || 0);
      const cur = verStore.get(key) ?? 0;
      if (nxt > cur) {
        verStore.set(key, nxt);
        return nxt;
      }
      return cur;
    });
    conn.eval = (...args: unknown[]) => mockRedisEval(...args);
    try {
      // Prime L1 + Redis at version 9
      mockRpc.mockResolvedValueOnce({
        data: { success: true, clearedAt: "2026-12-29T05:00:00.000Z", hidden: true, audienceVersion: 9 },
        error: null,
      });
      await clearSavedAudienceForAdvertiser(advId);
      expect(verStore.get(`aud:ver:v1:${advId}`)).toBe(9);
      expect(mockRedisEval).toHaveBeenCalledTimes(1);
      expect(String(mockRedisEval.mock.calls[0]?.[0] || "")).toContain("if nxt > cur");

      // Simulate stale DB summary v2 arriving after invalidate -> Redis Lua AND L1 MUST keep v9
      mockRpc.mockResolvedValueOnce({
        data: { totalCount: 99, hidden: false, audienceVersion: 2 },
        error: null,
      });
      await invalidateSavedAudienceCacheForAdvertiser(advId);
      expect(verStore.get(`aud:ver:v1:${advId}`)).toBe(9);
      mockRedisMget.mockResolvedValueOnce([
        JSON.stringify({ totalCount: 99, hidden: false, audienceVersion: 2 }),
        "9",
      ]);
      mockRpc.mockResolvedValueOnce({
        data: { totalCount: 0, hidden: true, audienceVersion: 9 },
        error: null,
      });
      const afterInv = await getSavedAudienceSummary(advId);
      expect(afterInv.summary.audienceVersion).toBe(9);
      expect(afterInv.summary.hidden).toBe(true);

      // Re-prime L1 at v9 and confirm stale Redis summary v2 does not overwrite L1 v9
      mockRpc.mockResolvedValueOnce({
        data: { success: true, clearedAt: "2026-12-29T05:05:00.000Z", hidden: true, audienceVersion: 9 },
        error: null,
      });
      await clearSavedAudienceForAdvertiser(advId);
      mockRedisMget.mockResolvedValueOnce([
        JSON.stringify({ totalCount: 99, hidden: false, audienceVersion: 2 }),
        null,
      ]);
      mockRpc.mockClear();
      const res = await getSavedAudienceSummary(advId);
      expect(res.summary.audienceVersion).toBe(9);
      expect(res.summary.hidden).toBe(true);
      expect(mockRpc).not.toHaveBeenCalled();

      // Clear any unconsumed mockRedisMget value left from the L1-hit assertion above
      mockRedisMget.mockReset();
      mockRedisMget.mockImplementation(async (...keys: unknown[]) => keys.map(() => null));

      // Verify advancing L1 version via getSavedAudienceFilteredCount evicts stale lower-version L1 summary
      const advStale = "99999999-9999-4999-8999-999999999999";
      mockRpc.mockResolvedValueOnce({
        data: { totalCount: 55, viewedCount: 55, hidden: false, audienceVersion: 1 },
        error: null,
      });
      const seeded = await getSavedAudienceSummary(advStale);
      expect(seeded.summary.audienceVersion).toBe(1);
      expect(seeded.summary.totalCount).toBe(55);
      // Multi-variable filter bypasses summary fast-path and returns authoritative audienceVersion: 2
      mockRpc.mockResolvedValueOnce({
        data: { count: 0, isEstimate: false, capped: false, audienceVersion: 2 },
        error: null,
      });
      await getSavedAudienceFilteredCount(advStale, {
        includeMask: 1,
        anyMask: 0,
        excludeMask: 0,
        ctaMask: 0,
        categoryMask: 0,
        recencyDays: 7,
        minViews: 2,
      });
      // Next summary read MUST NOT return the stale v1 (totalCount: 55) from L1
      mockRpc.mockResolvedValueOnce({
        data: { totalCount: 0, viewedCount: 0, hidden: true, audienceVersion: 2 },
        error: null,
      });
      const refreshed = await getSavedAudienceSummary(advStale);
      expect(refreshed.summary.audienceVersion).toBe(2);
      expect(refreshed.summary.hidden).toBe(true);
      expect(refreshed.summary.totalCount).toBe(0);
    } finally {
      delete conn.eval;
    }
  });
});
