import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function extractFunctionDef(sql: string, fnName: string): string {
  const marker = `CREATE OR REPLACE FUNCTION public.${fnName}(`;
  const start = sql.indexOf(marker);
  if (start === -1) {
    throw new Error(`Function ${fnName} not found`);
  }
  const end = sql.indexOf("$$;", start);
  if (end === -1) {
    throw new Error(`Function ${fnName} terminator not found`);
  }
  return sql.slice(start, end + 3);
}

const VALID_AD_ID = "11111111-1111-4111-8111-111111111111";
const VALID_REQ_ID = "22222222-2222-4222-8222-222222222222";

describe("Step 1: Sharded Async Pitch Counters & Hot-Row Lock Decoupling", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const mod of [
      "@/lib/utils/dbAdmin",
      "@/lib/bookmarks/bookmarkRestrictionGuard",
      "@/lib/redis",
      "@/lib/impressionBuffer",
      "@/lib/atwBuffer",
      "@/lib/admin/marketTelemetryBuffer",
      "@/lib/bookmarks/bookmarkBuffers",
      "@/lib/analytics/trafficRollupService",
      "@/lib/clickhouse",
      "../../supabase/functions/_shared/cors.ts",
      "../../supabase/functions/_shared/rateLimit.ts",
      "../../supabase/functions/_shared/bookmarkRestrictionGuard.ts",
      "../../supabase/functions/_shared/userIdResolver.ts",
      "../../supabase/functions/campaigns-action/feedProfiles.ts",
    ]) {
      vi.doUnmock(mod);
    }
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  describe("SQL migration 20261228130000_sharded_async_pitch_counters.sql", () => {
    const sqlPath = "supabase/migrations/20261228130000_sharded_async_pitch_counters.sql";

    it("defines zero-PII 16-shard table with RLS & service_role-only grants", () => {
      const sql = readRepoFile(sqlPath);
      expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.ad_pitch_shards");
      expect(sql).toContain("CHECK (shard_id >= 0 AND shard_id < 16)");
      expect(sql).toContain("PRIMARY KEY (ad_id, shard_id)");
      expect(sql).toContain("idx_ad_pitch_shards_nonzero");
      expect(sql).toContain("ALTER TABLE public.ad_pitch_shards ENABLE ROW LEVEL SECURITY;");
      expect(sql).toContain(
        "REVOKE ALL ON TABLE public.ad_pitch_shards FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain("GRANT ALL ON TABLE public.ad_pitch_shards TO service_role;");
      // Zero PII columns in ad_pitch_shards DDL
      const tableBlock = sql.slice(
        sql.indexOf("CREATE TABLE IF NOT EXISTS public.ad_pitch_shards"),
        sql.indexOf("PRIMARY KEY (ad_id, shard_id)")
      );
      expect(tableBlock).not.toMatch(/email|phone|user_id|message/i);
    });

    it("defines bounded get_ad_pitch_shard_deltas with pg_temp & service_role-only grants", () => {
      const sql = readRepoFile(sqlPath);
      const fn = extractFunctionDef(sql, "get_ad_pitch_shard_deltas");
      expect(fn).toContain("SECURITY DEFINER");
      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("SET statement_timeout = '2000ms'");
      expect(fn).toContain("LIMIT 200");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.get_ad_pitch_shard_deltas(UUID[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.get_ad_pitch_shard_deltas(UUID[]) TO service_role;"
      );
    });

    it("removes FOR UPDATE and synchronous ad table UPDATEs from request_ad_pitch_atomic", () => {
      const sql = readRepoFile(sqlPath);
      const fn = extractFunctionDef(sql, "request_ad_pitch_atomic");
      const body = fn.slice(fn.indexOf("AS $$"));

      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("SET statement_timeout = '3000ms'");
      expect(fn).toContain("SET lock_timeout = '1500ms'");
      expect(body).not.toMatch(/SET\s+LOCAL/i);
      expect(body).not.toMatch(/FOR\s+UPDATE/i);
      expect(body).not.toMatch(/UPDATE\s+public\.(addsactive|completed_ads|addscompleted)/i);
      expect(body).toContain("INSERT INTO public.ad_pitch_shards");
      expect(body).toContain("hashtextextended(v_buyer || ':' || p_ad_id::text, 0) & 15");
      expect(body).toContain(
        "GREATEST(1, COALESCE(v_base_req, 0) + GREATEST(1, COALESCE(v_req_delta, 1)))"
      );
      expect(body).toContain("WHEN lock_not_available THEN");
      expect(body).toContain("'code', 'BUSY'");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) TO service_role;"
      );
    });

    it("removes synchronous ad table UPDATEs from send_ad_pitch_atomic while keeping 1-time request lock", () => {
      const sql = readRepoFile(sqlPath);
      const fn = extractFunctionDef(sql, "send_ad_pitch_atomic");
      const body = fn.slice(fn.indexOf("AS $$"));

      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("SET statement_timeout = '3000ms'");
      expect(fn).toContain("SET lock_timeout = '1500ms'");
      expect(body).not.toMatch(/SET\s+LOCAL/i);
      expect(body).toContain("FROM public.ad_pitch_requests");
      expect(body).toMatch(/FOR\s+UPDATE/i);
      expect(body).not.toMatch(/UPDATE\s+public\.(addsactive|completed_ads|addscompleted)/i);
      expect(body).toContain("INSERT INTO public.ad_pitch_shards");
      expect(body).toContain("VALUES (v_row.ad_id, v_shard_id, 0, -1");
      expect(body).toContain("WHEN lock_not_available THEN");
      expect(body).toContain("'code', 'BUSY'");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) TO service_role;"
      );
    });

    it("defines flush_ad_pitch_shards_batch with canonical id ASC lock order, GREATEST(0, ...), orphan drop & service_role-only grants", () => {
      const sql = readRepoFile(sqlPath);
      const fn = extractFunctionDef(sql, "flush_ad_pitch_shards_batch");
      const body = fn.slice(fn.indexOf("AS $$"));

      expect(fn).toContain("SECURITY DEFINER");
      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("SET statement_timeout = '10s'");
      expect(fn).toContain("SET lock_timeout = '2s'");
      expect(body).not.toMatch(/SET\s+LOCAL/i);

      const lockActiveIdx = body.indexOf("FROM public.addsactive a");
      const lockCompletedIdx = body.indexOf("FROM public.completed_ads ca");
      const lockLegacyIdx = body.indexOf("FROM public.addscompleted ac");
      const lockShardsIdx = body.indexOf("FROM public.ad_pitch_shards s\n  WHERE s.ad_id = ANY(v_ad_ids)");
      expect(lockActiveIdx).toBeGreaterThan(-1);
      expect(lockCompletedIdx).toBeGreaterThan(lockActiveIdx);
      expect(lockLegacyIdx).toBeGreaterThan(lockCompletedIdx);
      expect(lockShardsIdx).toBeGreaterThan(lockLegacyIdx);

      expect(body).toContain("ORDER BY a.id ASC");
      expect(body).toContain("ORDER BY ca.id ASC");
      expect(body).toContain("ORDER BY ac.id ASC");
      expect(body).toContain("ORDER BY s.ad_id ASC, s.shard_id ASC");
      expect(body).toContain("jsonb_to_recordset(v_agg)");
      expect(body).toContain("IF to_regclass('public.addsactive') IS NOT NULL THEN");
      expect(body).toContain("IF to_regclass('public.completed_ads') IS NOT NULL THEN");
      expect(body).toContain("IF to_regclass('public.addscompleted') IS NOT NULL THEN");
      expect(body).toContain(
        "pitch_request_count = GREATEST(0, COALESCE(a.pitch_request_count, 0) + agg.req_delta)"
      );
      expect(body).toContain(
        "pending_pitch_count = GREATEST(0, COALESCE(a.pending_pitch_count, 0) + agg.pending_delta)"
      );
      expect(body).toContain("dropped_orphans");
      expect(body).toContain("WHEN lock_not_available THEN");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.flush_ad_pitch_shards_batch(INT) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.flush_ad_pitch_shards_batch(INT) TO service_role;"
      );
    });

    it("updates archive_completed_ad to drain pitch shards safely and avoid resurrecting pending_pitch_count", () => {
      const sql = readRepoFile(sqlPath);
      const fn = extractFunctionDef(sql, "archive_completed_ad");

      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("PERFORM 1 FROM public.addsactive WHERE id = p_ad_id FOR UPDATE;");
      expect(fn).toContain("IF NOT FOUND THEN");
      expect(fn).toContain("DELETE FROM public.ad_pitch_shards");
      expect(fn).toContain("v_pitch_req_delta");
      expect(fn).toContain("v_pitch_pending_delta");
      expect(fn).toContain(
        "ELSIF v_col.column_name IN ('inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count', 'pending_pitch_count') THEN"
      );
      expect(fn).toContain("'clicks_share'");
      expect(fn).toContain("DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;");
      expect(fn).toContain("DELETE FROM public.addsactive WHERE id = p_ad_id;");
    });
  });

  describe("Web pitchService & Edge pitch.ts read-your-writes & BUSY handling", () => {
    it("getPendingPitchShardDeltas filters UUIDs, chunks >200 into <=200 RPCs, honors usePrimary, and fails open on missing RPC", async () => {
      const tailAdId = "bbbbbbbb-bbbb-4bbb-8bbb-000000000219";
      const readRpcMock = vi.fn(async (_name: string, args: { p_ad_ids: string[] }) => {
        const rows = [];
        if (args.p_ad_ids.includes(VALID_AD_ID)) {
          rows.push({ ad_id: VALID_AD_ID, request_delta: 3, pending_delta: 1 });
        }
        if (args.p_ad_ids.includes(tailAdId)) {
          rows.push({ ad_id: tailAdId, request_delta: 7, pending_delta: 2 });
        }
        return { data: rows, error: null };
      });
      const primaryRpcMock = vi.fn(async () => ({
        data: [{ ad_id: VALID_AD_ID, request_delta: 9, pending_delta: 4 }],
        error: null,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: primaryRpcMock },
        supabaseReadOnly: { rpc: readRpcMock },
      }));

      const { getPendingPitchShardDeltas, applyPitchShardDeltasToRows } = await import(
        "@/lib/bookmarks/pitchService"
      );
      const manyIds = [
        "not-a-uuid",
        VALID_AD_ID,
        VALID_AD_ID,
        ...Array.from({ length: 219 }, (_, i) =>
          `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`
        ),
        tailAdId,
      ];
      const deltas = await getPendingPitchShardDeltas(manyIds);
      expect(readRpcMock).toHaveBeenCalledTimes(2);
      const firstChunk = (readRpcMock.mock.calls[0] as unknown[])[1] as { p_ad_ids: string[] };
      const secondChunk = (readRpcMock.mock.calls[1] as unknown[])[1] as { p_ad_ids: string[] };
      expect(firstChunk.p_ad_ids.length).toBe(200);
      expect(secondChunk.p_ad_ids.length).toBe(21);
      expect(firstChunk.p_ad_ids).toContain(VALID_AD_ID);
      expect(firstChunk.p_ad_ids).not.toContain("not-a-uuid");
      expect(secondChunk.p_ad_ids).toContain(tailAdId);
      expect(deltas[VALID_AD_ID]).toEqual({ requestDelta: 3, pendingDelta: 1 });
      expect(deltas[tailAdId]).toEqual({ requestDelta: 7, pendingDelta: 2 });
      expect(primaryRpcMock).not.toHaveBeenCalled();

      // usePrimary reads from supabaseAdmin (avoids primary+replica double-counting)
      const primaryDeltas = await getPendingPitchShardDeltas([VALID_AD_ID], { usePrimary: true });
      expect(primaryRpcMock).toHaveBeenCalledTimes(1);
      expect(primaryDeltas[VALID_AD_ID]).toEqual({ requestDelta: 9, pendingDelta: 4 });

      // Non-mutating floor-at-0 overlay
      const orig = [{ id: VALID_AD_ID, pitch_request_count: 2, pending_pitch_count: 1 }];
      const overlaid = applyPitchShardDeltasToRows(orig, {
        [VALID_AD_ID]: { requestDelta: 2, pendingDelta: -5 },
      });
      expect(orig[0].pitch_request_count).toBe(2);
      expect(overlaid[0].pitch_request_count).toBe(4);
      expect(overlaid[0].pending_pitch_count).toBe(0);

      // Missing RPC returns {} gracefully
      readRpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing" } } as any);
      expect(await getPendingPitchShardDeltas([VALID_AD_ID])).toEqual({});
    });

    it("Web requestPitchForBuyer & sendPitchForAdvertiser map BUSY -> 503 and listPitchRequestsForAdvertiser overlays shard deltas", async () => {
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "request_ad_pitch_atomic" || name === "send_ad_pitch_atomic") {
          return { data: { success: false, code: "BUSY", error: "Busy" }, error: null };
        }
        if (name === "get_ad_pitch_shard_deltas") {
          return {
            data: [{ ad_id: VALID_AD_ID, request_delta: 4, pending_delta: -1 }],
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const mockDb = {
        rpc: rpcMock,
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            or: vi.fn(() => chain),
            lt: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(async () => ({ data: [], error: null })),
            maybeSingle: vi.fn(async () => {
              if (table === "addsactive") {
                return {
                  data: {
                    id: VALID_AD_ID,
                    user_email: "owner@example.com",
                    product_name: "Test Ad",
                    bookmark_count: 10,
                    pitch_request_count: 5,
                    pending_pitch_count: 2,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          };
          return chain;
        }),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => ({ restricted: false })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));

      const { requestPitchForBuyer, sendPitchForAdvertiser, listPitchRequestsForAdvertiser } =
        await import("@/lib/bookmarks/pitchService");

      const reqBusy = await requestPitchForBuyer("buyer@example.com", VALID_AD_ID);
      expect(reqBusy.success).toBe(false);
      expect(reqBusy.status).toBe(503);

      const sendBusy = await sendPitchForAdvertiser("owner@example.com", VALID_REQ_ID, "Hello offer!");
      expect(sendBusy.success).toBe(false);
      expect(sendBusy.status).toBe(503);

      const listRes = await listPitchRequestsForAdvertiser("owner@example.com", VALID_AD_ID);
      expect(listRes.status).toBe(200);
      expect(listRes.pitchRequestCount).toBe(9);
      expect(listRes.pendingPitchCount).toBe(1);
    });

    it("Edge pitch.ts maps BUSY -> 503 and overlays get_ad_pitch_shard_deltas", async () => {
      vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
        errorResponse: (message: string, status = 400) =>
          new Response(JSON.stringify({ success: false, error: message }), {
            status,
            headers: { "content-type": "application/json" },
          }),
      }));
      vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
        checkEdgeRateLimit: vi.fn(async () => ({ allowed: true })),
        upstashPipeline: vi.fn(async () => []),
      }));
      vi.doMock("../../supabase/functions/_shared/bookmarkRestrictionGuard.ts", () => ({
        getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false })),
      }));
      vi.doMock("../../supabase/functions/_shared/userIdResolver.ts", () => ({
        resolveUserIdByEmailEdge: vi.fn(async () => null),
      }));
      vi.doMock("../../supabase/functions/campaigns-action/feedProfiles.ts", () => ({
        getOpaquePublisherKeyEdge: vi.fn(async () => "pub_1"),
        hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
      }));

      const pitchPath = "../../supabase/functions/campaigns-action/" + "pitch";
      const pitchMod: any = await import(/* @vite-ignore */ pitchPath);

      const supabaseMock = {
        rpc: vi.fn(async (name: string) => {
          if (name === "request_ad_pitch_atomic" || name === "send_ad_pitch_atomic") {
            return { data: { success: false, code: "BUSY", error: "Busy" }, error: null };
          }
          if (name === "get_ad_pitch_shard_deltas") {
            return {
              data: [{ ad_id: VALID_AD_ID, request_delta: 3, pending_delta: 2 }],
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            or: vi.fn(() => chain),
            lt: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(async () => ({ data: [], error: null })),
            maybeSingle: vi.fn(async () =>
              table === "addsactive"
                ? {
                    data: {
                      id: VALID_AD_ID,
                      user_email: "owner@example.com",
                      product_name: "Edge Ad",
                      bookmark_count: 8,
                      pitch_request_count: 4,
                      pending_pitch_count: 1,
                    },
                    error: null,
                  }
                : { data: null, error: null }
            ),
          };
          return chain;
        }),
      };

      const reqBusy = await pitchMod.handleRequestPitchEdge(supabaseMock, "buyer@example.com", {
        adId: VALID_AD_ID,
      });
      expect(reqBusy.status).toBe(503);

      const sendBusy = await pitchMod.handleSendPitchEdge(supabaseMock, "owner@example.com", {
        requestId: VALID_REQ_ID,
        message: "Ready to deliver today!",
      });
      expect(sendBusy.status).toBe(503);

      const listRes = await pitchMod.handleListPitchRequestsEdge(supabaseMock, "owner@example.com", {
        adId: VALID_AD_ID,
      });
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      expect(listJson.pitchRequestCount).toBe(7);
      expect(listJson.pendingPitchCount).toBe(3);

      // Missing-column / schema-cache errors (42703 / PGRST204 / PGRST205) return 503 like Web
      supabaseMock.rpc.mockResolvedValueOnce({
        data: null,
        error: { code: "PGRST204", message: "schema cache miss" },
      } as never);
      const missingRes = await pitchMod.handleRequestPitchEdge(supabaseMock, "buyer@example.com", {
        adId: VALID_AD_ID,
      });
      expect(missingRes.status).toBe(503);
    });
  });

  describe("Flush worker, cron, and campaign reader wiring", () => {
    it("cron/flush-impressions flushes ad_pitch_shards, skips pending migration 42883, and fails on real DB error", async () => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "flush_ad_pitch_shards_batch") {
          return { data: null, error: { code: "42883", message: "function does not exist" } };
        }
        return { data: { success: true }, error: null };
      });
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        flushImpressionBuffersToDB: vi.fn(async () => ({
          flushedImpressions: 0,
          flushedClicks: 0,
          flushedUserAdImpressions: 0,
          flushedUserClickProgress: 0,
        })),
      }));
      vi.doMock("@/lib/atwBuffer", () => ({
        flushAtwScoreBufferToDB: vi.fn(async () => ({ flushedUsers: 0, totalScoreFlushed: 0 })),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        flushMarketTelemetryBuffersToDB: vi.fn(async () => ({
          flushedCtaClicks: 0,
          flushedImpressions: 0,
        })),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
        flushBookmarkBuffersToDB: vi.fn(async () => ({
          flushedMessages: 0,
          flushedCounts: 0,
          flushedViews: 0,
          cleanedBookmarkRows: 0,
        })),
      }));
      vi.doMock("@/lib/analytics/trafficRollupService", () => ({
        flushTrafficRollupsToDB: vi.fn(async () => ({ flushedDays: 0, flushedGeoRows: 0 })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        flushAllClickHouseQueues: vi.fn(async () => false),
        getClickHouseClient: () => null,
        isClickHouseCircuitOpen: () => false,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: vi.fn(async () => "OK"),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));

      const { POST } = await import("@/app/api/cron/flush-impressions/route");
      const req = new NextRequest("http://localhost/api/cron/flush-impressions", {
        method: "POST",
        headers: { Authorization: "Bearer test-secret" },
      });

      const pendingRes = await POST(req);
      expect(pendingRes.status).toBe(200);
      expect(rpcMock).toHaveBeenCalledWith("flush_ad_pitch_shards_batch", { p_max_ads: 500 });

      // BUSY JSONB response logs structured warning and stays HTTP 200 (deferred to next tick)
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      rpcMock.mockImplementation(async (name: string) =>
        name === "flush_ad_pitch_shards_batch"
          ? { data: { success: false, code: "BUSY", error: "locked" }, error: null }
          : { data: { success: true }, error: null }
      );
      const busyRes = await POST(req);
      expect(busyRes.status).toBe(200);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("flush_impressions_shard_busy"));
      warnSpy.mockRestore();

      // Non-BUSY success:false payload fails HTTP 500
      rpcMock.mockImplementation(async (name: string) =>
        name === "flush_ad_pitch_shards_batch"
          ? { data: { success: false, code: "UNEXPECTED", error: "boom" }, error: null }
          : { data: { success: true }, error: null }
      );
      const payloadErrRes = await POST(req);
      expect(payloadErrRes.status).toBe(500);
      const payloadErrJson = await payloadErrRes.json();
      expect(payloadErrJson.failedJobs).toContain("ad_pitch_shards");

      rpcMock.mockImplementation(async (name: string) =>
        name === "flush_ad_pitch_shards_batch"
          ? { data: null, error: { code: "57014", message: "statement timeout" } }
          : { data: { success: true }, error: null }
      );
      const errRes = await POST(req);
      expect(errRes.status).toBe(500);
      const errJson = await errRes.json();
      expect(errJson.failedJobs).toContain("ad_pitch_shards");
    });

    it("lifecycle.ts schedules flushPendingAdPitchShards under pitch_shards lock, drains up to 4 batches, and stops on BUSY", async () => {
      const rpcMock = vi.fn(
        async (): Promise<{ data: Record<string, unknown>; error: unknown }> => ({
          data: { success: true, flushed_ads: 500, dropped_orphans: 0 },
          error: null,
        })
      );
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/redis", () => ({
        default: { status: "close", eval: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));

      const lifecycleSrc = readRepoFile("lib/workers/lifecycle.ts");
      expect(lifecycleSrc).toContain("export async function flushPendingAdPitchShards");
      expect(lifecycleSrc).toContain('supabaseAdmin.rpc("flush_ad_pitch_shards_batch"');
      expect(lifecycleSrc).toContain('runWithDistributedFlushLock("pitch_shards", () => flushPendingAdPitchShards())');
      expect(lifecycleSrc).toContain("flushPendingAdPitchShards().catch(() => {})");

      const { flushPendingAdPitchShards } = await import("@/lib/workers/lifecycle");
      await flushPendingAdPitchShards();
      expect(rpcMock).toHaveBeenCalledTimes(4);
      expect(rpcMock).toHaveBeenCalledWith("flush_ad_pitch_shards_batch", { p_max_ads: 500 });

      // Stops immediately on BUSY with structured warning
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      rpcMock.mockClear();
      rpcMock.mockResolvedValueOnce({
        data: { success: false, code: "BUSY", error: "locked" },
        error: null,
      });
      await flushPendingAdPitchShards();
      expect(rpcMock).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("worker_pitch_shard_flush_deferred"));
      warnSpy.mockRestore();

      // Fallback cron orchestrator and database cleanup tasks also wire pitch shard flush
      const orchestratorSrc = readRepoFile("lib/services/cronOrchestrator.ts");
      expect(
        orchestratorSrc.match(/flush_ad_pitch_shards_batch/g)?.length ?? 0
      ).toBeGreaterThanOrEqual(2);
      const cleanupSrc = readRepoFile("lib/cron/databaseCleanupTasks.ts");
      expect(cleanupSrc).toContain("flush_ad_pitch_shards_batch");
    });

    it("campaigns/route.ts keeps cache-HIT free of pitch shard RPC while applying deltas on miss and details (with usePrimary)", () => {
      const campaignsSrc = readRepoFile("app/api/campaigns/route.ts").replace(/\r\n/g, "\n");
      const startIdx = campaignsSrc.indexOf("async function applyFastLiveOverlaysFromSnapshot");
      const endIdx = campaignsSrc.indexOf("/**\n * Legacy V2 cache compatibility path");
      expect(startIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeGreaterThan(startIdx);
      const fastHitFn = campaignsSrc.slice(startIdx, endIdx);
      expect(fastHitFn).not.toContain("getPendingPitchShardDeltas");
      expect(campaignsSrc).toContain("snapshotWithPitchDeltas");
      expect(campaignsSrc).toContain("getPendingPitchShardDeltas(baseSnapshot.adIds)");

      const detailsSrc = readRepoFile("app/api/campaigns/details/route.ts");
      expect(detailsSrc).toContain("getPendingPitchShardDeltas");
      expect(detailsSrc).toContain("usePrimary: true");
      expect(detailsSrc).toContain("applyPitchShardDeltasToRows");
    });

    it("GET /api/campaigns/details reads pitch shard deltas from primary and overlays them", async () => {
      const primaryRpcMock = vi.fn(async () => ({
        data: [{ ad_id: VALID_AD_ID, request_delta: 3, pending_delta: -5 }],
        error: null,
      }));
      const readRpcMock = vi.fn(async () => ({
        data: [{ ad_id: VALID_AD_ID, request_delta: 99, pending_delta: 99 }],
        error: null,
      }));
      const adRow = {
        id: VALID_AD_ID,
        user_email: "owner@example.com",
        total_cost: 5000,
        boosted_amount: 0,
        pitch_request_count: 4,
        pending_pitch_count: 2,
      };
      const primaryDb = {
        rpc: primaryRpcMock,
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            maybeSingle: vi.fn(async () =>
              table === "addsactive" ? { data: adRow, error: null } : { data: null, error: null }
            ),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "owner@example.com"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: primaryDb,
        supabaseReadOnly: { rpc: readRpcMock },
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("@/app/api/campaigns/details/route");
      const req = new NextRequest(`http://localhost/api/campaigns/details?id=${VALID_AD_ID}`);
      const res = await GET(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(primaryRpcMock).toHaveBeenCalledWith("get_ad_pitch_shard_deltas", {
        p_ad_ids: [VALID_AD_ID],
      });
      expect(readRpcMock).not.toHaveBeenCalled();
      expect(json.ad.pitch_request_count).toBe(7);
      expect(json.ad.pending_pitch_count).toBe(0);
      vi.doUnmock("@/lib/authHelper");
    });
  });
});
