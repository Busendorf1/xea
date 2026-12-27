import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AD_UUID = "11111111-1111-4111-8111-111111111111";

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>> = {},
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

  const customRequire = (specifier: string) => {
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts");
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const origDeno = (globalThis as Record<string, unknown>).Deno;
  (globalThis as Record<string, unknown>).Deno = {
    env: {
      get: (key: string) => {
        if (key === "SUPABASE_URL") return "https://example.supabase.co";
        if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-key";
        if (key === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };

  try {
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "require", "module", transpiled);
    fn(mod.exports, customRequire, mod);
    return mod.exports;
  } finally {
    if (origDeno === undefined) {
      delete (globalThis as Record<string, unknown>).Deno;
    } else {
      (globalThis as Record<string, unknown>).Deno = origDeno;
    }
  }
}

const makeJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeError = (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error: msg, ...extra }, status);

function loadEngagementManage() {
  return loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
    "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
    "../_shared/atwEngine.ts": loadEdgeModule("supabase/functions/_shared/atwEngine.ts", {
      "./cors.ts": { AFFILIATE_EMAILS: new Set<string>() },
    }),
    "../_shared/cors.ts": {
      errorResponse: makeError,
      jsonResponse: makeJson,
    },
    "../_shared/categoryPool.ts": {
      evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
      invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
    },
    "../_shared/rateLimit.ts": {
      checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
      upstashPipeline: vi.fn(async () => null),
    },
    "../_shared/recovery.ts": {
      archiveRowsToRecoveryTrashEdge: vi.fn(async () => {}),
    },
    "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
    "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
  }) as {
    handleRateListeners: (
      supabase: unknown,
      cleanEmail: string,
      body: Record<string, unknown>,
    ) => Promise<Response>;
  };
}

