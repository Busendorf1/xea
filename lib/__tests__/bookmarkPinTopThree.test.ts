import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  applyBookmarkPinChange,
  sortBookmarksWithPins,
} from "@/components/Feed/BookmarksFeed";
import type { BookmarkedAdRecord } from "@/components/Feed/BookmarkFeedItem";
import { computeAdFinancials } from "@/lib/admin/adminMarketPrimitives";
import {
  buildCampaignPerformanceReport,
  buildInsightArchivalRecord,
} from "@/lib/ads/campaignReport";
import { buildCampaignInsightsRollup } from "@/lib/ads/campaignInsightsRollup";
import { sanitizePublicFeedItems } from "@/lib/feed/publisherProfiles";

const ROOT = process.cwd();
const readRepo = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function makeAd(
  id: string,
  overrides: Partial<BookmarkedAdRecord> = {}
): BookmarkedAdRecord {
  return {
    id,
    ad_content: `Ad ${id}`,
    ad_type: "business",
    user_email: "adv@example.com",
    impressions: 500,
    impression_count: 10,
    bookmarked_at: "2026-12-28T10:00:00.000Z",
    is_pinned: false,
    pinned_at: null,
    ...overrides,
  } as BookmarkedAdRecord;
}

describe("Pinned bookmarks: ordering & client helpers", () => {
  it("places newest pinned bookmark topmost (#1 -> #2 -> #3) and restores unpinned items cleanly", () => {
    const a = makeAd("11111111-1111-4111-8111-111111111111", {
      bookmarked_at: "2026-12-28T08:00:00.000Z",
    });
    const b = makeAd("22222222-2222-4222-8222-222222222222", {
      bookmarked_at: "2026-12-28T09:00:00.000Z",
    });
    const c = makeAd("33333333-3333-4333-8333-333333333333", {
      bookmarked_at: "2026-12-28T10:00:00.000Z",
    });
    const d = makeAd("44444444-4444-4444-8444-444444444444", {
      bookmarked_at: "2026-12-28T11:00:00.000Z",
    });

    // Initial order: d, c, b, a
    let list = sortBookmarksWithPins([a, b, c, d]);
    expect(list.map((x) => x.id)).toEqual([d.id, c.id, b.id, a.id]);

    // Pin a -> a becomes #1
    list = applyBookmarkPinChange(list, a.id, true, "2026-12-28T12:00:00.000Z");
    expect(list.map((x) => x.id)).toEqual([a.id, d.id, c.id, b.id]);

    // Pin b -> b becomes #1, a becomes #2
    list = applyBookmarkPinChange(list, b.id, true, "2026-12-28T12:01:00.000Z");
    expect(list.map((x) => x.id)).toEqual([b.id, a.id, d.id, c.id]);

    // Pin c -> c becomes #1, b becomes #2, a becomes #3
    list = applyBookmarkPinChange(list, c.id, true, "2026-12-28T12:02:00.000Z");
    expect(list.map((x) => x.id)).toEqual([c.id, b.id, a.id, d.id]);

    // Unpin b -> c #1, a #2, then unpinned d then b (natural sort)
    list = applyBookmarkPinChange(list, b.id, false, null);
    expect(list.map((x) => x.id)).toEqual([c.id, a.id, d.id, b.id]);

    // Pin d -> d becomes #1, c becomes #2, a becomes #3
    list = applyBookmarkPinChange(list, d.id, true, "2026-12-28T12:03:00.000Z");
    expect(list.map((x) => x.id)).toEqual([d.id, c.id, a.id, b.id]);
  });

  it("handles tie-breaking, microsecond precision, and malformed pinned_at safely", () => {
    const x = makeAd("11111111-1111-4111-8111-111111111111", {
      is_pinned: true,
      pinned_at: "2026-12-28T12:00:00.123456Z",
    });
    const xOlderMicro = makeAd("55555555-5555-4555-8555-555555555555", {
      is_pinned: true,
      pinned_at: "2026-12-28T12:00:00.123100Z",
    });
    const y = makeAd("22222222-2222-4222-8222-222222222222", {
      is_pinned: true,
      pinned_at: "2026-12-28T12:00:00.123456Z",
    });
    const bad = makeAd("33333333-3333-4333-8333-333333333333", {
      is_pinned: true,
      pinned_at: "not-a-date",
      bookmarked_at: "2026-12-28T13:00:00.000Z",
    });

    const sorted = sortBookmarksWithPins([xOlderMicro, x, bad, y]);
    expect(sorted.map((item) => item.id)).toEqual([y.id, x.id, xOlderMicro.id, bad.id]);
  });

  it("strips pin_count from public feed items so only advertiser and admin see it", () => {
    const { items } = sanitizePublicFeedItems(
      [
        {
          id: "11111111-1111-4111-8111-111111111111",
          user_email: "adv@example.com",
          ad_content: "Promo",
          bookmark_count: 15,
          pin_count: 4,
          is_pinned: true,
          pinned_at: "2026-12-28T12:00:00.000Z",
        },
      ],
      {},
      { viewerEmail: "viewer@example.com" }
    );
    expect(items[0]).not.toHaveProperty("pin_count");
    expect(items[0]).not.toHaveProperty("bookmark_count");
    expect(items[0].is_pinned).toBe(true);
    expect(items[0].pinned_at).toBe("2026-12-28T12:00:00.000Z");
  });
});

