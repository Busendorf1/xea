import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

function runHookOnce<TProps, TResult>(hookFn: (props: TProps) => TResult, props: TProps): TResult {
  const internals = (React as any)
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevDispatcher = internals.H;
  internals.H = {
    useMemo: (fn: () => any) => fn(),
    useCallback: (fn: any) => fn,
    useEffect: () => {},
  };
  try {
    return hookFn(props);
  } finally {
    internals.H = prevDispatcher;
  }
}

describe("Campaigns KPI Summary: Bookmarked, Pitched, Reminders Sent & Pinned Bookmarks", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("GET /api/campaigns reads O(1) reminder_sent_count with zero ad_bookmark_messages queries, skips legacy Redis MGET, avoids double-count, and caches on V3 HIT", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T22:00:00.000Z"));
    vi.stubEnv("EARN_TOKEN_SECRET", "test-secret-campaign-kpi-metrics");

    const ad1 = "11111111-1111-4111-8111-111111111111";
    const ad2 = "22222222-2222-4222-8222-222222222222";
    const pendingMap = new Map<string, { message: string; sentAt: string }>([
      // Newer than last_bookmark_message_at -> +1
      [ad1, { message: "Flash sale!", sentAt: "2026-12-28T21:59:50.000Z" }],
      // Equal to last_bookmark_message_at -> +0 (already flushed, no double count)
      [ad2, { message: "Already saved!", sentAt: "2026-12-28T20:00:00.000Z" }],
    ]);
    const pendingMessagesSpy = vi.fn(async () => pendingMap);

    const cachedStore = new Map<string, any>();
    const queriedTables: string[] = [];
    const fromSpy = vi.fn((table: string) => {
      queriedTables.push(table);
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        in: vi.fn(() => chain),
        gte: vi.fn(() => chain),
        order: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        then: (resolve: (val: any) => void) => {
          if (table === "addsactive") {
            return resolve({
              data: [
                {
                  id: ad1,
                  user_email: "adv@paayh.com",
                  impressions: 500,
                  impression_count: 100,
                  bookmark_count: 12,
                  pin_count: 4,
                  pitch_request_count: 7,
                  pending_pitch_count: 2,
                  reminder_sent_count: 2,
                  last_bookmark_message_at: "2026-12-27T20:00:00.000Z",
                },
                {
                  id: ad2,
                  user_email: "adv@paayh.com",
                  impressions: 500,
                  impression_count: 44,
                  bookmark_count: 5,
                  pin_count: 1,
                  pitch_request_count: 3,
                  pending_pitch_count: 0,
                  reminder_sent_count: 1,
                  last_bookmark_message_at: "2026-12-28T20:00:00.000Z",
                },
              ],
              error: null,
            });
          }
          if (table === "blocked_advertisers") {
            return resolve({ count: 0, error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return chain;
    });
    const rpcSpy = vi.fn(async () => ({ data: null, error: null }));

    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      getPendingBookmarkCountDeltas: vi.fn(async () => ({})),
      getPendingBookmarkMessagesByAdIds: pendingMessagesSpy,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getCampaignDeliveryCounts: vi.fn(async () => ({})),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      getBookmarkRestrictionStatus: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
      resolveBaseBookmarkCounts: vi.fn(async (ads: any[]) =>
        Object.fromEntries(ads.map((a) => [a.id, a.bookmark_count ?? 0]))
      ),
      overlayCampaignBookmarkCounts: vi.fn(async (ads: any[]) => ads),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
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
      getCachedUserCampaigns: vi.fn(async (email: string) => cachedStore.get(email) ?? null),
      setCachedUserCampaigns: vi.fn(async (email: string, val: any) => {
        cachedStore.set(email, val);
      }),
      invalidateCachedUserCampaigns: vi.fn(async (email: string) => {
        cachedStore.delete(email);
      }),
      evictAdFromL1FeedCaches: vi.fn(),
      registerL1FeedEvictionHandler: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: fromSpy },
      supabaseReadOnly: { rpc: rpcSpy, from: fromSpy },
    }));

    const { GET } = await import("@/app/api/campaigns/route");

    const missRes = await GET(new NextRequest("http://localhost:3000/api/campaigns"));
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("x-cache")).toBe("MISS");
    expect(queriedTables).not.toContain("ad_bookmark_messages");
    expect(pendingMessagesSpy).toHaveBeenCalledWith(
      expect.arrayContaining([ad1, ad2]),
      { skipLegacyMget: true }
    );
    const missJson = await missRes.json();
    expect(missJson.adsActive.find((a: any) => a.id === ad1).reminder_sent_count).toBe(3); // 2 base + 1 pending newer
    expect(missJson.adsActive.find((a: any) => a.id === ad2).reminder_sent_count).toBe(1); // 1 base + 0 (already flushed)

    // HIT must serve cached O(1) reminder_sent_count + live pending overlay with zero DB queries
    fromSpy.mockClear();
    const hitRes = await GET(new NextRequest("http://localhost:3000/api/campaigns"));
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("x-cache")).toBe("HIT");
    expect(fromSpy).not.toHaveBeenCalled();
    const hitJson = await hitRes.json();
    expect(hitJson.adsActive.find((a: any) => a.id === ad1).reminder_sent_count).toBe(3);
    expect(hitJson.adsActive.find((a: any) => a.id === ad2).reminder_sent_count).toBe(1);
  });

  it("getPendingBookmarkMessagesByAdIds skips legacy per-ad MGET when skipLegacyMget is true", async () => {
    vi.doUnmock("@/lib/bookmarks/bookmarkBuffers");
    const mgetSpy = vi.fn(async () => []);
    const pipelineHmgetSpy = vi.fn();
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        pipeline: () => {
          const ops: any[] = [];
          const pipe: any = {
            hmget: (...args: any[]) => {
              pipelineHmgetSpy(...args);
              ops.push([null, args.slice(1).map(() => null)]);
              return pipe;
            },
            exec: async () => ops,
          };
          return pipe;
        },
        mget: mgetSpy,
      },
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));

    const { getPendingBookmarkMessagesByAdIds } = await import("@/lib/bookmarks/bookmarkBuffers");
    const res = await getPendingBookmarkMessagesByAdIds(
      ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
      { skipLegacyMget: true }
    );
    expect(res.size).toBe(0);
    expect(pipelineHmgetSpy).toHaveBeenCalled();
    expect(mgetSpy).not.toHaveBeenCalled();
  });

  it("migration 20261229010000 defines O(1) reminder_sent_count, inline increments, archive drain parity, resumable backfill, and service_role lockdown", () => {
    const sql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229010000_reminder_sent_count_counter.sql"),
      "utf8"
    );
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS reminder_sent_count INTEGER NOT NULL DEFAULT 0");
    expect(sql).toContain("reminder_sent_count = COALESCE(reminder_sent_count, 0) + 1");
    expect(sql).toContain("reminder_sent_count = COALESCE(a.reminder_sent_count, 0) + 1");
    expect(sql).toContain("ad_pitch_shards");
    expect(sql).toContain("ad_pin_shards");
    expect(sql).toContain("backfill_reminder_sent_counts_batch");
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.backfill_reminder_sent_counts_batch(INT, UUID) FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.backfill_reminder_sent_counts_batch(INT, UUID) TO service_role;");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it("subsequent migrations (20261229030000 & 20261229040000) preserve reminder_sent_count resets and archival without regressing lock order", () => {
    const pinAuditSql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229030000_bookmark_pin_audit_fixes.sql"),
      "utf8"
    );
    const clearStart = pinAuditSql.indexOf("CREATE OR REPLACE FUNCTION public.clear_ad_bookmarks_atomic");
    const archiveStart = pinAuditSql.indexOf("CREATE OR REPLACE FUNCTION public.archive_completed_ad");
    const clearBody = pinAuditSql.slice(clearStart, archiveStart);
    expect(clearBody).toContain("UPDATE public.addsactive SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0");
    expect(clearBody).toContain("UPDATE public.completed_ads SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0");
    expect(clearBody).toContain("UPDATE public.addscompleted SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0");
    expect(clearBody).toContain("UPDATE public.adds SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0");
    expect(clearBody.indexOf("UPDATE public.addsactive")).toBeLessThan(
      clearBody.indexOf("DELETE FROM public.ad_pin_shards")
    );

    const geoSql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229040000_ad_geo_distribution.sql"),
      "utf8"
    );
    expect(geoSql).toContain("'reminder_sent_count',");
    expect(geoSql).toContain("'fraud_intercepted_count', 'bookmark_count', 'reminder_sent_count',");

    const edgeSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/manageBoostAndList.ts"),
      "utf8"
    );
    expect(edgeSrc).toContain('"pitch_request_count",');
    expect(edgeSrc).toContain('"pending_pitch_count",');
    expect(edgeSrc).toContain('"reminder_sent_count",');
    expect(edgeSrc).toContain('event: "edge_pitch_shard_deltas_truncated"');
    const overlayStart = edgeSrc.indexOf("async function applyEdgeLiveOverlays(");
    const listStart = edgeSrc.indexOf("export async function handleListCampaigns(");
    const overlayBody = edgeSrc.slice(overlayStart, listStart);
    expect(overlayBody).not.toContain("fetchEdgePinShardDeltas(");
    expect(overlayBody).not.toContain("fetchEdgePitchShardDeltas(");
    expect(edgeSrc).toContain('["HMGET", `pending:bm_msg:${nowBucket - idx}`, ...geoAdIds]');
  });

  it("deleteBookmarkMessageAndSyncLatest falls back cleanly when reminder_sent_count column is missing (pre-migration deploy)", async () => {
    const updates: Array<{ table: string; payload: Record<string, any> }> = [];
    const mockDb = {
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          delete: () => chain,
          upsert: async () => ({ error: null }),
          update: (payload: Record<string, any>) => {
            updates.push({ table, payload });
            const err =
              "reminder_sent_count" in payload
                ? { code: "42703", message: 'column "reminder_sent_count" of relation does not exist' }
                : null;
            return { eq: async () => ({ error: err }) };
          },
          maybeSingle: async () => {
            if (table === "ad_bookmark_messages") {
              return { data: null, error: null };
            }
            return { data: null, error: null };
          },
          then: (resolve: (val: any) => void) => {
            if (table === "ad_bookmark_messages") {
              return resolve({ data: [], count: 0, error: null });
            }
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      },
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn(async () => 1), hdel: vi.fn(async () => 1) },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => {}),
    }));

    const { deleteBookmarkMessageAndSyncLatest } = await import(
      "@/lib/admin/bookmarkMessagesMutations"
    );
    const res = await deleteBookmarkMessageAndSyncLatest({
      adId: "11111111-1111-4111-8111-111111111111",
      advertiserEmail: "adv@paayh.com",
      message: "Removed msg",
      archiveRows: async () => {},
    });
    expect(res.deleted).toBe(true);
    for (const tbl of ["addsactive", "completed_ads", "adds", "addscompleted"]) {
      expect(
        updates.some(
          (u) =>
            u.table === tbl &&
            !("reminder_sent_count" in u.payload) &&
            u.payload.last_bookmark_message === null &&
            u.payload.last_bookmark_message_at === null
        )
      ).toBe(true);
    }
  });

  it("useMyAdsDerivedAndRealtime aggregates bookmarked, pitched, reminders sent, and pinned bookmarks safely", async () => {
    const { useMyAdsDerivedAndRealtime } = await import(
      "@/components/MyAds/useMyAdsDerivedAndRealtime"
    );

    const activeAds = [
      {
        id: "ad-1",
        allow_bookmark: true,
        bookmark_count: 10,
        pin_count: 4,
        pitch_request_count: 6,
        pending_pitch_count: 2,
        reminder_sent_count: 3,
      },
      {
        id: "ad-2",
        // Bookmarks disabled -> bookmark_count & pin_count excluded, historical pitches & reminders kept
        allow_bookmark: false,
        bookmark_count: 9,
        pin_count: 5,
        pitch_request_count: 2,
        pending_pitch_count: 5, // clamped so pitched never goes negative
        reminder_sent_count: 1,
      },
    ] as any[];

    const reviewAds = [
      // Duplicate ID must not double count
      {
        id: "ad-1",
        allow_bookmark: true,
        bookmark_count: 10,
        pin_count: 4,
        pitch_request_count: 6,
        pending_pitch_count: 2,
        reminder_sent_count: 3,
      },
      {
        id: "ad-3",
        allow_bookmark: true,
        bookmark_count: 3,
        pin_count: 2,
        pitch_request_count: 4,
        pending_pitch_count: 1,
        reminder_sent_count: 2,
      },
    ] as any[];

    const derived = runHookOnce(useMyAdsDerivedAndRealtime, {
      userEmail: undefined,
      reviewAds,
      activeAds,
      setReviewAds: vi.fn(),
      setActiveTab: vi.fn(),
      setNoticeModal: vi.fn(),
      setUserWalletBalance: vi.fn(),
      setUserCountry: vi.fn(),
      searchQuery: "",
      sortBy: "newest",
      activeTab: "all",
      timeNow: Date.now(),
      apiAnalyticsSeries: null,
      apiAnalyticsSummary: null,
      fetchAds: vi.fn(async () => {}),
    });

    expect(derived.totalBookmarked).toBe(13); // 10 + 3 (ad-2 disabled, ad-1 deduped)
    expect(derived.totalPinnedBookmarks).toBe(6); // 4 + 2 (ad-2 disabled, ad-1 deduped)
    expect(derived.totalPitched).toBe(7); // (6-2) + max(0,2-5) + (4-1) = 4 + 0 + 3
    expect(derived.totalPitchRequests).toBe(12); // 6 + 2 + 4
    expect(derived.totalPendingPitches).toBe(8); // 2 + 5 + 1
    expect(derived.totalRemindersSent).toBe(6); // 3 + 1 + 2
  });

  it("CampaignKpiSummary renders Total Bookmarked, Total Pitched (with awaiting badge), Total Reminders Sent, and Total Pinned Bookmarks", async () => {
    vi.doMock("framer-motion", () => ({
      motion: {
        div: ({ children, className }: any) => React.createElement("div", { className }, children),
      },
    }));
    vi.doMock("@/lib/i18n/I18nProvider", () => ({
      useI18n: () => ({ t: (_k: string, fallback?: string) => fallback ?? _k }),
    }));

    const { default: CampaignKpiSummary } = await import(
      "@/components/MyAds/CampaignKpiSummary"
    );

    const html = renderToStaticMarkup(
      React.createElement(CampaignKpiSummary, {
        activeCount: 3,
        reviewCount: 0,
        totalImpressions: 144,
        totalClicks: 10,
        totalMutuals: 0,
        totalFraudIntercepted: 0,
        totalBookmarked: 28,
        totalPitched: 7,
        totalPitchRequests: 9,
        totalPendingPitches: 2,
        totalRemindersSent: 4,
        totalPinnedBookmarks: 11,
      })
    );

    expect(html).toContain("Total Bookmarked");
    expect(html).toContain("28");
    expect(html).toContain("Total Pitched");
    expect(html).toContain("2 awaiting");
    expect(html).toContain("9 total requests");
    expect(html).toContain("Total Reminders Sent");
    expect(html).toContain("4");
    expect(html).toContain("Total Pinned Bookmarks");
    expect(html).toContain("11");
  });
});
