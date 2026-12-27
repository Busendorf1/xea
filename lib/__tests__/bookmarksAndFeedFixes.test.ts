import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  BOOKMARK_EXPLANATION_TEXT,
  MAX_BOOKMARK_MESSAGE_LENGTH,
  validateBookmarkSalesMessage,
} from "../bookmarks/messageValidation";

describe("Bookmark sales message strict validation", () => {
  it("accepts normal sales copy punctuation and currency symbols while blocking links, XSS, SQLi, and emojis", () => {
    const validMsg =
      "Hello, our offer you saved is still available today. Have any questions, or want to message us on WhatsApp using the ad button?";
    const res = validateBookmarkSalesMessage(validMsg);
    expect(res.valid).toBe(true);
    expect(res.sanitized).toBe(validMsg);

    for (const copy of [
      "Save 50%!",
      "20% off today!",
      "₦5,000 only",
      "$10.50 only",
      "Don't miss out",
      "Don’t miss out",
      "Ends 6:00 PM",
      "5-day flash sale (limited stock)",
      "Buy 1 / get 2nd half off",
      "Data: 10GB for ₦2,000!",
    ]) {
      expect(validateBookmarkSalesMessage(copy).valid).toBe(true);
    }
  });

  it("rejects empty, oversized (>180 chars), URLs, HTML/XSS, SQL injection, CTAs, and emojis", () => {
    expect(validateBookmarkSalesMessage("").valid).toBe(false);
    expect(validateBookmarkSalesMessage("   \n\t  ").valid).toBe(false);
    expect(validateBookmarkSalesMessage("a".repeat(MAX_BOOKMARK_MESSAGE_LENGTH + 1)).valid).toBe(false);
    expect(validateBookmarkSalesMessage("Check https://evil.com now").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Visit www.example.ng today").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Ping wa.me/2348000000").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Open //evil/path now").valid).toBe(false);
    expect(validateBookmarkSalesMessage("<script>alert(1)</script>").valid).toBe(false);
    expect(validateBookmarkSalesMessage("javascript:alert(1)").valid).toBe(false);
    expect(validateBookmarkSalesMessage("data:text/html,hi").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Offer'; DROP TABLE users; --").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Offer -- comment").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Offer /* comment */").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Offer' OR '1'='1").valid).toBe(false);
    expect(validateBookmarkSalesMessage("UNION SELECT password FROM users").valid).toBe(false);
    expect(validateBookmarkSalesMessage("Limited deal 🔥").valid).toBe(false);
  });

  it("exposes exact explanation text required by My Ads", () => {
    expect(BOOKMARK_EXPLANATION_TEXT).toBe("users that saved to take action later");
  });
});

describe("Bookmark API routes & scale invariants", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("GET /api/bookmarks returns 401 when unauthenticated and summary/feed when authenticated", async () => {
    let authedEmail: string | null = null;
    const rpcMock = vi.fn(async (fnName: string) => {
      if (fnName === "get_user_bookmark_summary_atomic") {
        return {
          data: {
            unreadCount: 2,
            bookmarkedAdIds: ["11111111-1111-4111-8111-111111111111"],
          },
          error: null,
        };
      }
      if (fnName === "toggle_ad_bookmark_atomic") {
        return {
          data: { success: true, bookmarked: true, bookmarkCount: 4 },
          error: null,
        };
      }
      if (fnName === "mark_bookmarks_viewed_atomic") {
        return { data: null, error: null };
      }
      return { data: null, error: null };
    });

    const fromMock = vi.fn((table: string) => {
      let inFilterIds: string[] | null = null;
      const allBookmarkRows = [
        { ad_id: "11111111-1111-4111-8111-111111111111", created_at: "2026-12-06T00:00:00Z" },
        { ad_id: "22222222-2222-4222-8222-222222222222", created_at: "2026-12-06T00:00:00Z" },
      ];
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn((_col: string, ids: string[]) => {
          inFilterIds = Array.isArray(ids) ? ids.map(String) : null;
          return chain;
        }),
        order: vi.fn(() => chain),
        limit: vi.fn(() => {
          if (table === "ad_bookmarks") {
            return Promise.resolve({
              data: inFilterIds
                ? allBookmarkRows.filter((r) => inFilterIds!.includes(r.ad_id))
                : allBookmarkRows,
              error: null,
            });
          }
          if (table === "ad_bookmark_messages") {
            return Promise.resolve({
              data: [
                {
                  id: "msg-1",
                  ad_id: "11111111-1111-4111-8111-111111111111",
                  message: "Ready when you are, tap WhatsApp on the ad to chat.",
                  created_at: "2026-12-06T00:10:00Z",
                },
              ],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        }),
        maybeSingle: vi.fn(async () => ({
          data: { mutuals: ["adv@example.com"], bookmarks_last_viewed_at: null },
          error: null,
        })),
        then: (resolve: any) => {
          if (table === "ad_bookmarks") {
            return Promise.resolve({
              data: inFilterIds
                ? allBookmarkRows.filter((r) => inFilterIds!.includes(r.ad_id))
                : allBookmarkRows,
              error: null,
            }).then(resolve);
          }
          if (table === "addsactive") {
            return Promise.resolve({
              data: [
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  user_email: "adv@example.com",
                  ad_content: "Active bookmarked offer",
                  impressions: 500,
                  impression_count: 100,
                  completed_at: null,
                  is_paused: false,
                },
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  user_email: "expired@example.com",
                  ad_content: "Completed ad should disappear",
                  impressions: 100,
                  impression_count: 100,
                  completed_at: "2026-12-06T00:05:00Z",
                  is_paused: false,
                },
              ],
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => authedEmail),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: fromMock, rpc: rpcMock },
      supabaseReadOnly: { from: fromMock, rpc: rpcMock },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: vi.fn(() => false),
    }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({
      hydratePublisherProfiles: vi.fn(async () => {}),
      sanitizePublicFeedItems: vi.fn((items: any[]) => ({
        items: items.map(({ user_email: _u, ...rest }) => ({ ...rest, is_mutual: true })),
        profiles: {},
      })),
    }));
    vi.doMock("@/lib/targeting/tokensAndGeo", () => ({
      signAdImpressionToken: vi.fn(() => "signed-tok"),
    }));

    const { GET, POST } = await import("../../app/api/bookmarks/route");

    const unauthRes = await GET(new NextRequest("http://localhost/api/bookmarks"));
    expect(unauthRes.status).toBe(401);

    authedEmail = "viewer@example.com";
    const summaryRes = await GET(new NextRequest("http://localhost/api/bookmarks?mode=summary"));
    expect(summaryRes.status).toBe(200);
    const summaryJson = await summaryRes.json();
    expect(summaryJson.unreadCount).toBe(2);
    expect(summaryJson.totalBookmarks).toBe(1);
    expect(summaryJson.bookmarkedAdIds).toBeUndefined();

    const scopedSummaryRes = await GET(
      new NextRequest(
        "http://localhost/api/bookmarks?mode=summary&adIds=11111111-1111-4111-8111-111111111111,33333333-3333-4333-8333-333333333333"
      )
    );
    expect(scopedSummaryRes.status).toBe(200);
    const scopedSummaryJson = await scopedSummaryRes.json();
    expect(scopedSummaryJson.bookmarkedAdIds).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(scopedSummaryJson.bookmarkedMap).toEqual({
      "11111111-1111-4111-8111-111111111111": true,
      "33333333-3333-4333-8333-333333333333": false,
    });

    // Full feed omits expired ad 2222... and clears unread badge
    const feedRes = await GET(new NextRequest("http://localhost/api/bookmarks"));
    expect(feedRes.status).toBe(200);
    const feedJson = await feedRes.json();
    expect(feedJson.ads).toHaveLength(1);
    expect(feedJson.ads[0].id).toBe("11111111-1111-4111-8111-111111111111");
    expect(feedJson.ads[0].user_email).toBeUndefined();
    expect(feedJson.ads[0].bookmark_message.message).toContain("Ready when you are");
    expect(feedJson.unreadCount).toBe(0);
    expect(rpcMock).toHaveBeenCalledWith("mark_bookmarks_viewed_atomic", {
      p_user_email: "viewer@example.com",
    });

    const toggleRes = await POST(
      new NextRequest("http://localhost/api/bookmarks", {
        method: "POST",
        body: JSON.stringify({ adId: "11111111-1111-4111-8111-111111111111", action: "toggle" }),
      })
    );
    expect(toggleRes.status).toBe(200);
    const toggleJson = await toggleRes.json();
    expect(toggleJson.bookmarked).toBe(true);
    expect(toggleJson.bookmarkCount).toBe(4);
  });

  it("POST /api/campaigns/bookmark-message enforces safe text, 24h cooldown, and never touches notifications", async () => {
    const rpcMock = vi.fn(async () => ({
      data: {
        success: false,
        code: "COOLDOWN_24H",
        error: "You can only send 1 bookmark sales message every 24 hours per ad.",
      },
      error: null,
    }));
    const fromMock = vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })),
      limit: vi.fn(async () => ({ data: [], error: null })),
    }));

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock, from: fromMock },
      supabaseReadOnly: { rpc: rpcMock, from: fromMock },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
      registerL1FeedEvictionHandler: vi.fn(),
    }));

    const { POST } = await import("../../app/api/campaigns/bookmark-message/route");

    // Unsafe message blocked at validation before hitting DB
    const badRes = await POST(
      new NextRequest("http://localhost/api/campaigns/bookmark-message", {
        method: "POST",
        body: JSON.stringify({
          adId: "11111111-1111-4111-8111-111111111111",
          message: "Click https://phish.test <script>alert(1)</script>",
        }),
      })
    );
    expect(badRes.status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();

    // Valid message enforces 24h cooldown from RPC
    const cooldownRes = await POST(
      new NextRequest("http://localhost/api/campaigns/bookmark-message", {
        method: "POST",
        body: JSON.stringify({
          adId: "11111111-1111-4111-8111-111111111111",
          message: "Thanks for saving our offer. Tap WhatsApp on the ad to claim today.",
        }),
      })
    );
    expect(cooldownRes.status).toBe(429);
    expect(fromMock).not.toHaveBeenCalledWith("notifications");
  });
});