function createRatingsSupabaseMock(opts: {
  ownerEmail?: string | null;
  existingRating?: { id: string; star_rating: number } | null;
  insertError?: { code?: string; message?: string } | null;
  rpcHandler?: (fn: string, args: Record<string, unknown>) => Promise<{ data?: unknown; error?: unknown }>;
}) {
  const calls = {
    rpc: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    inserted: [] as Array<Record<string, unknown>>,
    updated: [] as Array<Record<string, unknown>>,
    deleted: 0,
  };

  const supabase = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.rpc.push({ fn, args });
      if (opts.rpcHandler) return opts.rpcHandler(fn, args);
      return {
        data: { updated_count: 10, last_email: "z@example.com", has_more: false, increment: 0.05 },
        error: null,
      };
    }),
    from: (table: string) => {
      if (table === "completed_ads") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: opts.ownerEmail === null ? null : { id: AD_UUID, user_email: opts.ownerEmail ?? "adv@example.com" },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "completed_ads_ratings") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: opts.existingRating ?? null, error: null }),
              }),
            }),
          }),
          insert: async (rows: Array<Record<string, unknown>>) => {
            calls.inserted.push(...rows);
            return { error: opts.insertError ?? null };
          },
          update: (payload: Record<string, unknown>) => {
            calls.updated.push(payload);
            return {
              eq: () => ({
                eq: async () => ({ error: null }),
              }),
            };
          },
          delete: () => ({
            eq: () => ({
              eq: async () => {
                calls.deleted++;
                return { error: null };
              },
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      };
    },
  };

  return { supabase, calls };
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === ".next") continue;
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("MAM #5 (P1 #1): Chunked ad rating & zero unbatched apply_ad_rating_to_listeners callers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Edge engagementManage.handleRateListeners", () => {
    it("streams via apply_ad_rating_chunk (never apply_ad_rating_to_listeners), claims rating row first, and updates metadata", async () => {
      const { handleRateListeners } = loadEngagementManage();
      const events: string[] = [];
      const { supabase, calls } = createRatingsSupabaseMock({
        rpcHandler: async (fn, args) => {
          events.push(`rpc:${fn}:${String(args.p_last_email ?? "START")}`);
          if (args.p_last_email === null) {
            return {
              data: { updated_count: 2000, last_email: "m@example.com", has_more: true, increment: 0.04 },
              error: null,
            };
          }
          return {
            data: { updated_count: 350, last_email: "z@example.com", has_more: false, increment: 0.04 },
            error: null,
          };
        },
      });
      const origFrom = supabase.from;
      const wrappedSupabase = {
        ...supabase,
        from: (table: string) => {
          const builder = origFrom(table) as Record<string, unknown>;
          if (table === "completed_ads_ratings" && typeof builder.insert === "function") {
            const origInsert = builder.insert as (rows: Array<Record<string, unknown>>) => Promise<unknown>;
            builder.insert = async (rows: Array<Record<string, unknown>>) => {
              events.push("insert:completed_ads_ratings");
              return origInsert(rows);
            };
          }
          return builder;
        },
      };

      const res = await handleRateListeners(wrappedSupabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 4 });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        success: true,
        star_rating: 4,
        score_increment: 0.04,
        listeners_updated: 2350,
        chunks_processed: 2,
      });
      expect(events).toEqual([
        "insert:completed_ads_ratings",
        "rpc:apply_ad_rating_chunk:START",
        "rpc:apply_ad_rating_chunk:m@example.com",
      ]);
      expect(calls.rpc.every((c) => c.fn === "apply_ad_rating_chunk")).toBe(true);
      expect(calls.rpc.some((c) => c.fn === "apply_ad_rating_to_listeners")).toBe(false);
      expect(calls.inserted[0]).toMatchObject({
        ad_id: AD_UUID,
        advertiser_email: "adv@example.com",
        star_rating: 4,
        score_increment: 0.04,
        listeners_count: 0,
      });
      expect(calls.updated).toEqual([{ listeners_count: 2350, score_increment: 0.04 }]);
      expect(calls.deleted).toBe(0);
    });

    it("returns 409 for already-rated campaign (SELECT hit and 23505 race) without calling RPC", async () => {
      const { handleRateListeners } = loadEngagementManage();

      const pre = createRatingsSupabaseMock({ existingRating: { id: "r1", star_rating: 5 } });
      const res1 = await handleRateListeners(pre.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 });
      expect(res1.status).toBe(409);
      expect(pre.calls.rpc).toHaveLength(0);
      expect(pre.calls.inserted).toHaveLength(0);

      const race = createRatingsSupabaseMock({ insertError: { code: "23505", message: "duplicate key value" } });
      const res2 = await handleRateListeners(race.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 });
      expect(res2.status).toBe(409);
      expect(race.calls.rpc).toHaveLength(0);
    });

    it("bounds chunk loop to MAX_RATING_CHUNKS=10 and returns 202 partial when more listeners remain", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { handleRateListeners } = loadEngagementManage();
      let idx = 0;
      const { supabase, calls } = createRatingsSupabaseMock({
        rpcHandler: async () => {
          idx++;
          return {
            data: {
              updated_count: 2000,
              last_email: `user_${String(idx).padStart(4, "0")}@example.com`,
              has_more: true,
              increment: 0.05,
            },
            error: null,
          };
        },
      });

      const res = await handleRateListeners(supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 });
      const body = await res.json();

      expect(res.status).toBe(202);
      expect(calls.rpc).toHaveLength(10);
      expect(body).toMatchObject({
        success: true,
        partial: true,
        has_more: true,
        max_chunks_reached: true,
        last_email: "user_0010@example.com",
        listeners_updated: 20000,
        chunks_processed: 10,
      });
      expect(calls.updated).toEqual([{ listeners_count: 20000, score_increment: 0.05 }]);
      expect(calls.deleted).toBe(0);
    });

    it("returns 202 partial with cursor_stalled=true (NOT 200 OK) if apply_ad_rating_chunk returns a non-advancing cursor", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { handleRateListeners } = loadEngagementManage();
      const { supabase, calls } = createRatingsSupabaseMock({
        rpcHandler: async () => ({
          data: { updated_count: 100, last_email: "same@example.com", has_more: true, increment: 0.03 },
          error: null,
        }),
      });

      const res = await handleRateListeners(supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 3 });
      const body = await res.json();

      expect(res.status).toBe(202);
      expect(calls.rpc).toHaveLength(2);
      expect(body).toMatchObject({
        success: true,
        partial: true,
        has_more: true,
        max_chunks_reached: false,
        cursor_stalled: true,
        last_email: "same@example.com",
        listeners_updated: 200,
        chunks_processed: 2,
      });
      expect(String(body.message)).not.toMatch(/queued for processing/i);
    });

    it("rolls back completed_ads_ratings and returns 503 when chunk #1 stalls with 0 rows updated and null cursor", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { handleRateListeners } = loadEngagementManage();
      const { supabase, calls } = createRatingsSupabaseMock({
        rpcHandler: async () => ({
          data: { updated_count: 0, last_email: null, has_more: true, increment: 0.04 },
          error: null,
        }),
      });

      const res = await handleRateListeners(supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 4 });

      expect(res.status).toBe(503);
      expect(calls.rpc).toHaveLength(1);
      expect(calls.deleted).toBe(1);
    });

    it("rolls back completed_ads_ratings and returns 503 if the very first chunk fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { handleRateListeners } = loadEngagementManage();
      const { supabase, calls } = createRatingsSupabaseMock({
        rpcHandler: async () => ({ data: null, error: { message: "statement timeout" } }),
      });

      const res = await handleRateListeners(supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 });

      expect(res.status).toBe(503);
      expect(calls.rpc).toHaveLength(1);
      expect(calls.rpc[0].fn).toBe("apply_ad_rating_chunk");
      expect(calls.deleted).toBe(1);
    });

    it("keeps completed_ads_ratings and returns 202 partial if chunk #2 fails after chunk #1 succeeded", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { handleRateListeners } = loadEngagementManage();
      let count = 0;
      const { supabase, calls } = createRatingsSupabaseMock({
        rpcHandler: async () => {
          count++;
          if (count === 1) {
            return {
              data: { updated_count: 2000, last_email: "mid@example.com", has_more: true, increment: 0.05 },
              error: null,
            };
          }
          return { data: null, error: { message: "connection reset" } };
        },
      });

      const res = await handleRateListeners(supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 });
      const body = await res.json();

      expect(res.status).toBe(202);
      expect(calls.deleted).toBe(0);
      expect(calls.updated).toEqual([{ listeners_count: 2000, score_increment: 0.05 }]);
      expect(body).toMatchObject({
        success: true,
        partial: true,
        has_more: true,
        max_chunks_reached: false,
        last_email: "mid@example.com",
        listeners_updated: 2000,
      });
    });

    it("validates ad_id (400), strict integer star_rating (400), campaign existence (404), and ownership (403)", async () => {
      const { handleRateListeners } = loadEngagementManage();
      const base = createRatingsSupabaseMock({ ownerEmail: "other@example.com" });

      expect((await handleRateListeners(base.supabase, "adv@example.com", { star_rating: 5 })).status).toBe(400);
      expect((await handleRateListeners(base.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 6 })).status).toBe(400);
      expect((await handleRateListeners(base.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 0 })).status).toBe(400);
      expect((await handleRateListeners(base.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 4.5 })).status).toBe(400);
      expect((await handleRateListeners(base.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: "4abc" })).status).toBe(400);
      expect((await handleRateListeners(base.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: true })).status).toBe(400);
      expect((await handleRateListeners(base.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 })).status).toBe(403);

      const missing = createRatingsSupabaseMock({ ownerEmail: null });
      expect((await handleRateListeners(missing.supabase, "adv@example.com", { ad_id: AD_UUID, star_rating: 5 })).status).toBe(404);
    });
  });

  describe("2. lib/workers/paymentRatingWorkers.ts adRatingWorker", () => {
    async function loadAdRatingProcessor(mocks: {
      rpc: ReturnType<typeof vi.fn>;
      upsert?: ReturnType<typeof vi.fn>;
      syncNotifs?: ReturnType<typeof vi.fn>;
    }) {
      const processors = new Map<string, (job: unknown) => Promise<unknown>>();
      vi.doMock("bullmq", () => ({
        Worker: class MockWorker {
          constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
            processors.set(name, processor);
          }
          on() {
            return this;
          }
          close = vi.fn(async () => {});
          pause = vi.fn(async () => {});
        },
      }));
      const upsert = mocks.upsert ?? vi.fn(async () => ({ error: null }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: {
          rpc: mocks.rpc,
          from: (table: string) => {
            if (table === "ad_impressions") {
              return {
                select: () => ({
                  eq: () => ({ limit: async () => ({ data: [], error: null }) }),
                }),
              };
            }
            if (table === "completed_ads_ratings") {
              return { upsert };
            }
            return {};
          },
        },
      }));
      vi.doMock("../utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
      vi.doMock("./config", () => ({
        BULLMQ_IDLE_POLL_OPTIONS: {},
        connectionOptions: {},
        attachWorkerQuotaBackoff: vi.fn(),
      }));
      vi.doMock("../notifications/milestoneNotifications", () => ({
        syncSqlAtwUpgradeNotifications: mocks.syncNotifs ?? vi.fn(async () => {}),
        snapshotUserLevelsByEmails: vi.fn(async () => new Map()),
        notifyUpgradedUsersFromLevelMap: vi.fn(async () => {}),
      }));

      await import("../workers/paymentRatingWorkers");
      const proc = processors.get("ad-rating-events");
      expect(proc).toBeTypeOf("function");
      return { processor: proc!, upsert };
    }

    it("throws on chunk error for retry and NEVER falls back to unbatched apply_ad_rating_to_listeners", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const rpc = vi.fn(async () => ({ data: null, error: { message: "lock timeout" } }));
      const { processor, upsert } = await loadAdRatingProcessor({ rpc });
      const updateData = vi.fn(async () => {});

      await expect(
        processor({
          id: "job-1",
          data: { adId: AD_UUID, advertiserEmail: "adv@example.com", starRating: 5 },
          updateData,
        }),
      ).rejects.toThrow(/Chunked ad rating failed at batch 1/);

      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledWith("apply_ad_rating_chunk", {
        p_ad_id: AD_UUID,
        p_star_rating: 5,
        p_batch_size: 5000,
        p_last_email: null,
      });
      expect(rpc).not.toHaveBeenCalledWith("apply_ad_rating_to_listeners", expect.anything());
      expect(upsert).not.toHaveBeenCalled();
    });

    it("persists cursor progress per chunk, resumes from saved lastEmail on retry, and upserts on completion", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const syncNotifs = vi.fn(async () => {});
      let attemptCalls = 0;
      const rpc = vi.fn(async (_fn: string, args: Record<string, unknown>) => {
        attemptCalls++;
        if (attemptCalls === 1) {
          return {
            data: {
              updated_count: 5000,
              last_email: "chunk1@example.com",
              has_more: true,
              increment: 0.05,
              upgraded_users: [{ email: "a@example.com", atw_tier: "ATW2", level: 2 }],
            },
            error: null,
          };
        }
        if (attemptCalls === 2) {
          return { data: null, error: { message: "transient disconnect" } };
        }
        expect(args.p_last_email).toBe("chunk1@example.com");
        return {
          data: {
            updated_count: 120,
            last_email: "chunk2@example.com",
            has_more: false,
            increment: 0.05,
            upgraded_users: [],
          },
          error: null,
        };
      });

      const { processor, upsert } = await loadAdRatingProcessor({ rpc, syncNotifs });
      let savedData: Record<string, unknown> = {
        adId: AD_UUID,
        advertiserEmail: "Adv@Example.com",
        starRating: 5,
      };
      const updateData = vi.fn(async (next: Record<string, unknown>) => {
        savedData = next;
      });

      await expect(processor({ id: "job-2", data: savedData, updateData })).rejects.toThrow(/batch 2/);
      expect(savedData.lastEmail).toBe("chunk1@example.com");
      expect(savedData.totalUpdated).toBe(5000);
      expect(upsert).not.toHaveBeenCalled();

      const result = await processor({ id: "job-2", data: savedData, updateData });
      expect(result).toMatchObject({
        totalUpdated: 5120,
        increment: 0.05,
        mode: "chunked_streaming",
      });
      expect(syncNotifs).toHaveBeenCalledTimes(1);
      expect(upsert).toHaveBeenCalledWith(
        {
          ad_id: AD_UUID,
          advertiser_email: "adv@example.com",
          star_rating: 5,
          score_increment: 0.05,
          listeners_count: 5120,
        },
        { onConflict: "ad_id,advertiser_email" },
      );
      expect(rpc.mock.calls.every((c) => c[0] === "apply_ad_rating_chunk")).toBe(true);
    });

    it("throws if apply_ad_rating_chunk returns a non-advancing cursor with has_more=true", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const rpc = vi.fn(async () => ({
        data: { updated_count: 10, last_email: "stuck@example.com", has_more: true, increment: 0.02 },
        error: null,
      }));
      const { processor, upsert } = await loadAdRatingProcessor({ rpc });

      await expect(
        processor({
          id: "job-3",
          data: { adId: AD_UUID, advertiserEmail: "adv@example.com", starRating: 2, lastEmail: "stuck@example.com" },
          updateData: vi.fn(async () => {}),
        }),
      ).rejects.toThrow(/cursor did not advance/);
      expect(upsert).not.toHaveBeenCalled();
    });

    it("throws after retry when job.updateData fails transiently instead of widening the double-credit window", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const rpc = vi.fn(async () => ({
        data: { updated_count: 5000, last_email: "c1@example.com", has_more: true, increment: 0.05 },
        error: null,
      }));
      const updateData = vi.fn(async () => {
        throw new Error("redis write timeout");
      });
      const { processor, upsert } = await loadAdRatingProcessor({ rpc });

      await expect(
        processor({
          id: "job-4",
          data: { adId: AD_UUID, advertiserEmail: "adv@example.com", starRating: 5 },
          updateData,
        }),
      ).rejects.toThrow(/Failed to persist ad rating cursor at batch 1/);

      expect(rpc).toHaveBeenCalledTimes(1);
      expect(updateData).toHaveBeenCalledTimes(2);
      expect(upsert).not.toHaveBeenCalled();
    });

    it("never resets lastEmail to null on an empty terminal chunk and skips RPCs on retry after chunksCompleted=true when upsert fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const rpc = vi.fn(async () => ({
        data: { updated_count: 0, last_email: null, has_more: false, increment: 0.05 },
        error: null,
      }));
      let upsertCalls = 0;
      const upsert = vi.fn(async () => {
        upsertCalls++;
        if (upsertCalls === 1) {
          return { error: { message: "db blip on upsert" } };
        }
        return { error: null };
      });
      const { processor } = await loadAdRatingProcessor({ rpc, upsert });

      let savedData: Record<string, unknown> = {
        adId: AD_UUID,
        advertiserEmail: "adv@example.com",
        starRating: 5,
        lastEmail: "final@example.com",
        totalUpdated: 5000,
        batchCount: 1,
        increment: 0.05,
      };
      const updateData = vi.fn(async (next: Record<string, unknown>) => {
        savedData = next;
      });

      await expect(processor({ id: "job-5", data: savedData, updateData })).rejects.toThrow(
        /Failed to persist completed_ads_ratings/,
      );
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(savedData.lastEmail).toBe("final@example.com");
      expect(savedData.chunksCompleted).toBe(true);

      const retried = await processor({ id: "job-5", data: savedData, updateData });
      expect(retried).toMatchObject({ totalUpdated: 5000, increment: 0.05, mode: "chunked_streaming" });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(upsert).toHaveBeenCalledTimes(2);
    });
  });

  describe("3. Zero production callers of apply_ad_rating_to_listeners & SQL hardening", () => {
    it("has zero references to apply_ad_rating_to_listeners across app/, lib/, and supabase/functions/", () => {
      const roots = ["app", "lib", "supabase/functions"];
      const hits: string[] = [];
      for (const root of roots) {
        const files = collectSourceFiles(path.join(process.cwd(), root));
        for (const file of files) {
          const content = fs.readFileSync(file, "utf8");
          if (content.includes("apply_ad_rating_to_listeners")) {
            hits.push(path.relative(process.cwd(), file));
          }
        }
      }
      expect(hits).toEqual([]);
    });

    it("20261225180000 migration keeps apply_ad_rating_chunk sargable, deadlock-safe, RBAC-clean, and service_role-only", () => {
      const sqlPath = path.join(
        process.cwd(),
        "supabase/migrations/20261225180000_sargable_apply_ad_rating_chunk_mam5.sql",
      );
      const raw = fs.readFileSync(sqlPath, "utf8");
      const sql = raw.replace(/--[^\n]*/g, "");

      expect(raw).not.toMatch(/nonsom|admin@paayh|support@paayh/i);
      expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.apply_ad_rating_chunk\(/i);
      expect(sql).toMatch(/SET search_path = public, pg_temp/i);
      expect(sql).toMatch(/SET statement_timeout = '30s'/i);
      expect(sql).toMatch(/SET lock_timeout = '2s'/i);
      expect(sql).toMatch(/v_last_email TEXT := NULLIF\(lower\(trim\(p_last_email\)\), ''\);/i);
      expect(sql).toMatch(/SELECT DISTINCT lower\(ai\.user_email\) AS e/i);
      expect(sql).toMatch(/WHERE u\.email = ANY\(v_norm_emails\)/i);
      expect(sql).toMatch(/ORDER BY u\.id ASC\s+FOR UPDATE OF u/i);
      expect(sql).toMatch(/WHERE n\.user_email = lu\.norm_email/i);
      expect(sql).toMatch(/IF v_max_email IS NOT NULL THEN[\s\S]*?ai\.user_email <> ''/i);
      expect(sql).not.toMatch(/lower\(trim\(ai\.user_email\)\)/i);
      expect(sql).not.toMatch(/lower\(trim\(u\.email\)\)/i);
      expect(sql).not.toMatch(/lower\(n\.user_email\)/i);
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.apply_ad_rating_chunk(UUID, INT, INT, TEXT) FROM PUBLIC, anon, authenticated;",
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.apply_ad_rating_chunk(UUID, INT, INT, TEXT) TO service_role;",
      );
    });
  });
});