describe("POST /api/bookmarks/pin & getBookmarkedFeedForUser", () => {
  const ad1 = "11111111-1111-4111-8111-111111111111";
  const ad2 = "22222222-2222-4222-8222-222222222222";
  const ad3 = "33333333-3333-4333-8333-333333333333";
  const ad4 = "44444444-4444-4444-8444-444444444444";

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enforces auth, validation, pin/unpin lifecycle, 3-pin limit (409), 404, 410, and 503 migration fallback", async () => {
    let authedEmail: string | null = null;
    let pinResponse: { data: any; error: any } = {
      data: {
        success: true,
        pinned: true,
        changed: true,
        pinnedAt: "2026-12-28T12:05:00.000Z",
        pinnedCount: 1,
        maxPins: 3,
        pinnedAdIds: [ad1],
        pinCount: 7,
      },
      error: null,
    };

    const adminRpc = vi.fn(async (fn: string) => {
      if (fn === "pin_ad_bookmark_atomic") return pinResponse;
      return { data: null, error: null };
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => authedEmail),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: adminRpc, from: vi.fn() },
      supabaseReadOnly: { rpc: vi.fn(), from: vi.fn() },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));

    const { POST } = await import("@/app/api/bookmarks/pin/route");

    const req = (body: unknown) =>
      new NextRequest("http://localhost:3000/api/bookmarks/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // 1. Unauthenticated -> 401
    expect((await POST(req({ adId: ad1, action: "pin" }))).status).toBe(401);

    authedEmail = "viewer@example.com";

    // 2. Invalid UUID -> 400
    expect((await POST(req({ adId: "bad-id", action: "pin" }))).status).toBe(400);

    // 3. Pin succeeds -> 200
    const okRes = await POST(req({ adId: ad1, action: "pin" }));
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson).toMatchObject({
      success: true,
      adId: ad1,
      pinned: true,
      pinnedCount: 1,
      maxPins: 3,
      pinCount: 7,
    });
    expect(adminRpc).toHaveBeenCalledWith("pin_ad_bookmark_atomic", {
      p_user_email: "viewer@example.com",
      p_ad_id: ad1,
      p_action: "pin",
    });

    // 4. Limit reached -> 409 with pinnedAdIds so user can clear one
    pinResponse = {
      data: {
        success: false,
        code: "PIN_LIMIT_REACHED",
        pinnedCount: 3,
        maxPins: 3,
        pinnedAdIds: [ad3, ad2, ad1],
        error: "You can pin up to 3 bookmarks. Unpin or remove one of your pinned bookmarks to clear space.",
      },
      error: null,
    };
    const limitRes = await POST(req({ adId: ad4, action: "pin" }));
    expect(limitRes.status).toBe(409);
    const limitJson = await limitRes.json();
    expect(limitJson.code).toBe("PIN_LIMIT_REACHED");
    expect(limitJson.pinnedCount).toBe(3);
    expect(limitJson.pinnedAdIds).toEqual([ad3, ad2, ad1]);

    // 5. Not bookmarked -> 404
    pinResponse = {
      data: { success: false, code: "NOT_BOOKMARKED", error: "Bookmark this ad first." },
      error: null,
    };
    expect((await POST(req({ adId: ad4, action: "pin" }))).status).toBe(404);

    // 6. Expired -> 410
    pinResponse = {
      data: { success: false, code: "AD_EXPIRED", error: "No longer active." },
      error: null,
    };
    expect((await POST(req({ adId: ad4, action: "pin" }))).status).toBe(410);

    // 7. Missing RPC (migration not applied yet) -> 503
    pinResponse = {
      data: null,
      error: { code: "PGRST202", message: "Could not find the function pin_ad_bookmark_atomic" },
    };
    const migRes = await POST(req({ adId: ad1, action: "pin" }));
    expect(migRes.status).toBe(503);
    expect((await migRes.json()).code).toBe("MIGRATION_REQUIRED");
  });

  it("passes p_cursor_pinned_at across pinned -> unpinned page boundary and falls back cleanly on 4-arg RPC", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    let simulateLegacyFourArgOnly = false;

    const readRpc = vi.fn(async (fn: string, params: Record<string, any>) => {
      rpcCalls.push({ fn, params });
      if (fn === "get_user_bookmarks_page_atomic") {
        if (simulateLegacyFourArgOnly && "p_cursor_pinned_at" in params) {
          return {
            data: null,
            error: { code: "PGRST202", message: "Could not find the function" },
          };
        }
        if (!params.p_cursor_pinned_at) {
          return {
            data: [
              {
                ad_id: ad2,
                bookmarked_at: "2026-12-28T08:00:00.000Z",
                sort_ts: "2026-12-28T08:00:00.000Z",
                last_bookmark_message: null,
                last_bookmark_message_at: null,
                pinned_at: "2026-12-28T12:00:00.000Z",
              },
              {
                ad_id: ad1,
                bookmarked_at: "2026-12-28T09:00:00.000Z",
                sort_ts: "2026-12-28T09:00:00.000Z",
                last_bookmark_message: null,
                last_bookmark_message_at: null,
                pinned_at: null,
              },
            ],
            error: null,
          };
        }
        return {
          data: [
            {
              ad_id: ad1,
              bookmarked_at: "2026-12-28T09:00:00.000Z",
              sort_ts: "2026-12-28T09:00:00.000Z",
              last_bookmark_message: null,
              last_bookmark_message_at: null,
              pinned_at: null,
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const readFrom = vi.fn((table: string) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({ data: { id: null, mutuals: [] }, error: null })),
        then: (resolve: any) => {
          if (table === "addsactive") {
            return Promise.resolve({
              data: [ad1, ad2].map((id) => ({
                id,
                user_email: "adv@example.com",
                ad_content: `Ad ${id}`,
                impressions: 500,
                impression_count: 10,
                completed_at: null,
                is_paused: false,
                pin_count: 3,
              })),
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: null, error: null })), from: readFrom },
      supabaseReadOnly: { rpc: readRpc, from: readFrom },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        mget: vi.fn(async () => []),
        set: vi.fn(async () => "OK"),
        pipeline: vi.fn(() => ({
          smismember: vi.fn(),
          exec: vi.fn(async () => [[null, []]]),
        })),
      },
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({
      hydratePublisherProfiles: vi.fn(async () => {}),
      sanitizePublicFeedItems: vi.fn((items: any[]) => ({ items, profiles: {} })),
    }));
    vi.doMock("@/lib/feed/pollVoteCache", () => ({
      hydrateFeedPollAndStyleMetadata: vi.fn(async (_db: any, items: any[]) => items),
    }));
    vi.doMock("@/lib/targeting/tokensAndGeo", () => ({
      signAdImpressionToken: vi.fn(() => "tok"),
    }));

    const { getBookmarkedFeedForUser } = await import("@/lib/bookmarks/bookmarkService");

    // Page 1 with limit=1 -> returns pinned ad2 and nextCursor containing pinnedAt
    const page1 = await getBookmarkedFeedForUser("viewer@example.com", {
      limit: 1,
      markViewed: false,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.ads[0].id).toBe(ad2);
    expect(page1.ads[0].is_pinned).toBe(true);
    expect(page1.ads[0].pinned_at).toBe("2026-12-28T12:00:00.000Z");
    expect(page1.pinnedAdIds).toEqual([ad2]);
    expect(page1.pinnedCount).toBe(1);
    expect(page1.maxPins).toBe(3);

    // Page 2 decodes pinnedAt and passes it to get_user_bookmarks_page_atomic
    const page2 = await getBookmarkedFeedForUser("viewer@example.com", {
      limit: 1,
      cursor: page1.nextCursor,
      markViewed: false,
    });
    const lastCall = rpcCalls[rpcCalls.length - 1];
    expect(lastCall.params.p_cursor_pinned_at).toBe("2026-12-28T12:00:00.000Z");
    expect(lastCall.params.p_cursor_ad_id).toBe(ad2);
    expect(page2.ads[0].id).toBe(ad1);
    expect(page2.ads[0].is_pinned).toBe(false);

    // Legacy 4-arg fallback
    simulateLegacyFourArgOnly = true;
    const legacyPage = await getBookmarkedFeedForUser("viewer@example.com", {
      limit: 2,
      markViewed: false,
    });
    expect(legacyPage.ads.map((a) => a.id)).toEqual([ad2, ad1]);
  });

  it("preserves microsecond precision in pinned cursor and recovers older pinned bookmarks in fallback mode", async () => {
    const microPinTs = "2026-12-28T12:00:00.123456Z";
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    let forceFallback = false;

    const readRpc = vi.fn(async (fn: string, params: Record<string, any>) => {
      rpcCalls.push({ fn, params });
      if (fn === "get_user_bookmarks_page_atomic") {
        if (forceFallback) {
          return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
        }
        return {
          data: [
            {
              ad_id: ad2,
              bookmarked_at: "2026-12-28T08:00:00.000Z",
              sort_ts: "2026-12-28T08:00:00.654321Z",
              last_bookmark_message: null,
              last_bookmark_message_at: null,
              pinned_at: microPinTs,
            },
            {
              ad_id: ad1,
              bookmarked_at: "2026-12-28T09:00:00.000Z",
              sort_ts: "2026-12-28T09:00:00.000Z",
              last_bookmark_message: null,
              last_bookmark_message_at: null,
              pinned_at: null,
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const readFrom = vi.fn((table: string) => {
      let isPinnedQuery = false;
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        or: vi.fn(() => chain),
        lt: vi.fn(() => chain),
        not: vi.fn((col: string) => {
          if (col === "pinned_at") isPinnedQuery = true;
          return chain;
        }),
        order: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({ data: { id: null, mutuals: [] }, error: null })),
        then: (resolve: any) => {
          if (table === "ad_bookmarks") {
            if (isPinnedQuery) {
              // Older pinned ad4 outside the newest-first slice
              return Promise.resolve({
                data: [
                  {
                    ad_id: ad4,
                    created_at: "2026-12-01T01:00:00.000Z",
                    pinned_at: microPinTs,
                  },
                ],
                error: null,
              }).then(resolve);
            }
            return Promise.resolve({
              data: [
                { ad_id: ad3, created_at: "2026-12-28T11:00:00.000Z", pinned_at: null },
                { ad_id: ad2, created_at: "2026-12-28T10:00:00.000Z", pinned_at: null },
              ],
              error: null,
            }).then(resolve);
          }
          if (table === "addsactive") {
            return Promise.resolve({
              data: [ad1, ad2, ad3, ad4].map((id) => ({
                id,
                user_email: "adv@example.com",
                ad_content: `Ad ${id}`,
                impressions: 500,
                impression_count: 10,
                completed_at: null,
                is_paused: false,
                pin_count: 1,
              })),
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: null, error: null })), from: readFrom },
      supabaseReadOnly: { rpc: readRpc, from: readFrom },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        mget: vi.fn(async () => []),
        set: vi.fn(async () => "OK"),
        pipeline: vi.fn(() => ({
          smismember: vi.fn(),
          exec: vi.fn(async () => [[null, []]]),
        })),
      },
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({
      hydratePublisherProfiles: vi.fn(async () => {}),
      sanitizePublicFeedItems: vi.fn((items: any[]) => ({ items, profiles: {} })),
    }));
    vi.doMock("@/lib/feed/pollVoteCache", () => ({
      hydrateFeedPollAndStyleMetadata: vi.fn(async (_db: any, items: any[]) => items),
    }));
    vi.doMock("@/lib/targeting/tokensAndGeo", () => ({
      signAdImpressionToken: vi.fn(() => "tok"),
    }));

    const { getBookmarkedFeedForUser } = await import("@/lib/bookmarks/bookmarkService");

    // 1. Microsecond precision preserved end-to-end across cursor encode/decode
    const p1 = await getBookmarkedFeedForUser("viewer@example.com", {
      limit: 1,
      markViewed: false,
    });
    expect(p1.ads[0].pinned_at).toBe(microPinTs);

    await getBookmarkedFeedForUser("viewer@example.com", {
      limit: 1,
      cursor: p1.nextCursor,
      markViewed: false,
    });
    const lastCall = rpcCalls[rpcCalls.length - 1];
    expect(lastCall.params.p_cursor_pinned_at).toBe(microPinTs);

    // 2. Fallback path recovers older pinned ad4 ahead of newer unpinned ad3
    forceFallback = true;
    const fbPage = await getBookmarkedFeedForUser("viewer@example.com", {
      limit: 1,
      markViewed: false,
    });
    expect(fbPage.ads.map((a) => a.id)).toEqual([ad4]);
    expect(fbPage.ads[0].is_pinned).toBe(true);
    expect(fbPage.hasMore).toBe(true);
  });

  it("deduplicates concurrent toggleAdBookmarkPinShared calls per adId", async () => {
    let resolveFetch!: (val: any) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const { toggleAdBookmarkPinShared } = await import("@/lib/hooks/useBookmarks");
      const p1 = toggleAdBookmarkPinShared(ad1, "toggle");
      const p2 = toggleAdBookmarkPinShared(ad1, "toggle");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const res2 = await p2;
      expect(res2.success).toBe(false);
      expect(res2.code).toBe("IN_FLIGHT");
      resolveFetch({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          pinned: true,
          changed: true,
          pinnedAt: "2026-12-28T12:00:00.000Z",
          pinnedCount: 1,
          maxPins: 3,
        }),
      });
      const res1 = await p1;
      expect(res1.success).toBe(true);
      expect(res1.pinned).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Advertiser & Admin pin visibility + SQL/Edge parity", () => {
  it("tracks pinCount in admin market metrics, campaign reports, archival records, and insights rollups", () => {
    const fin = computeAdFinancials({
      id: "11111111-1111-4111-8111-111111111111",
      bookmark_count: 12,
      pin_count: 5,
      impressions: 100,
      impression_count: 80,
      cost_per_impression: 25,
    });
    expect(fin.bookmarkCount).toBe(12);
    expect(fin.pinCount).toBe(5);

    const zeroReport = buildCampaignPerformanceReport({
      impressions: 100,
      impression_count: 100,
      bookmark_count: 4,
      pin_count: 0,
    });
    expect(zeroReport.pinCount).toBe(0);
    expect(zeroReport.summaryText).not.toContain("pinned");

    const reportWithPins = buildCampaignPerformanceReport({
      impressions: 100,
      impression_count: 100,
      bookmark_count: 10,
      pin_count: 3,
    });
    expect(reportWithPins.pinCount).toBe(3);
    expect(reportWithPins.summaryText).toContain("3 pinned");

    const archived = buildInsightArchivalRecord({
      id: "11111111-1111-4111-8111-111111111111",
      impressions: 100,
      impression_count: 90,
      bookmark_count: 10,
      pin_count: 3,
    });
    expect(archived.pin_count).toBe(3);

    const rollup = buildCampaignInsightsRollup([
      { ad_type: "business", country: "Nigeria", impressions: 100, impression_count: 100, bookmark_count: 10, pin_count: 4 },
      { ad_type: "business", country: "Ghana", impressions: 100, impression_count: 80, bookmark_count: 5, pin_count: 2 },
    ]);
    expect(rollup.totals.totalBookmarks).toBe(15);
    expect(rollup.totals.totalPins).toBe(6);
    expect(rollup.byCategory[0].pins).toBe(6);
  });

  it("preserves pin_count identically in Web & Edge buildCompletedAdSnapshot only when present on row", async () => {
    const { buildCompletedAdSnapshot: webSnapFn } = await import("@/lib/ads/completedAdSnapshot");
    const edgeSrc = readRepo("supabase/functions/_shared/completedAdSnapshot.ts");
    expect(edgeSrc).toContain('...("pin_count" in row ? { pin_count: Math.max(0, Number(row.pin_count ?? 0)) } : {})');

    const preMig = webSnapFn({ id: "ad-pre", bookmark_count: 5 });
    expect("pin_count" in preMig).toBe(false);

    const postMig = webSnapFn({ id: "ad-post", bookmark_count: 5, pin_count: 3 });
    expect(postMig.pin_count).toBe(3);

    const negativePin = webSnapFn({ id: "ad-neg", bookmark_count: 5, pin_count: -2 });
    expect(negativePin.pin_count).toBe(0);
  });

  it("wires advertiser, admin, Edge, and forward SQL migrations cleanly", () => {
    const migSchema = readRepo("supabase/migrations/20261228150000_bookmark_pin_top_three.sql");
    const migIdx = readRepo("supabase/migrations/20261228150100_bookmark_pin_concurrent_indexes.sql");

    expect(migSchema).toContain("ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ");
    expect(migSchema).toContain("ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0");
    expect(migSchema).toContain("pg_advisory_xact_lock");
    expect(migSchema).toContain("PIN_LIMIT_REACHED");
    expect(migSchema).toContain("BOOKMARK_RESTRICTED");
    expect(migSchema).toContain("bookmark_perm_banned");
    expect(migSchema).toContain("FOR NO KEY UPDATE OF a");
    expect(migSchema).toContain("CROSS JOIN LATERAL");
    expect(migSchema).toContain("SET search_path = public, pg_temp");
    expect(migSchema).toContain("REVOKE ALL ON FUNCTION public.pin_ad_bookmark_atomic");
    expect(migSchema).toContain("GRANT EXECUTE ON FUNCTION public.pin_ad_bookmark_atomic");
    expect(migSchema).toContain("RETURNING pinned_at INTO v_deleted_pinned_at");
    expect(migSchema).toContain("pin_count = 0");
    expect(migSchema).not.toMatch(/\bILIKE\b/i);

    const strippedIdx = migIdx.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(strippedIdx).not.toMatch(/\bBEGIN\b/i);
    expect(strippedIdx).not.toMatch(/\bCOMMIT\b/i);
    expect(migIdx).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_pinned");
    expect(migIdx).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_id_pinned");

    expect(readRepo("components/MyAds/MyAdCard.tsx")).toContain("ad-pin-count");
    expect(readRepo("components/MyAds/BookmarkReminderModal.tsx")).toContain("pinned");
    expect(readRepo("components/MyAds/adUtils.ts")).toContain('"Pinned Bookmarks"');
    expect(readRepo("components/AdminDashboardClient/AdminCampaignCards.tsx")).toContain("Pinned Bookmarks:");
    expect(readRepo("components/AdminDashboardClient/modals/AdIntelligenceDetailsTab.tsx")).toContain("Pinned Bookmarks");
    expect(readRepo("components/AdminDashboardClient/AdminCampaignInsightsRollup.tsx")).toContain("totals.totalPins");
    expect(readRepo("components/AdminDashboardClient/AdminCampaignInsightsRollup.tsx")).toContain("item.pins");
    expect(readRepo("components/AdminDashboardClient/AdminCampaignInsightsTab.tsx")).toContain("report.pinCount");
    expect(readRepo("components/Feed/BookmarksFeed.tsx")).toContain("unresolvedPinnedIds");
    expect(readRepo("components/Feed/BookmarksFeed.tsx")).toContain('handleTogglePin(pId, "unpin")');

    expect(readRepo("app/api/admin/campaigns/route.ts")).toContain("bookmark_count, pin_count");
    expect(readRepo("app/api/admin/ad-details/route.ts")).toContain("bookmark_count, pin_count");
    expect(readRepo("app/api/admin/campaign-insights/route.ts")).toContain("pin_count");

    expect(readRepo("supabase/functions/campaigns-action/index.ts")).toContain('"pin_bookmark"');
    const edgeBookmarks = readRepo("supabase/functions/campaigns-action/bookmarks.ts");
    expect(edgeBookmarks).toContain("handlePinBookmark");
    expect(edgeBookmarks).toContain("p_cursor_pinned_at");
    expect(edgeBookmarks).toContain("normalizeIsoPreservingMicrosEdge");
    expect(edgeBookmarks).toContain("fetchFbPinnedRows");
    expect(edgeBookmarks).toContain("wasPinned");
    expect(edgeBookmarks).toContain("pinCount");
    expect(readRepo("supabase/functions/campaigns-action/feedProfiles.ts")).toContain('"pin_count"');
    expect(readRepo("supabase/functions/campaigns-action/manageBoostAndList.ts")).toContain("pin_count");
  });

  it("uses 16-shard lock-free pin counters, two-branch pagination, concurrent indexes, and zero inline CSS", async () => {
    const shardedSql = readRepo("supabase/migrations/20261228150200_sharded_async_pin_counters.sql");
    const scaleIdxSql = readRepo("supabase/migrations/20261228150300_bookmark_pin_scale_indexes.sql");

    expect(shardedSql).toContain("CREATE TABLE IF NOT EXISTS public.ad_pin_shards");
    expect(shardedSql).toContain("idx_ad_pin_shards_nonzero -- ci:allow-blocking-index");
    expect(shardedSql).toContain("ALTER TABLE public.ad_pin_shards ENABLE ROW LEVEL SECURITY;");
    expect(shardedSql).toContain("REVOKE ALL ON TABLE public.ad_pin_shards FROM PUBLIC, anon, authenticated;");
    expect(shardedSql).toContain("GRANT ALL ON TABLE public.ad_pin_shards TO service_role;");
    expect(shardedSql).toContain("public.get_ad_pin_shard_deltas(");
    expect(shardedSql).toContain("public.flush_ad_pin_shards_batch(");
    expect(shardedSql).toContain("public.archive_completed_ad(");
    expect(shardedSql).toContain("DELETE FROM public.ad_pitch_shards");
    expect(shardedSql).toContain("DELETE FROM public.ad_pin_shards");
    expect(shardedSql).toContain("BOOKMARK_RESTRICTED");
    expect(shardedSql).toContain("SET search_path = public, pg_temp");
    expect(shardedSql).not.toMatch(/\bILIKE\b/i);

    const pinFnStart = shardedSql.indexOf("CREATE OR REPLACE FUNCTION public.pin_ad_bookmark_atomic");
    const toggleFnStart = shardedSql.indexOf("CREATE OR REPLACE FUNCTION public.toggle_ad_bookmark_atomic");
    const pageFnStart = shardedSql.indexOf("CREATE OR REPLACE FUNCTION public.get_user_bookmarks_page_atomic");
    const pinFnBody = shardedSql.slice(pinFnStart, toggleFnStart);
    const toggleFnBody = shardedSql.slice(toggleFnStart, pageFnStart);

    // Zero hot-row locks / synchronous pin_count UPDATEs on viral ads
    expect(pinFnBody).not.toContain("FOR NO KEY UPDATE OF a");
    expect(pinFnBody).not.toContain("UPDATE public.addsactive");
    expect(pinFnBody).toContain("INSERT INTO public.ad_pin_shards");
    expect(pinFnBody).toContain("array_remove(v_pinned_ad_ids, p_ad_id)");
    expect(toggleFnBody).toContain("INSERT INTO public.ad_pin_shards");
    expect(toggleFnBody).not.toContain("SET pin_count = GREATEST");

    const strippedScaleIdx = scaleIdxSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(strippedScaleIdx).not.toMatch(/\bBEGIN\b/i);
    expect(strippedScaleIdx).not.toMatch(/\bCOMMIT\b/i);
    expect(scaleIdxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_unpinned_created");
    expect(scaleIdxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_id_unpinned_created");

    expect(readRepo("components/Feed/BookmarksFeedStates.tsx")).not.toContain("style=");
    expect(readRepo("components/Feed/BookmarkFeedItem.tsx")).not.toContain("style=");
    expect(readRepo("components/Feed/BookmarksFeed.tsx")).not.toContain("style=");
    expect(readRepo("components/Feed/BookmarksFeed.module.css")).toContain(".loadMoreFooter");
    expect(readRepo("lib/bookmarks/pinShardDeltas.ts")).toContain("flush_ad_pin_shards_batch");
    expect(readRepo("lib/bookmarks/pinShardDeltas.ts")).toContain("PIN_SHARDS_FLUSH_LOCK_KEY");
    expect(readRepo("app/api/cron/flush-impressions/route.ts")).toContain("drainAdPinShardsBatches");
    expect(readRepo("app/api/cron/flush-impressions/route.ts")).toContain("PIN_SHARDS_FLUSH_LOCK_KEY");
    expect(readRepo("lib/services/cronOrchestrator.ts")).toContain("flushAdPinShardsWithLock");
    expect(readRepo("lib/cron/databaseCleanupTasks.ts")).toContain("flushAdPinShardsWithLock");
    expect(readRepo("app/api/campaigns/route.ts")).toContain("getPendingPinShardDeltas");
    expect(readRepo("app/api/admin/campaigns/route.ts")).toContain("getPendingPinShardDeltas");
    expect(readRepo("app/api/admin/ad-details/route.ts")).toContain("getPendingPinShardDeltas");
    expect(readRepo("supabase/functions/campaigns-action/manageBoostAndList.ts")).toContain("get_ad_pin_shard_deltas");

    const { applyPinShardDeltasToRows } = await import("@/lib/bookmarks/pinShardDeltas");
    const overlaid = applyPinShardDeltasToRows(
      [
        { id: "a", pin_count: 2 },
        { id: "b", pin_count: 1 },
      ],
      { a: 3, b: -5 }
    );
    expect(overlaid).toEqual([
      { id: "a", pin_count: 5 },
      { id: "b", pin_count: 0 },
    ]);
  });

  it("enforces all pin-bookmark audit fixes across SQL, payments, flushes, Web/Edge, and UI", async () => {
    const auditSql = readRepo("supabase/migrations/20261229030000_bookmark_pin_audit_fixes.sql");
    const idxCleanupSql = readRepo("supabase/migrations/20261229030100_bookmark_pin_audit_index_cleanup.sql");

    // 1. Forward SQL fixes
    expect(auditSql).toContain("CREATE OR REPLACE FUNCTION public.drain_ad_pin_shards_for_ad(");
    expect(auditSql).toContain("FOR UPDATE OF a SKIP LOCKED");
    expect(auditSql).toContain("FOR UPDATE OF s SKIP LOCKED");
    expect(auditSql).toContain("ORDER BY s.updated_at ASC, s.ad_id ASC");
    expect(auditSql).toContain("LIMIT (v_limit * 16)");
    expect(auditSql).toContain("'has_more', v_has_more");
    expect(auditSql).toContain("'skipped_ads', COALESCE(v_skipped_ads, 0)");
    expect(auditSql).toContain("WHEN lock_not_available OR deadlock_detected THEN");
    expect(auditSql).not.toMatch(/\bILIKE\b/i);

    const pinStart = auditSql.indexOf("CREATE OR REPLACE FUNCTION public.pin_ad_bookmark_atomic");
    const toggleStart = auditSql.indexOf("CREATE OR REPLACE FUNCTION public.toggle_ad_bookmark_atomic");
    const clearStart = auditSql.indexOf("CREATE OR REPLACE FUNCTION public.clear_ad_bookmarks_atomic");
    const archiveStart = auditSql.indexOf("CREATE OR REPLACE FUNCTION public.archive_completed_ad");

    const pinBody = auditSql.slice(pinStart, toggleStart);
    const toggleBody = auditSql.slice(toggleStart, clearStart);
    const clearBody = auditSql.slice(clearStart, archiveStart);
    const archiveBody = auditSql.slice(archiveStart);

    // Pause -> pin -> unpause cap bypass closed: cap snapshot does NOT exclude is_paused
    const capSnapshotEnd = pinBody.indexOf("v_shard_id :=");
    const capSnapshotSql = pinBody.slice(0, capSnapshotEnd).replace(/--.*$/gm, "");
    expect(capSnapshotSql).not.toContain("is_paused");
    // New-pin validation still blocks paused ads
    expect(pinBody.slice(capSnapshotEnd)).toContain("COALESCE(a.is_paused, FALSE) = FALSE");
    // Unnecessary synchronous 16-shard SUM reads removed
    expect(pinBody).not.toContain("SUM(pin_delta)");
    expect(toggleBody).not.toContain("SUM(pin_delta)");

    // Canonical lock order in toggle & clear: ad tables BEFORE ad_pin_shards
    const toggleRemoveEnd = toggleBody.indexOf("-- Block adding a bookmark");
    const toggleRemoveSql = toggleBody.slice(0, toggleRemoveEnd);
    expect(toggleRemoveSql.indexOf("UPDATE public.addsactive")).toBeGreaterThan(-1);
    expect(toggleRemoveSql.indexOf("UPDATE public.addsactive")).toBeLessThan(
      toggleRemoveSql.indexOf("INSERT INTO public.ad_pin_shards")
    );
    expect(toggleBody).toContain("is_admin_post");
    expect(toggleBody).toContain("scheduled_end_at");

    expect(clearBody.indexOf("UPDATE public.addsactive")).toBeGreaterThan(-1);
    expect(clearBody.indexOf("UPDATE public.addsactive")).toBeLessThan(
      clearBody.indexOf("DELETE FROM public.ad_pin_shards")
    );
    expect(clearBody).toContain("'hasMore', true");

    // Archive removes GREATEST ratchet on pin_count
    expect(archiveBody).toContain("'pending_pitch_count', 'pin_count'");

    // Concurrent index cleanup outside BEGIN/COMMIT
    const strippedCleanup = idxCleanupSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(strippedCleanup).not.toMatch(/\bBEGIN\b/i);
    expect(strippedCleanup).not.toMatch(/\bCOMMIT\b/i);
    expect(idxCleanupSql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_pin_shards_nonzero");
    expect(idxCleanupSql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_bookmarks_user_id_pinned");
    expect(idxCleanupSql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_bookmarks_user_id_unpinned_created");
    expect(idxCleanupSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_pin_shards_updated_ad");

    // 2. Payment continue paths use drain_ad_pin_shards_for_ad instead of un-indexed COUNT(*)
    for (const rel of [
      "lib/payment/processPayment.ts",
      "lib/payment/walletPayActivations.ts",
      "supabase/functions/_shared/paymentResourceActivator.ts",
    ]) {
      const src = readRepo(rel);
      expect(src, rel).toContain("drain_ad_pin_shards_for_ad");
      expect(src, rel).not.toContain('.not("pinned_at", "is", null)');
    }

    // 3. drainAdPinShardsBatches loops on has_more, stops on BUSY/lock loss/no progress
    const { drainAdPinShardsBatches } = await import("@/lib/bookmarks/pinShardDeltas");
    let callNum = 0;
    const drainRes = await drainAdPinShardsBatches(
      {
        rpc: vi.fn(async () => {
          callNum += 1;
          if (callNum === 1) {
            return {
              data: { success: true, flushed_ads: 500, skipped_ads: 1, drained_rows: 800, dropped_orphans: 0, has_more: true },
              error: null,
            };
          }
          return {
            data: { success: true, flushed_ads: 120, skipped_ads: 0, drained_rows: 150, dropped_orphans: 2, has_more: false },
            error: null,
          };
        }),
      },
      { maxAds: 500, maxBatches: 5 }
    );
    expect(callNum).toBe(2);
    expect(drainRes).toMatchObject({
      error: null,
      batches: 2,
      flushedAds: 620,
      skippedAds: 1,
      drainedRows: 950,
      droppedOrphans: 2,
      busy: false,
      hasMore: false,
      aborted: false,
    });

    const busyRes = await drainAdPinShardsBatches(
      {
        rpc: vi.fn(async () => ({
          data: { success: false, code: "BUSY", has_more: true, error: "busy" },
          error: null,
        })),
      },
      { maxBatches: 3 }
    );
    expect(busyRes.busy).toBe(true);
    expect(busyRes.error).toBeNull();
    expect(busyRes.hasMore).toBe(true);

    let lostChecks = 0;
    const abortedRes = await drainAdPinShardsBatches(
      { rpc: vi.fn(async () => ({ data: { success: true, flushed_ads: 1, has_more: true }, error: null })) },
      { maxBatches: 3, isLockLost: () => ++lostChecks > 1 }
    );
    expect(abortedRes.aborted).toBe(true);
    expect(abortedRes.batches).toBe(1);

    // 4. Web & Edge parity checks
    expect(readRepo("lib/bookmarks/bookmarkSummaryAndToggle.ts")).toContain('code === "BUSY"');
    expect(readRepo("lib/bookmarks/bookmarkSummaryAndToggle.ts")).toContain('lookupExisting("id, pinned_at")');
    expect(readRepo("lib/bookmarks/bookmarkService.ts")).toContain("parsed.adId.trim().toLowerCase()");
    expect(readRepo("lib/bookmarks/bookmarkService.ts")).toContain('.is("pinned_at", null)');
    expect(readRepo("supabase/functions/campaigns-action/bookmarks.ts")).toContain('errCode === "BUSY"');
    expect(readRepo("supabase/functions/campaigns-action/bookmarks.ts")).toContain('lookupExisting("id, pinned_at")');
    expect(readRepo("supabase/functions/campaigns-action/bookmarks.ts")).toContain("parsed.adId.trim().toLowerCase()");
    expect(readRepo("supabase/functions/campaigns-action/bookmarks.ts")).toContain('.is("pinned_at", null)');
    expect(readRepo("app/api/campaigns/route.ts")).toContain("activePinCandidateIds");
    expect(readRepo("supabase/functions/campaigns-action/manageBoostAndList.ts")).toContain("fetchEdgePinShardDeltas(supabase, activeAdIds)");

    // 5. UI consistency & toast dedup
    const { isBookmarkEffectivelyPinned } = await import("@/components/Feed/BookmarkFeedItem");
    expect(isBookmarkEffectivelyPinned(makeAd("11111111-1111-4111-8111-111111111111", { is_pinned: true, pinned_at: null }))).toBe(false);
    expect(isBookmarkEffectivelyPinned(makeAd("11111111-1111-4111-8111-111111111111", { is_pinned: true, pinned_at: "bad-ts" }))).toBe(false);
    expect(isBookmarkEffectivelyPinned(makeAd("11111111-1111-4111-8111-111111111111", { is_pinned: true, pinned_at: "2026-12-28T12:00:00Z" }))).toBe(true);

    const feedSrc = readRepo("components/Feed/BookmarksFeed.tsx");
    expect(feedSrc).toContain("isBookmarkEffectivelyPinned(ad) && (");
    expect(feedSrc).toContain("suppressToast: desiredAction === \"unpin\"");
    expect(feedSrc).toContain('result.code === "NOT_BOOKMARKED" || result.code === "AD_EXPIRED"');
    expect(feedSrc).not.toContain('result.pinnedAt || new Date().toISOString()');
    expect(feedSrc).not.toContain("style=");
    expect(readRepo("components/Feed/BookmarkFeedItem.tsx")).not.toContain("style=");
  });

  it("handles BUSY -> 503, omits fabricated pinCount: 0, and decrements pin_count on fallback delete", async () => {
    vi.resetModules();
    let rpcResult: any = { data: { success: false, code: "BUSY", error: "busy" }, error: null };
    let updatedPayload: any = null;

    const adminFrom = vi.fn((table: string) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        delete: vi.fn(() => chain),
        update: vi.fn((payload: any) => {
          updatedPayload = payload;
          return chain;
        }),
        maybeSingle: vi.fn(async () => {
          if (table === "ad_bookmarks") {
            return { data: { id: "row-1", pinned_at: "2026-12-28T12:00:00.000Z" }, error: null };
          }
          if (table === "addsactive") {
            return { data: { pin_count: 3 }, error: null };
          }
          return { data: null, error: null };
        }),
        then: (resolve: any) => {
          if (table === "ad_bookmarks") {
            return Promise.resolve({ count: 4, error: null }).then(resolve);
          }
          return Promise.resolve({ data: null, error: null }).then(resolve);
        },
      };
      return chain;
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => rpcResult),
        from: adminFrom,
      },
      supabaseReadOnly: { rpc: vi.fn(), from: adminFrom },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: vi.fn(() => false),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn(async () => null),
    }));

    const { pinBookmarkForUser, toggleBookmarkForUser } = await import(
      "@/lib/bookmarks/bookmarkSummaryAndToggle"
    );
    const adId = "11111111-1111-4111-8111-111111111111";

    // BUSY -> 503 on toggle
    const busyToggle = await toggleBookmarkForUser("viewer@example.com", adId, "remove");
    expect(busyToggle.success).toBe(false);
    expect(busyToggle.code).toBe("BUSY");
    expect(busyToggle.status).toBe(503);

    // pinBookmarkForUser omits pinCount when new RPC does not compute it
    rpcResult = {
      data: {
        success: true,
        pinned: true,
        changed: true,
        pinnedAt: "2026-12-28T12:05:00.000Z",
        pinnedCount: 1,
        maxPins: 3,
        pinnedAdIds: [adId],
      },
      error: null,
    };
    const pinOk = await pinBookmarkForUser("viewer@example.com", adId, "pin");
    expect(pinOk.success).toBe(true);
    expect("pinCount" in pinOk).toBe(false);

    // Fallback delete of a pinned bookmark decrements pin_count and reports wasPinned=true
    rpcResult = { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
    const fbToggle = await toggleBookmarkForUser("viewer@example.com", adId, "remove");
    expect(fbToggle.success).toBe(true);
    expect(fbToggle.wasPinned).toBe(true);
    expect(fbToggle.pinCount).toBe(2);
    expect(updatedPayload).toEqual({ bookmark_count: 4, pin_count: 2 });
  });
});