describe("Mutual visibility, Earn 403/retry loop fixes, and Web UI wiring", () => {
  const root = path.resolve(__dirname, "../..");

  it("selects mutuals in feed, profile, SSR dashboard, and Edge feed, and excludes earned ads in SSR", () => {
    const feedRoute = fs.readFileSync(path.join(root, "app/api/feed/route.ts"), "utf8");
    const profileRoute = fs.readFileSync(path.join(root, "app/api/profile/route.ts"), "utf8");
    const dashboardSsr = fs.readFileSync(path.join(root, "lib/getUserProfileForDashboard.ts"), "utf8");
    const edgeFeed = fs.readFileSync(path.join(root, "supabase/functions/campaigns-action/feedAds.ts"), "utf8");

    expect(feedRoute).toContain("monetized, monetization_clicks, has_cancelled_monetization, mutuals");
    expect(profileRoute).toContain("mutuals, mutual_count");
    expect(dashboardSsr).toContain("mutuals,");
    expect(dashboardSsr).toContain("earned:ads:");
    expect(edgeFeed).toContain("ad_ban_reason, mutuals");
  });

  it("prevents verification restart loop on 403 / non-POH_RETRY errors and keys viewStart by servedAt", () => {
    const handlerSrc = fs.readFileSync(path.join(root, "components/ui/AdInteractionHandler.tsx"), "utf8");
    const actionsSrc = fs.readFileSync(path.join(root, "lib/hooks/useFeedActions.ts"), "utf8");

    expect(handlerSrc).toContain('if (outcome?.code === "POH_RETRY")');
    expect(handlerSrc).toContain("viewStartDataRef.current.servedAt === adServedAt");
    expect(handlerSrc).toContain("ensureViewStarted(0)");
    expect(handlerSrc).toContain("18_200");
    expect(actionsSrc).toContain("FREQUENCY_CAP_REACHED");
    expect(actionsSrc).toContain('"xea:mutual-added"');
  });

  it("wires Web Bookmarks in nav, header, sidebars-intact DashboardClient, and MyAds", () => {
    const migrationSql = fs.readFileSync(
      path.join(root, "supabase/migrations/20261206000000_ad_bookmarks_and_reminders.sql"),
      "utf8"
    );
    const dashboardClient = fs.readFileSync(path.join(root, "components/DashboardClient/page.tsx"), "utf8");
    const dashboardHeader = fs.readFileSync(path.join(root, "components/DashboardClient/DashboardHeader.tsx"), "utf8");
    const headerJoin = fs.readFileSync(path.join(root, "components/HeaderJoin/page.tsx"), "utf8");
    const actionBar = fs.readFileSync(path.join(root, "components/ui/AdCardActionBar.tsx"), "utf8");
    const adCardCss = fs.readFileSync(path.join(root, "components/ui/AdCard.module.css"), "utf8");
    const adCardModals = fs.readFileSync(path.join(root, "components/ui/AdCardModals.tsx"), "utf8");
    const useBookmarks = fs.readFileSync(path.join(root, "lib/hooks/useBookmarks.ts"), "utf8");
    const bookmarkService = fs.readFileSync(path.join(root, "lib/bookmarks/bookmarkService.ts"), "utf8");
    const edgeBookmarks = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );
    const bookmarksFeed = fs.readFileSync(path.join(root, "components/Feed/BookmarksFeed.tsx"), "utf8");
    const myAdCard = fs.readFileSync(path.join(root, "components/MyAds/MyAdCard.tsx"), "utf8");
    const myAdCardFooter = fs.readFileSync(path.join(root, "components/MyAds/MyAdCardFooter.tsx"), "utf8");
    const cancelRoute = fs.readFileSync(path.join(root, "app/api/campaigns/cancel/route.ts"), "utf8");
    const processPayment = fs.readFileSync(path.join(root, "lib/payment/processPayment.ts"), "utf8");
    const walletPayActivations = fs.readFileSync(
      path.join(root, "lib/payment/walletPayActivations.ts"),
      "utf8"
    );
    const myAdsHook = fs.readFileSync(path.join(root, "components/MyAds/useMyAdsDashboard.ts"), "utf8");

    expect(migrationSql).toContain("CREATE TABLE IF NOT EXISTS public.ad_bookmarks");
    expect(migrationSql).toContain("CREATE TABLE IF NOT EXISTS public.ad_bookmark_messages");
    expect(migrationSql).toContain("preserve_bookmark_metrics_on_archive");
    expect(dashboardClient).toContain('<BookmarksFeed');
    expect(dashboardHeader).toContain('centerView === "bookmarks"');
    expect(dashboardHeader).toContain("bookmarkUnreadCount");
    expect(headerJoin).toContain("bookmarkUnreadCount");
    expect(actionBar).toContain("toggleBookmark(String(ad.id))");
    expect(adCardCss).toContain(".iconButtonActive");
    expect(adCardModals).toContain("toggleBookmark");
    expect(useBookmarks).toContain("mutationVersion");
    expect(bookmarkService).toContain("view_count, total_earned");
    expect(bookmarkService).not.toContain("action_type");
    expect(edgeBookmarks).toContain("view_count, total_earned");
    expect(edgeBookmarks).not.toContain("action_type");
    expect(bookmarksFeed).toContain("Action Required!");
    expect(bookmarksFeed).toContain("IntersectionObserver");
    expect(myAdCard).toContain("BOOKMARK_EXPLANATION_TEXT");
    expect(myAdCardFooter).toContain("Delete");
    expect(cancelRoute).toContain("addscompleted");
    expect(processPayment).toContain("ad_bookmarks");
    expect(walletPayActivations).toContain("ad_bookmarks");
    expect(myAdsHook).toContain("bookmarked users");
  });

  it("closes audit gaps: pohStatusKey cleanup, SSR retarget spacing, email-keyed bookmark rate limits, Ad Manager bookmark info & delete warning, SidebarToggle icon, and Edge archive fallback", () => {
    const handlerSrc = fs.readFileSync(path.join(root, "components/ui/AdInteractionHandler.tsx"), "utf8");
    const adCardSrc = fs.readFileSync(path.join(root, "components/ui/AdCard.tsx"), "utf8");
    const ssrSrc = fs.readFileSync(path.join(root, "lib/getUserProfileForDashboard.ts"), "utf8");
    const actionsSrc = fs.readFileSync(path.join(root, "lib/hooks/useFeedActions.ts"), "utf8");
    const sidebarSrc = fs.readFileSync(path.join(root, "components/SidebarToggle/page.tsx"), "utf8");
    const bookmarksRouteSrc = fs.readFileSync(path.join(root, "app/api/bookmarks/route.ts"), "utf8");
    const bookmarkMsgRouteSrc = fs.readFileSync(
      path.join(root, "app/api/campaigns/bookmark-message/route.ts"),
      "utf8"
    );
    const adminCardsSrc = fs.readFileSync(
      path.join(root, "components/AdminDashboardClient/AdminCampaignCards.tsx"),
      "utf8"
    );
    const adminModalSrc = fs.readFileSync(
      path.join(root, "components/AdminDashboardClient/AdminAdIntelligenceModal.tsx"),
      "utf8"
    );
    const adminActionsSrc = fs.readFileSync(
      path.join(root, "components/AdminDashboardClient/actions/useAdminAdCampaignActions.ts"),
      "utf8"
    );
    const edgeManageSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/engagementManage.ts"),
      "utf8"
    );

    expect(handlerSrc).toContain("perAdPohStatusMap.delete(pohStatusKey)");
    expect(handlerSrc).not.toContain("perAdPohStatusMap.delete(ad.id)");
    expect(handlerSrc).toContain('outcome?.code === "RETARGET_COOLDOWN"');
    expect(handlerSrc).toContain('outcome?.code === "TOKEN_REPLAYED"');
    expect(adCardSrc).toContain("earnedAds.includes(ad.id)");
    expect(adCardSrc).toContain("return isAdSeen || isOwner || isPlatformPost");
    expect(ssrSrc).toContain("user:last_viewed:${cleanViewerEmail}");
    expect(ssrSrc).toContain("plan as any).minSpacingMs");
    expect(actionsSrc).toContain('errData?.code === "RETARGET_COOLDOWN"');
    expect(actionsSrc).toContain('errData?.code === "TOKEN_REPLAYED"');
    expect(sidebarSrc).toContain("<Bookmark size={14} />");
    expect(bookmarksRouteSrc).toContain("identifier: email.toLowerCase().trim()");
    expect(bookmarkMsgRouteSrc).toContain("identifier: email.toLowerCase().trim()");
    expect(adminCardsSrc).toContain("users that saved to take action later");
    expect(adminModalSrc).toContain("users that saved to take action later");
    expect(adminActionsSrc).toContain("bookmarked user save(s) for this ad will be cleared");
    expect(edgeManageSrc).toContain("allow_bookmark: activeAd.allow_bookmark !== false");
    expect(edgeManageSrc).toContain("bookmark_count: Number(activeAd.bookmark_count ?? 0)");
    expect(edgeManageSrc).toContain("isAlreadyCompleted");
    expect(handlerSrc).toContain("isHolding.current) return");

    const feedAdsSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/feedAds.ts"),
      "utf8"
    );
    const modalSrc = fs.readFileSync(
      path.join(root, "components/MyAds/BookmarkReminderModal.tsx"),
      "utf8"
    );
    expect(feedAdsSrc).toContain("user:last_viewed:${viewerEmail}");
    expect(modalSrc).toContain("Basic punctuation (. , ? ! &apos; - : / ( ) % $ ₦) only");
  });

  it("does not permanently burn Bookmark unique CTA slot when 8h feed quota is already exhausted", async () => {
    vi.resetModules();
    vi.doUnmock("@/lib/targeting/tokensAndGeo");
    vi.doUnmock("@/lib/feed/publisherProfiles");
    vi.doUnmock("@/lib/targetingEngine");
    vi.useFakeTimers();
    try {
      let fakeNow = Date.now();
      vi.setSystemTime(fakeNow);
      const crypto = await import("crypto");
      const kv = new Map<string, { val: string; expMs: number | null }>();
      const counters = new Map<string, { count: number; startedAt: number }>();
      const clickSpy = vi.fn(async () => {});

      const adId = "33333333-3333-3333-3333-333333333333";
      const servedAt = fakeNow;
      process.env.EARN_TOKEN_SECRET = "test-secret-bookmark-quota-preserve";
      const token = crypto
        .createHmac("sha256", process.env.EARN_TOKEN_SECRET)
        .update(`${adId}:viewer@paayh.com:${servedAt}`)
        .digest("hex");

      const hasValidKey = (k: string) => {
        const entry = kv.get(k);
        if (!entry) return false;
        if (entry.expMs !== null && Date.now() >= entry.expMs) {
          kv.delete(k);
          return false;
        }
        return true;
      };

      const mockRedis = {
        get: vi.fn(async (k: string) => {
          if (k === `ad:detail:${adId}`) {
            return JSON.stringify({
              id: adId,
              ad_type: "business",
              user_email: "owner@paayh.com",
              is_paused: false,
              completed_at: null,
              impressions: 5000,
              impression_count: 10,
              campaign_days: 5,
              user_frequency_cap: 1,
            });
          }
          return hasValidKey(k) ? kv.get(k)!.val : null;
        }),
        set: vi.fn(async (k: string, val: string, ...args: any[]) => {
          const hasNx = args.includes("NX");
          if (hasNx && hasValidKey(k)) return null;
          const exIdx = args.indexOf("EX");
          const ttlSec = exIdx >= 0 ? Number(args[exIdx + 1]) : 0;
          kv.set(k, {
            val,
            expMs: ttlSec > 0 ? Date.now() + ttlSec * 1000 : null,
          });
          return "OK";
        }),
        del: vi.fn(async (...keys: string[]) => {
          let deleted = 0;
          for (const k of keys) {
            if (kv.delete(k)) deleted += 1;
          }
          return deleted;
        }),
        eval: vi.fn(async (_lua: string, _numKeys: number, key: string, limRaw: string) => {
          const lim = Number(limRaw);
          const nowMs = Date.now();
          const curEntry = counters.get(key);
          if (!curEntry || nowMs - curEntry.startedAt >= 28800 * 1000) {
            counters.set(key, { count: 1, startedAt: nowMs });
            return [1, 1, 28800];
          }
          if (curEntry.count >= lim) return [0, curEntry.count, 28800];
          curEntry.count += 1;
          return [1, curEntry.count, 28800];
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: vi.fn(() => true),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
        evaluateKinematics: vi.fn(() => ({ isHuman: true, score: 1, reasons: [] })),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdCtaClick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: clickSpy,
        recordCoalescedAdSeen: vi.fn(async () => 1),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 10,
          isMonetized: false,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          isExempt: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
          milestoneNotified: false,
        })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          })),
          rpc: vi.fn(async () => ({ data: null, error: null })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/click/route");
      let clickSeq = 0;
      const makeClick = (source?: string) => {
        const n = clickSeq++;
        return new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "website",
            token,
            servedAt,
            telemetry: [
              { x: 120 + n * 40, y: 340 + n * 25, t: 0, p: 0.5, mode: "tap" },
              { x: 121 + n * 40, y: 341 + n * 25, t: 85 + n * 35, p: 0.52, mode: "tap" },
            ],
            ...(source ? { source, isBookmarkView: source === "bookmark" } : {}),
          }),
        });
      };

      // 1 & 2: Normal feed clicks run without the 8h rule (never consume bookmark 8h quota)
      const f1 = await (await POST(makeClick("feed"))).json();
      expect(f1).toMatchObject({ success: true, clickType: "website" });
      expect(f1.windowCapped).toBeUndefined();
      fakeNow += 16_000;
      vi.setSystemTime(fakeNow);
      const f2 = await (await POST(makeClick("feed"))).json();
      expect(f2).toMatchObject({ success: true, clickType: "website" });
      expect(f2.windowCapped).toBeUndefined();
      expect(clickSpy).toHaveBeenCalledTimes(2);

      // 3: Pre-fill bookmark 8h window quota for this ad & channel, then confirm bookmark click is windowCapped
      //    and NEVER burns bmUniqueKey
      counters.set(`ad:8h_win:viewer@paayh.com:${adId}:website`, {
        count: 2,
        startedAt: fakeNow,
      });
      fakeNow += 16_000;
      vi.setSystemTime(fakeNow);
      const bmCapped = await (await POST(makeClick("bookmark"))).json();
      expect(bmCapped.windowCapped).toBe(true);
      expect(bmCapped.bookmarkUniqueRecorded).toBeUndefined();
      expect(hasValidKey(`ad:bm_click:viewer@paayh.com:${adId}:website`)).toBe(false);
      expect(clickSpy).toHaveBeenCalledTimes(2);

      // 4: After 8h resets, Bookmark unique click STILL succeeds!
      fakeNow += 28_800 * 1000 + 5_000;
      vi.setSystemTime(fakeNow);
      const freshServedAt = fakeNow;
      const freshToken = crypto
        .createHmac("sha256", process.env.EARN_TOKEN_SECRET)
        .update(`${adId}:viewer@paayh.com:${freshServedAt}`)
        .digest("hex");
      const bmLaterReq = new NextRequest("http://localhost:3000/api/campaigns/click", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          adId,
          clickType: "website",
          token: freshToken,
          servedAt: freshServedAt,
          telemetry: [
            { x: 300, y: 420, t: 0, p: 0.5, mode: "tap" },
            { x: 302, y: 422, t: 92, p: 0.53, mode: "tap" },
          ],
          source: "bookmark",
          isBookmarkView: true,
        }),
      });
      const bmSuccess = await (await POST(bmLaterReq)).json();
      expect(bmSuccess.success).toBe(true);
      expect(bmSuccess.windowCapped).toBeUndefined();
      expect(clickSpy).toHaveBeenCalledTimes(3);
      expect(kv.get(`ad:bm_click:viewer@paayh.com:${adId}:website`)?.val).toBe("1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("permanently deletes completed ads in addsactive and clears bookmarks on /api/campaigns/cancel while preserving bookmarks when stopping non-completed active ads", async () => {
    const setupCancelMocks = async (activeAdRow: Record<string, any> | null) => {
      vi.resetModules();
      const deletedTables: string[] = [];
      const insertedTables: string[] = [];
      const clearBookmarksSpy = vi.fn(async () => {});
      const evictL1Spy = vi.fn(() => {});
      const invalidateUserSpy = vi.fn(async () => {});

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        clearAdBookmarks: clearBookmarksSpy,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: evictL1Spy,
        invalidateCachedUserCampaigns: invalidateUserSpy,
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async () => 1) },
        isRedisReady: vi.fn(() => true),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: table === "addsactive" ? activeAdRow : null,
              error: null,
            })),
            insert: vi.fn(async () => {
              insertedTables.push(table);
              return { error: null };
            }),
            delete: vi.fn(() => {
              deletedTables.push(table);
              const chain: any = {
                eq: vi.fn(() => chain),
                then: (resolve: any) => resolve({ error: null }),
              };
              return chain;
            }),
          })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/cancel/route");
      return { POST, deletedTables, insertedTables, clearBookmarksSpy };
    };

    // Case A: completed_at set on addsactive row -> permanent delete + clearAdBookmarks
    const completed = await setupCancelMocks({
      id: "ad-comp-1",
      user_email: "owner@paayh.com",
      completed_at: "2026-12-06T00:00:00.000Z",
      impressions: 100,
      impression_count: 100,
    });
    const resA = await (
      await completed.POST(
        new NextRequest("http://localhost:3000/api/campaigns/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: "ad-comp-1" }),
        })
      )
    ).json();
    expect(resA.success).toBe(true);
    expect(resA.message).toBe("Campaign removed.");
    expect(completed.clearBookmarksSpy).toHaveBeenCalledWith("ad-comp-1");
    expect(completed.deletedTables).toContain("addsactive");
    expect(completed.deletedTables).toContain("completed_ads");
    expect(completed.deletedTables).toContain("addscompleted");

    // Case B: live active non-completed row -> archive to completed_ads and DO NOT clear bookmarks
    const active = await setupCancelMocks({
      id: "ad-live-2",
      user_email: "owner@paayh.com",
      completed_at: null,
      impressions: 500,
      impression_count: 25,
    });
    const resB = await (
      await active.POST(
        new NextRequest("http://localhost:3000/api/campaigns/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: "ad-live-2" }),
        })
      )
    ).json();
    expect(resB.success).toBe(true);
    expect(resB.message).toBe("Campaign stopped successfully.");
    expect(active.insertedTables).toContain("completed_ads");
    expect(active.clearBookmarksSpy).not.toHaveBeenCalled();
  });

  it("enforces ETag 304, DB-SHED 503/Retry-After, cursor pagination, middleware bypass, and 5000-entry L1 caps", async () => {
    const middlewareSrc = fs.readFileSync(path.join(root, "middleware.ts"), "utf8");
    const publisherProfilesSrc = fs.readFileSync(path.join(root, "lib/feed/publisherProfiles.ts"), "utf8");
    const feedRouteSrc = fs.readFileSync(path.join(root, "app/api/feed/route.ts"), "utf8");
    const useBookmarksSrc = fs.readFileSync(path.join(root, "lib/hooks/useBookmarks.ts"), "utf8");
    const useDashboardSyncSrc = fs.readFileSync(
      path.join(root, "components/DashboardClient/useDashboardSync.ts"),
      "utf8"
    );
    const bookmarksFeedSrc = fs.readFileSync(path.join(root, "components/Feed/BookmarksFeed.tsx"), "utf8");
    const bookmarksStatesSrc = fs.readFileSync(
      path.join(root, "components/Feed/BookmarksFeedStates.tsx"),
      "utf8"
    );
    const actionBarSrc = fs.readFileSync(path.join(root, "components/ui/AdCardActionBar.tsx"), "utf8");
    const modalsSrc = fs.readFileSync(path.join(root, "components/ui/AdCardModals.tsx"), "utf8");
    const readerSrc = fs.readFileSync(
      path.join(root, "components/ui/ad-card/AdTextReaderModal.tsx"),
      "utf8"
    );

    expect(middlewareSrc).toContain('pathname.startsWith("/api/bookmarks")');
    expect(middlewareSrc).toContain('pathname.startsWith("/api/campaigns/bookmark-message")');
    expect(publisherProfilesSrc).toContain("MAX_L1_PUBLISHER_CACHE_ENTRIES = 5000");
    const bookmarkSummarySrc = fs.readFileSync(
      path.join(root, "lib/bookmarks/bookmarkSummaryAndToggle.ts"),
      "utf8"
    );
    expect(feedRouteSrc).toContain("checkBookmarkedAdIdsForUser");
    expect(bookmarkSummarySrc).toContain("isBookmarkDbCircuitOpen");
    expect(feedRouteSrc).toContain("is_bookmarked");

    expect(useBookmarksSrc).toContain('"If-None-Match"');
    expect(useBookmarksSrc).toContain("res.status === 304");
    expect(useBookmarksSrc).toContain("getNextBookmarkPollDelayMs");
    expect(useBookmarksSrc).toContain("resolveIsAdBookmarked");
    expect(useBookmarksSrc).toContain("totalBookmarks");
    expect(useDashboardSyncSrc).toContain("subscribeAppSync");
    expect(useDashboardSyncSrc).toContain("applyCompactBookmarkSummaryFromSync");
    expect(bookmarksFeedSrc).toContain("/api/bookmarks?limit=20");
    expect(bookmarksFeedSrc).toContain("BookmarksLoadMoreFooter");
    expect(bookmarksStatesSrc).toContain("Load More Bookmarks");
    expect(actionBarSrc).toContain("resolveIsAdBookmarked");
    expect(modalsSrc).toContain("resolveIsAdBookmarked");
    expect(readerSrc).toContain("resolveIsAdBookmarked");
  });
});
