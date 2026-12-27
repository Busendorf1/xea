import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

describe("Highlights end-to-end parity: delete, pause, highestBid, impression", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("DELETE /api/highlights/delete blocks when newsactive row belongs to another user (even if news row matches caller)", async () => {
    const deleteSpy = vi.fn().mockResolvedValue({ error: null });
    const purgeSpy = vi.fn().mockResolvedValue([]);
    const archiveSpy = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("alice@paayh.com"),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
    vi.doMock("@/lib/services/recoveryService", () => ({ archiveRowsToRecoveryTrash: archiveSpy }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn().mockResolvedValue(1) },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            delete: vi.fn(() => ({ eq: deleteSpy })),
            maybeSingle: vi.fn(async () => {
              if (table === "news") {
                return { data: { id: "hl-1", user_email: "alice@paayh.com", image_url: "a.png" }, error: null };
              }
              if (table === "newsactive") {
                return { data: { id: "hl-1", user_email: "bob@paayh.com", image_url: "b.png" }, error: null };
              }
              return { data: null, error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const { DELETE } = await import("../../app/api/highlights/delete/route");
    const res = await DELETE(new NextRequest("https://paayh.com/api/highlights/delete?id=hl-1", { method: "DELETE" }));

    expect(res.status).toBe(403);
    expect(archiveSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(purgeSpy).not.toHaveBeenCalled();
  });

  it("DELETE /api/highlights/delete aborts before purging storage if DB row delete fails", async () => {
    const purgeSpy = vi.fn().mockResolvedValue([]);
    const invalidateHlSpy = vi.fn().mockResolvedValue(undefined);
    const redisDelSpy = vi.fn().mockResolvedValue(1);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("alice@paayh.com"),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
    vi.doMock("@/lib/services/recoveryService", () => ({ archiveRowsToRecoveryTrash: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateAllHighlights: invalidateHlSpy,
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: redisDelSpy },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            delete: vi.fn(() => ({
              eq: vi.fn(async () =>
                table === "newsactive"
                  ? { error: { message: "transient db error" } }
                  : { error: null }
              ),
            })),
            maybeSingle: vi.fn(async () => {
              if (table === "news") {
                return { data: { id: "hl-2", user_email: "alice@paayh.com", image_url: "draft.png" }, error: null };
              }
              if (table === "newsactive") {
                return { data: { id: "hl-2", user_email: "alice@paayh.com", image_url: "live.png" }, error: null };
              }
              return { data: null, error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const { DELETE } = await import("../../app/api/highlights/delete/route");
    const res = await DELETE(new NextRequest("https://paayh.com/api/highlights/delete?id=hl-2", { method: "DELETE" }));

    expect(res.status).toBe(500);
    expect(purgeSpy).not.toHaveBeenCalled();
    expect(invalidateHlSpy).not.toHaveBeenCalled();
    expect(redisDelSpy).not.toHaveBeenCalled();
  });

  it("DELETE /api/highlights/delete deletes news, newsactive & bidded_highlights, deduplicates shared image_url, and invalidates caches", async () => {
    const purgedUrls: string[] = [];
    const deletedTables: string[] = [];
    const archivedTables: string[] = [];
    const invalidateHlSpy = vi.fn().mockResolvedValue(undefined);
    const redisDelSpy = vi.fn().mockResolvedValue(1);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("alice@paayh.com"),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      purgeStorageMedia: vi.fn(async (url: string) => {
        purgedUrls.push(url);
        return [];
      }),
    }));
    vi.doMock("@/lib/services/recoveryService", () => ({
      archiveRowsToRecoveryTrash: vi.fn(async (opts: any) => {
        archivedTables.push(opts.sourceTable);
      }),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateAllHighlights: invalidateHlSpy,
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: redisDelSpy },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            delete: vi.fn(() => ({
              eq: vi.fn(async () => {
                deletedTables.push(table);
                return { error: null };
              }),
            })),
            maybeSingle: vi.fn(async () => ({
              data: { id: "hl-3", user_email: "alice@paayh.com", image_url: "https://x/news/shared.png" },
              error: null,
            })),
          };
          return chain;
        }),
      },
    }));

    const { DELETE } = await import("../../app/api/highlights/delete/route");
    const res = await DELETE(new NextRequest("https://paayh.com/api/highlights/delete?id=hl-3", { method: "DELETE" }));

    expect(res.status).toBe(200);
    expect(archivedTables.sort()).toEqual(["news", "newsactive"]);
    expect(deletedTables.sort()).toEqual(["bidded_highlights", "news", "newsactive"]);
    expect(purgedUrls).toEqual(["https://x/news/shared.png"]);
    expect(invalidateHlSpy).toHaveBeenCalledTimes(1);
    expect(redisDelSpy).toHaveBeenCalledWith("hl:meta:hl-3");
  });

  it("Edge handlePauseOrCancel delete_highlight rejects empty ID, checks ownership on both tables, archives both, and dedupes storage removal", async () => {
    const removedPaths: string[] = [];
    const archivedTables: string[] = [];
    const edgePath = "../../supabase/functions/campaigns-action/" + "engagementManage.ts";

    vi.doMock("https://esm.sh/@supabase/supabase-js@2", () => ({
      createClient: vi.fn(),
    }));
    vi.doMock("../../supabase/functions/_shared/recovery.ts", () => ({
      archiveRowsToRecoveryTrashEdge: vi.fn(async (_sb: any, opts: any) => {
        archivedTables.push(opts.sourceTable);
      }),
    }));
    vi.doMock("../../supabase/functions/_shared/categoryPool.ts", () => ({
      evictAdFromRedisCategoryPoolsEdge: vi.fn().mockResolvedValue(undefined),
      invalidateAdBudgetCacheEdge: vi.fn().mockResolvedValue(undefined),
      invalidateHighlightsPoolCacheEdge: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
      checkEdgeRateLimit: vi.fn().mockResolvedValue({ allowed: true, retryAfter: 0 }),
      upstashPipeline: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("../../supabase/functions/campaigns-action/feedAds.ts", () => ({
      evictAdFromEdgeL1FeedCaches: vi.fn(),
    }));
    vi.doMock("../../supabase/functions/campaigns-action/feedHighlights.ts", () => ({
      invalidateEdgeHighlightsPoolL1: vi.fn(),
    }));

    const origDeno = (globalThis as any).Deno;
    (globalThis as any).Deno = { env: { get: () => undefined } };
    try {
    const { handlePauseOrCancel } = await import(edgePath);

    const emptyRes = await handlePauseOrCancel(
      { from: vi.fn() },
      "alice@paayh.com",
      "delete_highlight",
      { highlightId: "   " }
    );
    expect(emptyRes.status).toBe(400);

    const mismatchSb = {
      from: vi.fn((table: string) => {
        const c: any = {
          select: vi.fn(() => c),
          eq: vi.fn(() => c),
          maybeSingle: vi.fn(async () =>
            table === "news"
              ? { data: { id: "hl-9", user_email: "alice@paayh.com", image_url: "https://x/news/alice_a.png" } }
              : { data: { id: "hl-9", user_email: "other@paayh.com", image_url: "https://x/news/other_b.png" } }
          ),
        };
        return c;
      }),
    };
    const mismatchRes = await handlePauseOrCancel(
      mismatchSb,
      "alice@paayh.com",
      "delete_highlight",
      { highlightId: "hl-9" }
    );
    expect(mismatchRes.status).toBe(403);

    const ownedSb = {
      storage: {
        from: vi.fn(() => ({
          remove: vi.fn(async (paths: string[]) => {
            removedPaths.push(...paths);
            return { error: null };
          }),
        })),
      },
      from: vi.fn((table: string) => {
        const c: any = {
          select: vi.fn(() => c),
          eq: vi.fn(() => c),
          like: vi.fn(() => c),
          neq: vi.fn(() => c),
          limit: vi.fn(async () => ({ data: [], error: null })),
          delete: vi.fn(() => c),
          then: (resolve: any) => resolve({ error: null }),
          maybeSingle: vi.fn(async () =>
            table === "news"
              ? { data: { id: "hl-10", user_email: "alice@paayh.com", image_url: "https://x/news/draft_img.png" } }
              : { data: { id: "hl-10", user_email: "alice@paayh.com", image_url: "https://x/news/live_img.png" } }
          ),
        };
        return c;
      }),
    };
    const okRes = await handlePauseOrCancel(
      ownedSb,
      "alice@paayh.com",
      "delete_highlight",
      { highlightId: "hl-10" }
    );
    expect(okRes.status).toBe(200);
    expect(archivedTables.sort()).toEqual(["news", "newsactive"]);
    expect(removedPaths.sort()).toEqual(["draft_img.png", "live_img.png"]);
    } finally {
      (globalThis as any).Deno = origDeno;
    }
  });

  it("handleHighestBidQuery includes highlight_type IS NULL rows for status highlights and isolates currency zones", async () => {
    const orFilters: string[] = [];
    vi.doMock("@/lib/utils/cache", () => ({
      registerL1HighlightsEvictionHandler: vi.fn(),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn(() => {
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            not: vi.fn(() => c),
            neq: vi.fn(() => c),
            ilike: vi.fn(() => c),
            or: vi.fn((expr: string) => {
              orFilters.push(expr);
              return c;
            }),
            order: vi.fn(() => c),
            limit: vi.fn(async () => ({
              data: [
                {
                  bid_price: 4200,
                  interest: "Business",
                  country: "Nigeria",
                  highlight_type: null,
                  created_at: new Date().toISOString(),
                  campaign_days: 3,
                  is_paused: false,
                },
              ],
              error: null,
            })),
          };
          return c;
        }),
      },
    }));

    const { handleHighestBidQuery } = await import("../../app/api/highlights/highlightsPool");
    const res = await handleHighestBidQuery("Business", "status", "Nigeria");
    const body = await res.json();

    expect(body.currency).toBe("NGN");
    expect(body.highestBid).toBe(4200);
    expect(orFilters.some((f) => f.includes("highlight_type.eq.status,highlight_type.is.null"))).toBe(true);
  });

  it("POST /api/highlights/impression rejects paused or expired highlights with 404 instead of caching exists:true", async () => {
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("viewer@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferHighlightImpression: vi.fn().mockResolvedValue(undefined),
      getPendingHighlightImpressionDeltas: vi.fn().mockResolvedValue({}),
    }));
    vi.doMock("@/lib/highlights/highlightImpressionToken", async (importOriginal) => {
      const actual: any = await importOriginal();
      return {
        ...actual,
        verifyHighlightImpressionToken: vi.fn().mockReturnValue({ valid: true }),
      };
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn(() => {
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "hl-paused-1",
                user_email: "owner@paayh.com",
                impression_count: 10,
                is_paused: true,
                created_at: new Date().toISOString(),
                campaign_days: 5,
              },
              error: null,
            })),
          };
          return c;
        }),
      },
    }));

    const { POST } = await import("../../app/api/highlights/impression/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/highlights/impression", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ highlightId: "hl-paused-1", impression_token: "tok" }),
      })
    );
    expect(res.status).toBe(404);
  });
});
