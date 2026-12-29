import fs from "fs";
import path from "path";
import crypto from "crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function extractFunctionDef(sql: string, fnName: string): string {
  const marker = `CREATE OR REPLACE FUNCTION public.${fnName}(`;
  const start = sql.indexOf(marker);
  if (start === -1) throw new Error(`Function ${fnName} not found`);
  const end = sql.indexOf("$$;", start);
  if (end === -1) throw new Error(`Function ${fnName} terminator not found`);
  return sql.slice(start, end + 3);
}

const VALID_AD_ID = "11111111-1111-4111-8111-111111111111";
const VALID_AD_ID_2 = "33333333-3333-4333-8333-333333333333";
const VALID_REQ_ID = "22222222-2222-4222-8222-222222222222";
const BUYER_UUID = "44444444-4444-4444-8444-444444444444";

describe("Notifications, Pitch Shards, Bookmark Buffers & P1 Parity Hardening", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/auth/userIdResolver");
    vi.doUnmock("@/lib/targeting/behavioralSegments");
    vi.doUnmock("@/lib/notifications/notificationCache");
    vi.doUnmock("@/lib/webhookDispatcher");
    vi.doUnmock("@/lib/feed/publisherProfiles");
    vi.doUnmock("@/lib/bookmarks/bookmarkRestrictionGuard");
    vi.doUnmock("@/lib/bookmarks/bookmarkCostGuard");
    vi.doUnmock("@/lib/bookmarks/sendToken");
    vi.doUnmock("@/lib/ads/impressionFlushWorker");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/atwBuffer");
    vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
    vi.doUnmock("@/lib/bookmarks/bookmarkBuffers");
    vi.doUnmock("@/lib/analytics/trafficRollupService");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("../../supabase/functions/_shared/cors.ts");
    vi.doUnmock("../../supabase/functions/_shared/rateLimit.ts");
    vi.doUnmock("../../supabase/functions/_shared/bookmarkRestrictionGuard.ts");
    vi.doUnmock("../../supabase/functions/_shared/userIdResolver.ts");
    vi.doUnmock("../../supabase/functions/campaigns-action/feedProfiles.ts");
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("1. Separate private vs global notification caching (no thundering herd)", () => {
    it("keeps private L1/L2 caches warm when global announcements version bumps and merges in memory", async () => {
      const redisStore = new Map<string, string>();
      const dbCalls: string[] = [];
      let globalAnnRows: Array<Record<string, unknown>> = [
        {
          id: "ga-1",
          title: "Old Announcement",
          message: "Welcome!",
          target: "all",
          created_at: new Date().toISOString(),
        },
      ];

      const mockRedis = {
        status: "ready",
        get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
        set: vi.fn(async (key: string, val: string) => {
          redisStore.set(key, val);
          return "OK";
        }),
        del: vi.fn(async (key: string) => {
          redisStore.delete(key);
          return 1;
        }),
        incr: vi.fn(async (key: string) => {
          const next = String((Number(redisStore.get(key) || "0") || 0) + 1);
          redisStore.set(key, next);
          return Number(next);
        }),
      };

      const makeBuilder = (table: string) => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          gte: vi.fn(() => b),
          order: vi.fn(() => b),
          limit: vi.fn(async () => {
            dbCalls.push(table);
            if (table === "notifications") {
              return {
                data: [
                  {
                    id: "priv-1",
                    user_email: "alice@example.com",
                    title: "Private Alert",
                    message: "You received a pitch",
                    read: false,
                    created_at: new Date().toISOString(),
                  },
                ],
                error: null,
              };
            }
            if (table === "read_announcements") {
              return { data: [], error: null };
            }
            if (table === "global_announcements") {
              return { data: globalAnnRows, error: null };
            }
            return { data: [], error: null };
          }),
          maybeSingle: vi.fn(async () => {
            dbCalls.push(table);
            return {
              data: { id: BUYER_UUID, created_at: "2026-01-01T00:00:00.000Z", monetized: true },
              error: null,
            };
          }),
        };
        return b;
      };

      const mockDb = { from: vi.fn(makeBuilder) };
      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "alice@example.com"),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => ({
          id: BUYER_UUID,
          created_at: "2026-01-01T00:00:00.000Z",
          monetized: true,
        })),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn(async () => BUYER_UUID),
      }));
      vi.doMock("@/lib/targeting/behavioralSegments", () => ({
        getUserBehavioralSnapshot: vi.fn(async () => null),
        matchesBehavioralTargeting: vi.fn(() => true),
      }));

      const cacheMod = await import("@/lib/notifications/notificationCache");
      const { GET } = await import("@/app/api/notifications/route");

      // Cold fetch populates private (:priv:u0) and global (:g0) separately
      const res1 = await GET(new NextRequest("http://localhost/api/notifications"));
      expect(res1.status).toBe(200);
      const items1 = await res1.json();
      expect(items1.map((x: any) => x.id).sort()).toEqual(["ga-1", "priv-1"]);
      expect(redisStore.has("notifications:priv:alice@example.com:u0")).toBe(true);
      expect(redisStore.has(`${cacheMod.GLOBAL_ANN_CACHE_KEY}:g0`)).toBe(true);

      // Publish a new global announcement -> bumps global version ONLY; private cache MUST stay warm
      dbCalls.length = 0;
      globalAnnRows = [
        ...globalAnnRows,
        {
          id: "ga-2",
          title: "New Broadcast",
          message: "Global update!",
          target: "all",
          created_at: new Date().toISOString(),
        },
      ];
      await cacheMod.invalidateGlobalAnnouncementsCaches();
      expect(cacheMod.getL1PrivateUserNotif("alice@example.com", "0")).not.toBeNull();

      const res2 = await GET(new NextRequest("http://localhost/api/notifications"));
      expect(res2.status).toBe(200);
      expect(res2.headers.get("x-cache")).toBe("HIT-PRIV-L1");
      const items2 = await res2.json();
      expect(items2.map((x: any) => x.id).sort()).toEqual(["ga-1", "ga-2", "priv-1"]);
      // Only global_announcements hit Postgres — zero queries on notifications/read_announcements/users!
      expect(dbCalls).toEqual(["global_announcements"]);

      // Matching If-None-Match returns 304 from merged L1 shortcut
      const etag2 = res2.headers.get("etag")!;
      const res3 = await GET(
        new NextRequest("http://localhost/api/notifications", {
          headers: { "if-none-match": etag2 },
        })
      );
      expect(res3.status).toBe(304);
      expect(res3.headers.get("x-cache")).toBe("HIT-L1");

      // Private invalidation bumps user version and drops private L1
      await cacheMod.invalidateUserNotificationCaches("alice@example.com");
      expect(cacheMod.getL1PrivateUserNotif("alice@example.com", "0")).toBeNull();
      expect(redisStore.get("notifications:ver:alice@example.com")).toBe("1");
    });
  });

  describe("2. Versioned Redis invalidation & gated non-blocking Realtime broadcasts", () => {
    it("Web dispatchNotificationWebhook INCRs notifications:ver, skips Realtime by default, and never blocks when enabled", async () => {
      const pipeOps: Array<unknown[]> = [];
      const mockPipe = {
        del: (k: string) => {
          pipeOps.push(["DEL", k]);
          return mockPipe;
        },
        incr: (k: string) => {
          pipeOps.push(["INCR", k]);
          return mockPipe;
        },
        publish: (ch: string, msg: string) => {
          pipeOps.push(["PUBLISH", ch, msg]);
          return mockPipe;
        },
        exec: vi.fn(async () => []),
      };
      vi.doMock("@/lib/redis", () => ({
        default: { pipeline: () => mockPipe, status: "ready" },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: {}, supabaseReadOnly: {} }));

      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "srv-key");
      vi.stubEnv("ENABLE_SUPABASE_REALTIME_BROADCAST", "false");
      vi.stubEnv("NOTIFICATION_WEBHOOK_URL", "");
      vi.stubEnv("EARNING_WEBHOOK_URL", "");

      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
      await dispatchNotificationWebhook({
        user_email: "buyer@example.com",
        title: "You have been pitched",
        message: "Hello!",
      });

      expect(pipeOps).toContainEqual(["DEL", "notifications:user:buyer@example.com"]);
      expect(pipeOps).toContainEqual(["INCR", "notifications:ver:buyer@example.com"]);
      expect(fetchMock).not.toHaveBeenCalled();

      // Opt-in enabled: fires asynchronously without blocking caller even if fetch hangs
      vi.stubEnv("ENABLE_SUPABASE_REALTIME_BROADCAST", "true");
      let resolveHang!: (r: Response) => void;
      fetchMock.mockImplementationOnce(
        () => new Promise<Response>((resolve) => (resolveHang = resolve))
      );
      const start = Date.now();
      await dispatchNotificationWebhook({
        user_email: "buyer@example.com",
        title: "Realtime enabled",
        message: "Hello!",
      });
      expect(Date.now() - start).toBeLessThan(500);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain(
        "/realtime/v1/api/broadcast"
      );
      resolveHang(new Response("ok", { status: 200 }));
    });

    it("Edge pitch.ts INCRs notifications:ver and gates Realtime broadcast behind ENABLE_SUPABASE_REALTIME_BROADCAST", async () => {
      const oldDeno = (globalThis as any).Deno;
      const env = new Map<string, string>([
        ["SUPABASE_URL", "https://example.supabase.co"],
        ["SUPABASE_SERVICE_ROLE_KEY", "srv-key"],
        ["ENABLE_SUPABASE_REALTIME_BROADCAST", "false"],
      ]);
      (globalThis as any).Deno = { env: { get: (k: string) => env.get(k) || "" } };
      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const pipelineCalls: Array<Array<Array<string | number>>> = [];
      try {
        vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
          errorResponse: (msg: string, status = 400) =>
            new Response(JSON.stringify({ error: msg }), { status }),
          jsonResponse: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        }));
        vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true })),
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            pipelineCalls.push(cmds);
            return cmds.map(() => ({ result: "OK" }));
          }),
        }));
        vi.doMock("../../supabase/functions/_shared/bookmarkRestrictionGuard.ts", () => ({
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false })),
        }));
        vi.doMock("../../supabase/functions/_shared/userIdResolver.ts", () => ({
          resolveUserIdByEmailEdge: vi.fn(async () => BUYER_UUID),
        }));
        vi.doMock("../../supabase/functions/campaigns-action/feedProfiles.ts", () => ({
          getOpaquePublisherKeyEdge: vi.fn(async () => "pub_adv"),
          hydrateEdgePublisherProfiles: vi.fn(async () => ({
            pub_adv: { business_name: "Acme" },
          })),
        }));

        const pitchMod: any = await import(
          /* @vite-ignore */ "../../supabase/functions/campaigns-action/" + "pitch"
        );
        const supabaseMock = {
          rpc: vi.fn(async () => ({
            data: {
              success: true,
              buyer_email: "buyer@example.com",
              request: { id: VALID_REQ_ID, ad_id: VALID_AD_ID, status: "pitched" },
            },
            error: null,
          })),
          from: () => ({ insert: async () => ({ error: null }) }),
        };

        const res = await pitchMod.handleSendPitchEdge(supabaseMock, "adv@example.com", {
          requestId: VALID_REQ_ID,
          message: "Special offer for you!",
        });
        expect(res.status).toBe(200);
        const flatCmds = pipelineCalls.flat();
        expect(
          flatCmds.filter(
            (c) => c[0] === "INCR" && c[1] === "notifications:ver:buyer@example.com"
          ).length
        ).toBeGreaterThanOrEqual(2);
        expect(fetchMock).not.toHaveBeenCalled();

        // With flag true, Realtime broadcast fires
        env.set("ENABLE_SUPABASE_REALTIME_BROADCAST", "true");
        await pitchMod.handleSendPitchEdge(supabaseMock, "adv@example.com", {
          requestId: VALID_REQ_ID,
          message: "Special offer for you!",
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain(
          "/realtime/v1/api/broadcast"
        );
      } finally {
        (globalThis as any).Deno = oldDeno;
      }
    });
  });

  describe("3. Header & Headerhome polling ETag, jitter, visibilitychange, and 99+ cap", () => {
    it("implements If-None-Match, 304 early return, jitter, visibilitychange refresh, and 99+ badge cap in both headers", () => {
      for (const rel of ["components/Header/page.tsx", "components/Headerhome/page.tsx"]) {
        const src = readRepoFile(rel);
        expect(src).toContain("notifEtagRef");
        expect(src).toContain('"If-None-Match": notifEtagRef.current');
        expect(src).toContain("if (res.status === 304)");
        expect(src).toContain("getJitteredDelay");
        expect(src).toContain("Math.random()");
        expect(src).toContain('document.addEventListener("visibilitychange", handleVisibilityChange)');
        expect(src).toContain(
          'document.removeEventListener("visibilitychange", handleVisibilityChange)'
        );
        expect(src).toContain('{unreadCount > 99 ? "99+" : unreadCount}');
        expect(src).not.toContain(">{unreadCount}</span>");
        expect(src).toContain("notifMutationEpochRef");
        expect(src).toContain("activeUserKeyRef");
        expect(src.indexOf("await res.json()")).toBeLessThan(
          src.indexOf("notifEtagRef.current = nextEtag || null")
        );
        expect(src).toContain('else if (document.visibilityState === "hidden")');
      }
    });
  });

  describe("4. flush_ad_pitch_shards_batch FIFO + SKIP LOCKED + drain loops", () => {
    it("hardening migrations pass FIFO, SKIP LOCKED, CONCURRENTLY, and grant invariants", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261229090000_pitch_bookmark_summary_scale_hardening.sql"
      );
      const idxSql = readRepoFile(
        "supabase/migrations/20261229090100_pitch_shards_fifo_index_cleanup.sql"
      );

      const fn = extractFunctionDef(sql, "flush_ad_pitch_shards_batch");
      expect(fn).toContain("SECURITY DEFINER");
      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("ORDER BY s.updated_at ASC, s.ad_id ASC");
      expect(fn).toContain("LIMIT (v_limit * 16)");
      expect(fn).toContain("FOR UPDATE OF a SKIP LOCKED");
      expect(fn).toContain("FOR UPDATE OF ca SKIP LOCKED");
      expect(fn).toContain("FOR UPDATE OF ac SKIP LOCKED");
      expect(fn).toContain("FOR UPDATE OF s SKIP LOCKED");
      expect(fn).toContain("'skipped_ads'");
      expect(fn).toContain("'has_more'");
      expect(fn).toContain("WHEN lock_not_available OR deadlock_detected THEN");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.flush_ad_pitch_shards_batch(INT) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.flush_ad_pitch_shards_batch(INT) TO service_role;"
      );

      const idxSqlStripped = idxSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(idxSqlStripped).not.toMatch(/\bBEGIN\b/i);
      expect(idxSqlStripped).not.toMatch(/\bCOMMIT\b/i);
      expect(idxSql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_pitch_shards_nonzero;");
      expect(idxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_pitch_shards_updated_ad");
      expect(idxSql).toContain("ON public.ad_pitch_shards (updated_at ASC, ad_id ASC);");
    });

    it("cron/flush-impressions loops up to 5 batches on has_more and stops on !madeProgress or has_more=false", async () => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      let pitchCalls = 0;
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "flush_ad_pitch_shards_batch") {
          pitchCalls += 1;
          return {
            data: { success: true, flushed_ads: 500, drained_rows: 500, dropped_orphans: 0, has_more: true },
            error: null,
          };
        }
        return { data: { success: true, has_more: false }, error: null };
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

      const res1 = await POST(req);
      expect(res1.status).toBe(200);
      expect(pitchCalls).toBe(5);

      // Stops immediately when all remaining rows are skipped (zero progress)
      pitchCalls = 0;
      rpcMock.mockImplementation(async (name: string) => {
        if (name === "flush_ad_pitch_shards_batch") {
          pitchCalls += 1;
          return {
            data: {
              success: true,
              flushed_ads: 0,
              skipped_ads: 2,
              drained_rows: 0,
              dropped_orphans: 0,
              has_more: true,
            },
            error: null,
          };
        }
        return { data: { success: true, has_more: false }, error: null };
      });
      const res2 = await POST(req);
      expect(res2.status).toBe(200);
      expect(pitchCalls).toBe(1);
    });
  });

  describe("5. flush_bookmark_messages_batch SKIP LOCKED + cleared-ad guard + lossless busy requeue", () => {
    it("SQL adds FOR NO KEY UPDATE SKIP LOCKED, bookmark_count > 0 guard with ad_bookmarks fallback, and busy_ad_ids", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261229090000_pitch_bookmark_summary_scale_hardening.sql"
      );
      const fn = extractFunctionDef(sql, "flush_bookmark_messages_batch");
      expect(fn).toContain("FOR NO KEY UPDATE OF a SKIP LOCKED");
      expect(fn).toContain("COALESCE(a.bookmark_count, 0) > 0");
      expect(fn).toContain("EXISTS (SELECT 1 FROM public.ad_bookmarks b WHERE b.ad_id = a.id LIMIT 1)");
      expect(fn).toContain("'busy_ad_ids'");
      expect(fn).toContain("reminder_sent_count = COALESCE(a.reminder_sent_count, 0) + 1");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;"
      );
    });

    it("bookmarkBuffers requeues busy_ad_ids losslessly and skips deleting ad:detail for contended ads", async () => {
      const pushedBack: Array<{ key: string; value: string }> = [];
      const deletedKeys: string[] = [];
      const rawEntry1 = `v1|${VALID_AD_ID}|adv@example.com|1798540000|Hello saved buyer 1`;
      const rawEntry2 = `v1|${VALID_AD_ID_2}|adv@example.com|1798540000|Hello saved buyer 2`;
      let popped = false;
      const rpcMock = vi.fn(async () => ({
        data: { inserted: 1, skipped: 0, busy_ad_ids: [VALID_AD_ID_2] },
        error: null,
      }));
      const mockRedis = {
        status: "ready",
        eval: vi.fn(async (script: string) => {
          if (script.includes("LRANGE") && script.includes("LTRIM")) {
            if (popped) return [];
            popped = true;
            return [rawEntry1, rawEntry2];
          }
          return 0;
        }),
        pipeline: () => {
          const ops: Array<() => void> = [];
          const p: any = {
            rpush: (key: string, val: string) => {
              ops.push(() => pushedBack.push({ key, value: val }));
              return p;
            },
            hincrby: () => p,
            del: (key: string) => {
              ops.push(() => deletedKeys.push(key));
              return p;
            },
            exec: async () => {
              ops.forEach((fn) => fn());
              return ops.map(() => [null, 1]);
            },
          };
          return p;
        },
        del: vi.fn(async (key: string) => {
          deletedKeys.push(key);
          return 1;
        }),
        srem: vi.fn(async () => 1),
        llen: vi.fn(async () => pushedBack.length),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
        recoverOrphanedProcessingKeys: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
        isBookmarkDbCircuitOpen: () => false,
        recordBookmarkDbFailure: vi.fn(),
        recordBookmarkDbSuccess: vi.fn(),
        tryBeginBookmarkDbHalfOpenProbe: () => () => {},
      }));

      const { flushBookmarkMessageShardDetailed } = await import("@/lib/bookmarks/bookmarkBuffers");
      const res = await flushBookmarkMessageShardDetailed(0, { maxBatchSize: 10, maxBatches: 2 });
      expect(res.flushed).toBe(1);
      expect(res.skipped).toBe(0);
      expect(res.hasMore).toBe(true);
      expect(pushedBack).toHaveLength(1);
      expect(pushedBack[0].value).toContain(VALID_AD_ID_2);
      expect(deletedKeys).toContain(`ad:detail:${VALID_AD_ID}`);
      expect(deletedKeys).not.toContain(`ad:detail:${VALID_AD_ID_2}`);
    });

    it("matches busy_ad_ids case-insensitively, ignores non-fatal hincrby hint failures, and updates active shard hint on non-pipeline fallback", async () => {
      const upperBusyId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
      const lowerBusyId = upperBusyId.toLowerCase();
      const rawUpper = `v1|${upperBusyId}|adv@example.com|1798540000|Upper UUID reminder`;
      const pushedBack: string[] = [];
      const deletedKeys: string[] = [];
      let popped = false;
      const mockRedisPipeHintFail = {
        status: "ready",
        eval: vi.fn(async (script: string) => {
          if (script.includes("LRANGE") && script.includes("LTRIM")) {
            if (popped) return [];
            popped = true;
            return [rawUpper];
          }
          return 0;
        }),
        pipeline: () => {
          const ops: Array<{ type: "rpush" | "hincrby"; val?: string }> = [];
          const p: any = {
            rpush: (_key: string, val: string) => {
              ops.push({ type: "rpush", val });
              return p;
            },
            hincrby: () => {
              ops.push({ type: "hincrby" });
              return p;
            },
            exec: async () =>
              ops.map((op) => {
                if (op.type === "rpush") {
                  pushedBack.push(op.val!);
                  return [null, 1];
                }
                return [new Error("transient hint failure"), null];
              }),
          };
          return p;
        },
        del: vi.fn(async (k: string) => {
          deletedKeys.push(k);
          return 1;
        }),
        srem: vi.fn(async () => 1),
        llen: vi.fn(async () => pushedBack.length),
      };

      vi.doMock("@/lib/redis", () => ({
        default: mockRedisPipeHintFail,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: { inserted: 0, skipped: 0, busy_ad_ids: [lowerBusyId] },
            error: null,
          })),
        },
      }));
      vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
        recoverOrphanedProcessingKeys: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
        isBookmarkDbCircuitOpen: () => false,
        recordBookmarkDbFailure: vi.fn(),
        recordBookmarkDbSuccess: vi.fn(),
        tryBeginBookmarkDbHalfOpenProbe: () => () => {},
      }));

      const { flushBookmarkMessageShardDetailed } = await import("@/lib/bookmarks/bookmarkBuffers");
      const r1 = await flushBookmarkMessageShardDetailed(0, { maxBatchSize: 10, maxBatches: 2 });
      expect(r1.dbError).toBe(false);
      expect(r1.hasMore).toBe(true);
      expect(pushedBack).toHaveLength(1);
      expect(pushedBack[0]).toContain(upperBusyId);
      expect(deletedKeys).not.toContain(`ad:detail:${upperBusyId}`);
      expect(deletedKeys.some((k) => k.startsWith("queue:{bm_s0}:bookmark_messages:0:processing:"))).toBe(true);

      // Non-pipeline fallback must also call hincrby on REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS
      vi.resetModules();
      popped = false;
      const hincrbyMock = vi.fn(async () => 1);
      const rpushMock = vi.fn(async () => 1);
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          eval: vi.fn(async (script: string) => {
            if (script.includes("LRANGE") && script.includes("LTRIM")) {
              if (popped) return [];
              popped = true;
              return [rawUpper];
            }
            return 0;
          }),
          rpush: rpushMock,
          hincrby: hincrbyMock,
          del: vi.fn(async () => 1),
          srem: vi.fn(async () => 1),
          llen: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: { inserted: 0, skipped: 0, busy_ad_ids: [lowerBusyId] },
            error: null,
          })),
        },
      }));
      vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
        recoverOrphanedProcessingKeys: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
        isBookmarkDbCircuitOpen: () => false,
        recordBookmarkDbFailure: vi.fn(),
        recordBookmarkDbSuccess: vi.fn(),
        tryBeginBookmarkDbHalfOpenProbe: () => () => {},
      }));
      const buffers2 = await import("@/lib/bookmarks/bookmarkBuffers");
      const r2 = await buffers2.flushBookmarkMessageShardDetailed(0, { maxBatchSize: 10, maxBatches: 2 });
      expect(r2.dbError).toBe(false);
      expect(rpushMock).toHaveBeenCalledTimes(1);
      expect(hincrbyMock).toHaveBeenCalledWith(buffers2.REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS, "0", 1);
    });

    it("flush_bookmark_messages_batch locks candidate_ads without duplicate ad_bookmarks EXISTS probes, and lifecycle backs off on zero-progress hasMore", async () => {
      const sql = readRepoFile(
        "supabase/migrations/20261229090000_pitch_bookmark_summary_scale_hardening.sql"
      );
      const fn = extractFunctionDef(sql, "flush_bookmark_messages_batch");
      const existsMatches = fn.match(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+public\.ad_bookmarks/g) || [];
      expect(existsMatches).toHaveLength(2);
      expect(fn).toContain("JOIN candidate_ads c ON c.ad_id = a.id");

      const orchestratorSrc = readRepoFile("lib/services/cronOrchestrator.ts");
      expect(orchestratorSrc).toContain("async function drainAdPitchShardsBounded");
      expect(orchestratorSrc).toContain("typeof payload.has_more === \"boolean\"");
      const cleanupSrc = readRepoFile("lib/cron/databaseCleanupTasks.ts");
      expect(cleanupSrc).toContain("typeof payload.has_more === \"boolean\"");

      vi.doMock("@/lib/redis", () => ({
        default: { status: "ready", eval: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
        isBookmarkDbCircuitOpen: () => false,
      }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
        BOOKMARK_MSG_SHARD_COUNT: 16,
        getBookmarkMsgQueueMetrics: vi.fn(async () => ({
          activeShards: [0],
          usedFallback: false,
        })),
        flushBookmarkMessageShardDetailed: vi.fn(async () => ({
          flushed: 0,
          skipped: 0,
          batches: 1,
          remainingDepth: 1,
          hasMore: true,
          dbError: false,
          circuitOpen: false,
        })),
        flushBookmarkMessageShardToDB: vi.fn(),
        flushBookmarkMessageQueueToDB: vi.fn(async () => ({ flushed: 0, skipped: 0 })),
        flushBookmarkStateBuffersToDB: vi.fn(async () => ({})),
        runWithBookmarkMsgShardLock: vi.fn(async (_s: unknown, fnArg: (ctx: any) => Promise<any>) => ({
          acquired: true,
          value: await fnArg({ isLockLost: () => false }),
        })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getClickHouseClient: () => null,
        flushAllClickHouseQueues: vi.fn(async () => true),
      }));
      vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
      vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn(async () => ({})) } }));

      const lifecycle = await import("@/lib/workers/lifecycle");
      lifecycle.resetBookmarkMsgDrainStateForTest();
      const cycle = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
      expect(cycle.hasMore).toBe(true);
      expect(cycle.nextDelayMs).toBe(1_000);
    });
  });

  describe("6. P1 parity, bounds, notification user_id + logging, and cache-first ownership check", () => {
    it("get_user_bookmark_summary_atomic bounds scan to 10,000 matching index order and excludes expired platform posts", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261229090000_pitch_bookmark_summary_scale_hardening.sql"
      );
      const fn = extractFunctionDef(sql, "get_user_bookmark_summary_atomic");
      expect(fn).toContain("SET search_path = public, pg_temp");
      expect(fn).toContain("SET statement_timeout = '3000ms'");
      expect(fn).toContain("v_scan_cap CONSTANT INTEGER := 10000");
      expect(fn).toContain("ORDER BY b.created_at DESC");
      expect(fn).toContain("LIMIT v_scan_cap");
      expect(fn).toContain("COALESCE(a.is_admin_post, FALSE) AND COALESCE(a.cost_per_impression, 0) <= 0");
      expect(fn).toContain("make_interval(days => GREATEST(1, LEAST(365, COALESCE(a.campaign_days, 1)))::INTEGER)");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT, TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;"
      );
    });

    it("Web pitchService sends user_id, logs notification insert errors, and checks Redis before DB with _ownerHash", async () => {
      const ownerEmail = "owner@example.com";
      const ownerHash = crypto.createHash("sha256").update(ownerEmail).digest("hex").slice(0, 32);
      const insertedNotifs: any[] = [];
      let dbQueries = 0;
      const kv = new Map<string, string>([
        [
          `pitch:list:v1:${VALID_AD_ID}`,
          JSON.stringify({
            success: true,
            adTitle: "Fast Cached Ad",
            bookmarkCount: 10,
            pitchRequestCount: 2,
            pendingPitchCount: 1,
            items: [],
            nextCursor: null,
            hasMore: false,
            _ownerHash: ownerHash,
          }),
        ],
      ]);

      const mockDb = {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            buyer_email: "buyer@example.com",
            request: { id: VALID_REQ_ID, ad_id: VALID_AD_ID, status: "pitched" },
          },
          error: null,
        })),
        from: vi.fn((table: string) => {
          if (table === "notifications") {
            return {
              insert: vi.fn(async (rows: any[]) => {
                insertedNotifs.push(...rows);
                return { error: { message: "simulated insert error" } };
              }),
            };
          }
          dbQueries += 1;
          const chain: any = {
            select: () => chain,
            eq: () => chain,
            maybeSingle: async () => ({
              data: table === "addsactive" ? { id: VALID_AD_ID, user_email: ownerEmail } : null,
              error: null,
            }),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => kv.get(k) ?? null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => BUYER_UUID),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => ({ restricted: false })),
      }));
      vi.doMock("@/lib/feed/publisherProfiles", () => ({
        hydratePublisherProfiles: vi.fn(async () => {}),
        sanitizePublicPublisherProfile: vi.fn(() => ({ business_name: "Acme" })),
      }));
      const invalidateSpy = vi.fn(async () => {});
      const webhookSpy = vi.fn(async () => {});
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: invalidateSpy,
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: webhookSpy,
      }));

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { listPitchRequestsForAdvertiser, sendPitchForAdvertiser } = await import(
        "@/lib/bookmarks/pitchService"
      );

      // Owner hits Redis cache with 0 DB queries and _ownerHash stripped
      const hit = await listPitchRequestsForAdvertiser(ownerEmail, VALID_AD_ID);
      expect(hit.status).toBe(200);
      expect(hit.adTitle).toBe("Fast Cached Ad");
      expect("_ownerHash" in hit).toBe(false);
      expect(dbQueries).toBe(0);

      // Attacker mismatches _ownerHash -> falls through to DB -> 403
      const denied = await listPitchRequestsForAdvertiser("attacker@example.com", VALID_AD_ID);
      expect(denied.status).toBe(403);
      expect(dbQueries).toBeGreaterThan(0);

      // Send pitch passes user_id explicitly, logs insert failure, and skips phantom cache/webhook dispatch
      await sendPitchForAdvertiser(ownerEmail, VALID_REQ_ID, "Special discount!");
      expect(insertedNotifs[0].user_id).toBe(BUYER_UUID);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to insert pitch notification"),
        "simulated insert error"
      );
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(webhookSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it("Edge pitch.ts checks pitch:list:v1 before DB, strips _ownerHash, blocks IDOR, and transpiles cleanly", async () => {
      const pitchSrc = readRepoFile("supabase/functions/campaigns-action/pitch.ts");
      const transpiled = ts.transpileModule(pitchSrc, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          strict: true,
        },
        reportDiagnostics: true,
        fileName: "supabase/functions/campaigns-action/pitch.ts",
      });
      expect(transpiled.diagnostics || []).toEqual([]);

      const oldDeno = (globalThis as any).Deno;
      (globalThis as any).Deno = { env: { get: () => "" } };
      try {
        const ownerEmail = "owner@example.com";
        const ownerHash = crypto.createHash("sha256").update(ownerEmail).digest("hex").slice(0, 32);
        const cachedPayload = JSON.stringify({
          success: true,
          status: 200,
          adTitle: "Edge Fast Ad",
          bookmarkCount: 4,
          pitchRequestCount: 1,
          pendingPitchCount: 1,
          items: [],
          nextCursor: null,
          hasMore: false,
          _ownerHash: ownerHash,
        });

        vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
          errorResponse: (msg: string, status = 400) =>
            new Response(JSON.stringify({ error: msg }), { status }),
          jsonResponse: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        }));
        const edgePipelineCalls: Array<Array<Array<string | number>>> = [];
        vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true })),
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            edgePipelineCalls.push(cmds);
            return [{ result: cachedPayload }];
          }),
        }));
        vi.doMock("../../supabase/functions/_shared/bookmarkRestrictionGuard.ts", () => ({
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false })),
        }));
        vi.doMock("../../supabase/functions/_shared/userIdResolver.ts", () => ({
          resolveUserIdByEmailEdge: vi.fn(async () => BUYER_UUID),
        }));
        vi.doMock("../../supabase/functions/campaigns-action/feedProfiles.ts", () => ({
          getOpaquePublisherKeyEdge: vi.fn(async () => "pub_x"),
          hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
        }));

        const pitchMod: any = await import(
          /* @vite-ignore */ "../../supabase/functions/campaigns-action/" + "pitch"
        );
        let dbQueries = 0;
        const supabaseRead = {
          from: (tbl: string) => {
            dbQueries += 1;
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: tbl === "addsactive" ? { id: VALID_AD_ID, user_email: ownerEmail } : null,
                  }),
                }),
              }),
            };
          },
        };

        const hit = await pitchMod.handleListPitchRequestsEdge(supabaseRead, ownerEmail, {
          adId: VALID_AD_ID,
        });
        expect(hit.status).toBe(200);
        const hitJson = await hit.json();
        expect(hitJson.adTitle).toBe("Edge Fast Ad");
        expect("_ownerHash" in hitJson).toBe(false);
        expect("status" in hitJson).toBe(false);
        expect(dbQueries).toBe(0);

        const denied = await pitchMod.handleListPitchRequestsEdge(
          supabaseRead,
          "attacker@example.com",
          { adId: VALID_AD_ID }
        );
        expect(denied.status).toBe(403);
        expect(dbQueries).toBeGreaterThan(0);

        // Failed notification insert in Edge logs warning and skips phantom webhook/cache invalidation
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        edgePipelineCalls.length = 0;
        const failingInsertSupabase = {
          rpc: vi.fn(async () => ({
            data: {
              success: true,
              buyer_email: "buyer@example.com",
              request: { id: VALID_REQ_ID, ad_id: VALID_AD_ID, status: "pitched" },
            },
            error: null,
          })),
          from: () => ({
            insert: async () => ({ error: { message: "edge insert error" } }),
          }),
        };
        const sendRes = await pitchMod.handleSendPitchEdge(failingInsertSupabase, ownerEmail, {
          requestId: VALID_REQ_ID,
          message: "Special offer for you!",
        });
        expect(sendRes.status).toBe(200);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Failed to insert pitch notification"),
          "edge insert error"
        );
        const allPipeCmds = edgePipelineCalls.flat();
        expect(
          allPipeCmds.some((c) => c[0] === "INCR" && c[1] === "notifications:ver:buyer@example.com")
        ).toBe(false);
        warnSpy.mockRestore();
      } finally {
        (globalThis as any).Deno = oldDeno;
      }
    });

    it("bookmarkCampaignActions keeps ad:detail cache contract while DB flush_bookmark_messages_batch enforces cooldown", () => {
      const src = readRepoFile("lib/bookmarks/bookmarkCampaignActions.ts");
      expect(src).toContain("redisConnection.get(`ad:detail:${cleanAdId}`)");
    });
  });

  describe("7. Archive reminder_sent_count, 3-statement EPQ fix, and reminder_sent_count UI surfacing", () => {
    it("20261229100000 restores reminder_sent_count in archive_completed_ad and hardens EPQ/clear locking", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261229100000_bookmark_archive_epq_hardening.sql"
      );
      const archiveFn = extractFunctionDef(sql, "archive_completed_ad");
      expect(archiveFn).toContain("'reminder_sent_count'");
      expect(
        archiveFn.match(/'reminder_sent_count'/g)?.length || 0
      ).toBeGreaterThanOrEqual(2);
      expect(archiveFn).toContain(
        "ELSIF v_col.column_name IN ('inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count', 'pending_pitch_count', 'pin_count')"
      );
      expect(archiveFn).toContain("SECURITY DEFINER");
      expect(archiveFn).toContain("SET search_path = public, pg_temp");

      const flushFn = extractFunctionDef(sql, "flush_bookmark_messages_batch");
      expect(flushFn).toContain("-- Statement 1:");
      expect(flushFn).toContain("-- Statement 2:");
      expect(flushFn).toContain("-- Statement 3:");
      expect(flushFn).toContain("FOR NO KEY UPDATE OF a SKIP LOCKED");
      expect(flushFn).toContain("COALESCE(a.bookmark_count, 0) > 0");
      expect(flushFn).toContain(
        "OR EXISTS (SELECT 1 FROM public.ad_bookmarks b WHERE b.ad_id = a.id LIMIT 1)"
      );
      expect(flushFn).toContain("WHERE a.id = d.ad_id");
      // Statement 3 must re-check ban status after acquiring the row lock
      const stmt3 = flushFn.slice(flushFn.indexOf("-- Statement 3:"));
      expect(stmt3).toContain("bookmark_perm_banned");
      expect(stmt3).toContain("bookmark_restricted_until");
      expect(stmt3).toContain(
        "COALESCE(a.bookmark_count, 0) > 0"
      );
      expect(stmt3).toContain("public.ad_bookmarks b");

      const clearFn = extractFunctionDef(sql, "clear_ad_bookmarks_atomic");
      const lockPos = clearFn.indexOf("FROM public.addsactive");
      const delMsgPos = clearFn.indexOf("DELETE FROM public.ad_bookmark_messages");
      expect(lockPos).toBeGreaterThan(-1);
      expect(delMsgPos).toBeGreaterThan(lockPos);
      expect(clearFn).toContain("FOR NO KEY UPDATE;");

      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;"
      );
      expect(sql).not.toMatch(/\.ilike\(/i);
      expect(sql).not.toMatch(/\bILIKE\b/i);
    });

    it("surfaces reminder_sent_count in completedAdSnapshot, BookmarkReminderModal, and MyAdCardFooter", () => {
      const snapshotSrc = readRepoFile("lib/ads/completedAdSnapshot.ts");
      expect(snapshotSrc).toContain('"reminder_sent_count" in row');
      expect(snapshotSrc).toContain("reminder_sent_count:");

      const modalSrc = readRepoFile("components/MyAds/BookmarkReminderModal.tsx");
      expect(modalSrc).toContain("Reminders sent");
      expect(modalSrc).toContain("ad?.reminder_sent_count");

      const footerSrc = readRepoFile("components/MyAds/MyAdCardFooter.tsx");
      expect(footerSrc).toContain("ad.reminder_sent_count");
      expect(footerSrc).toContain("remindTitle");
      expect(footerSrc).not.toContain("style={{");
    });
  });
});
