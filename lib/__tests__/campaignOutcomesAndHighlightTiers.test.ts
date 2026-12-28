import fs from "node:fs";
import path from "node:path";
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  buildCampaignPerformanceReport,
  buildInsightArchivalRecord,
  getOutcomeBucket,
  getPerformanceRating,
} from "../ads/campaignReport";
import {
  clampDailyRetargetCap,
  computeFeedRetargetDailyCost,
  computeFeedRetargetScheduleLocal,
  computeMaxFeedHighlightsIn24h,
  FEED_HIGHLIGHT_DAILY_NGN,
  FEED_HIGHLIGHT_DAILY_USD,
  getHighlightDailyFloorRateLocal,
  interleaveSafeFeedHighlights,
  STATUS_HIGHLIGHT_DAILY_NGN,
  STATUS_HIGHLIGHT_DAILY_USD,
} from "../highlights/highlightLifecycle";
import { computeHighlightBoostQuote } from "../ads/boostQuote";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("Campaign Outcomes, Two-Tier Highlights, Capacity Gating & Cleanup", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("1. Campaign Performance Report, 4-Tier Ratings & Chosen-CTA Filtering", () => {
    it("classifies percentages across Fair (0-25), Good (26-49), Very Good (50-74), Excellent (75-100)", () => {
      expect(getPerformanceRating(0)).toBe("Fair");
      expect(getPerformanceRating(25)).toBe("Fair");
      expect(getPerformanceRating(26)).toBe("Good");
      expect(getPerformanceRating(49)).toBe("Good");
      expect(getPerformanceRating(50)).toBe("Very Good");
      expect(getPerformanceRating(74)).toBe("Very Good");
      expect(getPerformanceRating(75)).toBe("Excellent");
      expect(getPerformanceRating(100)).toBe("Excellent");

      expect(getOutcomeBucket(25)).toBe("unsuccessful");
      expect(getOutcomeBucket(26)).toBe("other");
      expect(getOutcomeBucket(74)).toBe("other");
      expect(getOutcomeBucket(75)).toBe("successful");
    });

    it("includes ONLY chosen CTA clicks and shows improvement advice on <=25%", () => {
      const successReport = buildCampaignPerformanceReport({
        impressions: 1000,
        impression_count: 1000,
        ad_type: "product_sales",
        product_cta_type: "Buy",
        product_cta_link: "https://shop.example.com",
        ad_action_buttons: ["website", "whatsapp", "android"],
        action_website: "https://example.com",
        action_whatsapp: "2348000000000",
        action_android: "https://play.google.com/store/apps/details?id=app",
        clicks_website: 800,
        clicks_whatsapp: 20,
        clicks_android: 50,
        clicks_product_cta: 100,
        clicks_email: 999, // Not chosen -> must NOT appear
      });

      expect(successReport.successPercentage).toBe(100);
      expect(successReport.rating).toBe("Excellent");
      expect(successReport.isSuccessful).toBe(true);
      expect(successReport.isUnsuccessful).toBe(false);
      expect(successReport.adviceText).toBeNull();
      expect(successReport.ctaBreakdown.map((c) => c.key)).toEqual([
        "product_cta",
        "website",
        "whatsapp",
        "android",
      ]);
      expect(successReport.summaryText).toContain("Reached 1,000 attention (100% — Excellent)");
      expect(successReport.summaryText).toContain("800 clicks to website");
      expect(successReport.summaryText).not.toContain("email clicks");

      const lowReport = buildCampaignPerformanceReport({
        impressions: 1000,
        impression_count: 200,
        ad_action_buttons: ["website"],
        action_website: "https://example.com",
        clicks_website: 4,
      });
      expect(lowReport.successPercentage).toBe(20);
      expect(lowReport.rating).toBe("Fair");
      expect(lowReport.isUnsuccessful).toBe(true);
      expect(lowReport.adviceText).toContain("Campaign didn't perform as expected");
      expect(lowReport.adviceText).toContain("offer, creative or ad category");
    });

    it("buildInsightArchivalRecord preserves media fallback and bucket classification", () => {
      const rec = buildInsightArchivalRecord(
        {
          id: "ad-123",
          ad_type: "business",
          ad_media: "https://cdn.example.com/ad.jpg",
          impressions: 1000,
          impression_count: 800,
        },
        "expired_exit"
      );
      expect(rec.outcome_bucket).toBe("successful");
      expect(rec.success_percentage).toBe(80);
      expect(rec.performance_rating).toBe("Excellent");
      expect(rec.ad_media_url).toBe("https://cdn.example.com/ad.jpg");
    });
  });

  describe("2. Two-Tier Highlights, +175% Retargets & Anti-Spam Feed Spacing (<20%)", () => {
    it("enforces exact NGN/USD floor rates and +175% compounding retarget pricing (max 3/day)", () => {
      expect(STATUS_HIGHLIGHT_DAILY_NGN).toBe(1000);
      expect(STATUS_HIGHLIGHT_DAILY_USD).toBe(3);
      expect(FEED_HIGHLIGHT_DAILY_NGN).toBe(25000);
      expect(FEED_HIGHLIGHT_DAILY_USD).toBe(75);

      expect(getHighlightDailyFloorRateLocal("status", "Nigeria")).toBe(1000);
      expect(getHighlightDailyFloorRateLocal("feed", "Nigeria")).toBe(25000);
      expect(getHighlightDailyFloorRateLocal("status", "United States")).toBe(3);
      expect(getHighlightDailyFloorRateLocal("feed", "United States")).toBe(75);

      expect(computeFeedRetargetDailyCost(1, 25000)).toBe(25000);
      expect(computeFeedRetargetDailyCost(2, 25000)).toBe(68750);
      expect(computeFeedRetargetDailyCost(3, 25000)).toBe(189062.5);

      expect(clampDailyRetargetCap(0)).toBe(1);
      expect(clampDailyRetargetCap(5)).toBe(3);

      const usdSchedule = computeFeedRetargetScheduleLocal("feed", "United States");
      expect(usdSchedule.map((t) => t.costLocal)).toEqual([75, 206.25, 567.19]);
    });

    it("computeHighlightBoostQuote supports custom priority bid and retarget escalation on highlights", () => {
      const feedQuote = computeHighlightBoostQuote({
        highlightType: "feed",
        campaignDays: 1,
        currentRetargetCap: 1,
        dailyRetargetCap: 2,
        customPriorityBidLocal: 15000,
        additionalDays: 2,
        pricingCountry: "Nigeria",
      });
      // Tier 2 daily floor = 68,750/day; extension = 2 * 68,750 = 137,500;
      // retarget upgrade for existing 1 day = 68,750 - 25,000 = 43,750; priority bid = 15,000
      expect(feedQuote.targetRetargetCap).toBe(2);
      expect(feedQuote.extensionCostNgn).toBe(137500);
      expect(feedQuote.retargetUpgradeCostNgn).toBe(43750);
      expect(feedQuote.bidUpgradeCostNgn).toBe(15000);
      expect(feedQuote.totalCostNgn).toBe(196250);

      const statusQuote = computeHighlightBoostQuote({
        highlightType: "status",
        campaignDays: 2,
        dailyRetargetCap: 3, // Ignored for status highlights (only feed highlights retarget)
        customPriorityBidLocal: 2500,
        additionalDays: 4,
        pricingCountry: "Nigeria",
      });
      expect(statusQuote.targetRetargetCap).toBe(1);
      expect(statusQuote.extensionCostNgn).toBe(4000);
      expect(statusQuote.bidUpgradeCostNgn).toBe(2500);
      expect(statusQuote.totalCostNgn).toBe(6500);
    });

    it("never renders status highlights on feed, keeps <20% 24h ceiling, >=5 ads spacing, and <=2 brand/24h", () => {
      expect(computeMaxFeedHighlightsIn24h(0)).toBe(0);
      expect(computeMaxFeedHighlightsIn24h(4)).toBe(0);
      expect(computeMaxFeedHighlightsIn24h(5)).toBe(1); // 1 / (5+1) = 16.6% < 20%
      expect(computeMaxFeedHighlightsIn24h(8)).toBe(1);
      expect(computeMaxFeedHighlightsIn24h(9)).toBe(2); // 2 / (9+2) = 18.18% < 20%
      expect(computeMaxFeedHighlightsIn24h(20)).toBe(4); // 4 / (20+4) = 16.67% < 20%

      const ads = Array.from({ length: 15 }, (_, i) => ({ id: `ad-${i + 1}`, isAd: true }));
      const highlights = [
        { id: "hl-status", highlight_type: "status", user_email: "a@brand.com", is_bidded: true, bid_price: 50000 },
        { id: "hl-feed-1", highlight_type: "feed", user_email: "b@brand.com", is_bidded: true, bid_price: 25000 },
        { id: "hl-feed-2", highlight_type: "feed", user_email: "b@brand.com", is_bidded: true, bid_price: 25000 },
        { id: "hl-feed-3", highlight_type: "feed", user_email: "b@brand.com", is_bidded: true, bid_price: 25000 },
        { id: "hl-feed-4", highlight_type: "feed", user_email: "c@brand.com", is_bidded: true, bid_price: 25000 },
      ];

      const feedItems = interleaveSafeFeedHighlights(ads, highlights, {
        adsSeenIn24h: 0,
        highlightsSeenIn24h: 0,
      }) as Array<Record<string, any>>;

      const placedHighlights = feedItems.filter((item) => item.feedType === "highlight");
      expect(placedHighlights.some((h) => h.id === "hl-status")).toBe(false);
      // Max 2 per brand in 24h & max 3 total (<20% of 15+3=18) & 5 ads apart
      const brandBCount = placedHighlights.filter((h) => h.user_email === "b@brand.com").length;
      expect(brandBCount).toBeLessThanOrEqual(2);
      expect(placedHighlights.length).toBeLessThanOrEqual(computeMaxFeedHighlightsIn24h(15));
      expect(placedHighlights.length / feedItems.length).toBeLessThan(0.2);

      const hlIndices = feedItems
        .map((item, idx) => (item.feedType === "highlight" ? idx : -1))
        .filter((i) => i >= 0);
      for (let i = 1; i < hlIndices.length; i++) {
        expect(hlIndices[i] - hlIndices[i - 1] - 1).toBeGreaterThanOrEqual(5);
      }
    });
  });

  describe("3. Admin Campaign Insights API, Capacity Gating, Removed Features & Zero ilike", () => {
    it("GET & POST /api/admin/campaign-insights enforces admin auth, lists counts, archives, and deletes", async () => {
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn().mockResolvedValue({ email: "admin@paayh.com" }),
      }));
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn().mockResolvedValue({
          response: null,
          context: { email: "admin@paayh.com", role: "super_admin", permissions: new Set(["*"]) },
        }),
      }));

      const deleteEq = vi.fn().mockResolvedValue({ error: null });
      const upsertSpy = vi.fn().mockResolvedValue({ error: null });
      const purgeSpy = vi.fn().mockResolvedValue(undefined);
      vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn().mockResolvedValue("batch-recovery-1"),
      }));

      const VALID_INSIGHT_UUID = "11111111-1111-4111-8111-111111111111";
      const row = {
        id: VALID_INSIGHT_UUID,
        source_ad_id: "22222222-2222-4222-8222-222222222222",
        ad_type: "business",
        ad_content: "Winning Ad",
        ad_media_url: "https://cdn.example.com/win.jpg",
        impressions: 1000,
        impression_count: 850,
      };

      const makeChain = (table: string) => {
        const c: any = {
          select: vi.fn((_cols?: string, opts?: { count?: string; head?: boolean }) => {
            if (opts?.head) {
              const countVal = table === "successful_ads" ? 4 : table === "unsuccessful_ads" ? 2 : 1;
              return Promise.resolve({ count: countVal, error: null });
            }
            return c;
          }),
          order: vi.fn(() => c),
          range: vi.fn(async () => ({ data: [row], count: 1, error: null })),
          limit: vi.fn(async () => ({ data: [row], error: null })),
          eq: vi.fn(() => c),
          maybeSingle: vi.fn(async () =>
            table === "admin_roles" ? { data: null, error: null } : { data: row, error: null }
          ),
          upsert: vi.fn((payload: any[]) => {
            upsertSpy(table, payload);
            return Promise.resolve({ error: null });
          }),
          delete: vi.fn(() => ({ eq: deleteEq })),
        };
        return c;
      };

      const mockDb = { from: vi.fn((t: string) => makeChain(t)) };
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));

      const { GET, POST } = await import("../../app/api/admin/campaign-insights/route");
      const getRes = await GET(new NextRequest("https://paayh.com/api/admin/campaign-insights?bucket=successful"));
      const getJson = await getRes.json();
      expect(getRes.status).toBe(200);
      expect(getJson.counts).toEqual({ successful: 4, unsuccessful: 2, archived: 1 });
      expect(getJson.data).toHaveLength(1);

      const invalidIdRes = await POST(
        new NextRequest("https://paayh.com/api/admin/campaign-insights", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ bucket: "successful", id: "ins-1", action: "archive" }),
        })
      );
      expect(invalidIdRes.status).toBe(400);

      const archRes = await POST(
        new NextRequest("https://paayh.com/api/admin/campaign-insights", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ bucket: "successful", id: VALID_INSIGHT_UUID, action: "archive" }),
        })
      );
      expect(archRes.status).toBe(200);
      expect(upsertSpy).toHaveBeenCalledWith("archived_ads", expect.any(Array));
      expect(deleteEq).toHaveBeenCalledWith("id", VALID_INSIGHT_UUID);

      // Re-archiving an already-archived record must fail cleanly with 400 and NEVER delete it
      deleteEq.mockClear();
      const dupArchRes = await POST(
        new NextRequest("https://paayh.com/api/admin/campaign-insights", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ bucket: "archived", id: VALID_INSIGHT_UUID, action: "archive" }),
        })
      );
      expect(dupArchRes.status).toBe(400);
      expect(deleteEq).not.toHaveBeenCalled();

      const delRes = await POST(
        new NextRequest("https://paayh.com/api/admin/campaign-insights", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ bucket: "archived", id: VALID_INSIGHT_UUID, action: "delete" }),
        })
      );
      expect(delRes.status).toBe(200);
      expect(purgeSpy).toHaveBeenCalled();
    });

    it("verifies Business Subscribe routes removed, Earnings green downward icon, capacity gating, and Terms/Policy rollover copy", () => {
      expect(fs.existsSync(path.join(REPO_ROOT, "app/business/subscribe/page.tsx"))).toBe(false);
      expect(fs.existsSync(path.join(REPO_ROOT, "app/api/business/subscribe/route.ts"))).toBe(false);
      expect(fs.existsSync(path.join(REPO_ROOT, "app/api/admin/subscribers/route.ts"))).toBe(false);

      const adPageSrc = readRepoFile("components/Ad/page.tsx");
      expect(adPageSrc).toContain("hasSetAttentions");

      const statementSrc = readRepoFile("components/Statement/page.tsx");
      expect(statementSrc).toContain("ArrowDown");
      expect(statementSrc).toContain("#10b981");
      expect(statementSrc).not.toContain("Ad Earnings");

      const termsSrc = readRepoFile("components/Terms/TermsEligibilityAndEarnSections.tsx");
      expect(termsSrc).toContain("5.3 Rollover and Gradual Audience Broadening");
      expect(termsSrc).toContain("72 hours for performance review or continuation");

      const policySrc = readRepoFile("components/Policy/page.tsx").replace(/\s+/g, " ");
      expect(policySrc).toContain("7.4 Campaign Outcome Records");
      expect(policySrc).toContain("72 hours for review or continuation");

      const insightsApiSrc = readRepoFile("app/api/admin/campaign-insights/route.ts");
      expect(insightsApiSrc.toLowerCase()).not.toContain(".ilike(");

      const zeroIlikeFiles = [
        "app/api/admin/campaign-insights/route.ts",
        "app/api/admin/transactions/route.ts",
        "app/api/profile/check-username/route.ts",
        "lib/ads/capacityEstimator.ts",
        "lib/agent/agentCore.ts",
        "supabase/functions/_shared/adCapacity.ts",
        "supabase/functions/payments-action/walletHandlers.ts",
        "supabase/functions/user-action/profileUpdate.ts",
      ];
      for (const relPath of zeroIlikeFiles) {
        expect(readRepoFile(relPath).toLowerCase()).not.toContain(".ilike(");
      }

      const stmtUtilsSrc = readRepoFile("components/Statement/statementUtils.tsx");
      expect(stmtUtilsSrc).toContain('"Bidded Poll Earnings"');
      expect(stmtUtilsSrc).toContain('"Bidded Earnings"');
      expect(stmtUtilsSrc).toContain('"Poll Earnings"');
      expect(stmtUtilsSrc).toContain('"Earnings"');
      expect(stmtUtilsSrc).not.toContain('"Earning"');

      const receiptSrc = readRepoFile("components/Receipt/TransactionReceiptModal.tsx");
      expect(receiptSrc).toContain("Earnings (${earningSourceLabel})");
      expect(receiptSrc).not.toContain("brand_subscription");
      expect(receiptSrc).not.toContain("Brand Subscription");

      const step5Src = readRepoFile("components/Ad/Step5Launch.tsx");
      expect(step5Src).toContain("Rollover");
      expect(step5Src).toContain("72 hours");

      const masterStmtSrc = readRepoFile("components/AdminDashboardClient/AdminMasterStatementTable.tsx");
      const masterStmtCss = readRepoFile("components/AdminDashboardClient/AdminMasterStatement.module.css");
      expect(masterStmtSrc).toContain("ArrowDown");
      expect(masterStmtSrc).toContain("stmtStyles.badgeEarning");
      expect(masterStmtCss).toContain(".badgeEarning");
      expect(masterStmtCss).toContain("var(--stmt-positive)");
      expect(masterStmtCss).toContain("16, 185, 129");
      expect(masterStmtSrc).toContain('"Bidded Poll Earnings"');
      expect(masterStmtSrc).toContain('"Earnings"');
      expect(masterStmtSrc).not.toContain('"Earning"');
      expect(masterStmtSrc).not.toContain('t.includes("subscription")');

      const initSrc = readRepoFile("app/api/payments/initialize/route.ts");
      expect(initSrc).toContain("assessAdDeliveryCapacity");
      const edgePayValSrc = readRepoFile("supabase/functions/_shared/paymentValidation.ts");
      expect(edgePayValSrc).not.toContain("or subscription");
    });

    it("selects highlight_type & daily_retarget_cap in /api/highlights, avoids retarget double-charge in edge boost, and converts USD customPriorityBid in processPayment", async () => {
      const selectArgs: string[] = [];
      vi.resetModules();
      vi.doMock("@/lib/authHelper", () => ({
        isAdminEmail: () => false,
        verifyUserToken: async () => "viewer@test.com",
        getAuthenticatedEmail: async () => "viewer@test.com",
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: async () => null,
        getCachedHighlights: async () => null,
        setCachedHighlights: async () => {},
        registerL1HighlightsEvictionHandler: () => {},
        invalidateAllHighlights: async () => {},
        getCachedHighestBid: async () => null,
        setCachedHighestBid: async () => {},
        getCachedHighlightHighestBid: async () => null,
        setCachedHighlightHighestBid: async () => {},
        invalidateCachedProfile: async () => {},
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: async () => null,
          set: async () => "OK",
          del: async () => 1,
          incr: async () => 1,
          hgetall: async () => ({}),
        },
        isRedisReady: () => false,
        scanDeletePattern: async () => {},
      }));
      vi.doMock("@/lib/feed/publisherProfiles", () => ({
        hydratePublisherProfiles: async () => {},
        sanitizePublicFeedItems: (items: any[], profiles: Record<string, any>) => ({ items, profiles }),
      }));
      const feedHighlightRow = {
        id: "hl-feed-99",
        title: "Feed Spotlight",
        content: "Launch post",
        image_url: "https://cdn.example.com/hl.jpg",
        interest: "Business",
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        user_email: "brand@test.com",
        country: "Nigeria",
        is_bidded: true,
        bid_price: 68750,
        campaign_days: 1,
        is_paused: false,
        highlight_type: "feed",
        daily_retarget_cap: 2,
        broadening_stage: 0,
      };
      const mockHlDb = {
        from: vi.fn((table: string) => ({
          select: vi.fn((cols?: string) => {
            if (cols) selectArgs.push(`${table}:${cols}`);
            const chain: any = {
              or: () => chain,
              eq: () => chain,
              gte: () => chain,
              gt: () => chain,
              order: () => chain,
              limit: () =>
                Promise.resolve({
                  data: table === "newsactive" ? [feedHighlightRow] : [],
                  error: null,
                }),
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            };
            return chain;
          }),
        })),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockHlDb,
        supabaseReadOnly: mockHlDb,
      }));

      const { GET } = await import("../../app/api/highlights/route");
      const hlRes = await GET(new NextRequest("https://paayh.com/api/highlights?interest=Business"));
      const hlJson = await hlRes.json();
      expect(hlRes.status).toBe(200);
      expect(selectArgs.some((s) => s.startsWith("newsactive:") && s.includes("highlight_type") && s.includes("daily_retarget_cap"))).toBe(true);
      expect(hlJson.highlights[0]?.highlight_type).toBe("feed");
      expect(hlJson.highlights[0]?.daily_retarget_cap).toBe(2);

      // Verify walletPayActivations highlight cost does NOT double-multiply 2.75x when bid_price already matches tier floor
      const { evaluateHighlightWalletCost } = await import("@/lib/payment/walletPayActivations");
      const costEval = evaluateHighlightWalletCost({
        campaignDays: 2,
        highlightType: "feed",
        dailyRetargetCap: 2,
        isBidded: true,
        bidPrice: 68750,
        amountNum: 137500,
        userCountry: "Nigeria",
        isAdmin: false,
      });
      expect(costEval.ok).toBe(true);

      // Verify Edge manageBoostPlan avoids double-charge and processPayment converts USD customPriorityBid
      const edgeBoostSrc = readRepoFile("supabase/functions/campaigns-action/manageBoostPlan.ts");
      expect(edgeBoostSrc).toContain("totalUpgradeCost");
      expect(edgeBoostSrc).toContain("Math.max(retargetUpgradeCost, rateUpgradeCost)");

      const processPaySrc = readRepoFile("lib/payment/processPayment.ts");
      expect(processPaySrc).toContain("convertUsdToNgn(customPriorityLocal)");
    });
  });

  describe("4. Web UI Parity: useFeedHighlights Identity/24h Caps, Highlight Tiers UI, 72h Window & Guidelines", () => {
    it("preserves full publisher identity fields and excludes status highlights in mapRawHighlightsToAds", async () => {
      const { mapRawHighlightsToAds } = await import("../hooks/useFeedHighlights");
      const nowIso = new Date().toISOString();
      const expiresIso = new Date(Date.now() + 86_400_000).toISOString();

      const mapped = mapRawHighlightsToAds([
        {
          id: "hl-status-1",
          highlight_type: "status",
          title: "Tray Only",
          content: "Should not enter feed",
          created_at: nowIso,
          expires_at: expiresIso,
          publisher_key: "pub_status",
        },
        {
          id: "hl-feed-1",
          highlight_type: "feed",
          daily_retarget_cap: 3,
          title: "Acme Launch",
          content: "Big announcement",
          image_url: "https://cdn.example.com/acme.jpg",
          interest: "Tech",
          created_at: nowIso,
          expires_at: expiresIso,
          publisher_key: "pub_1234567890",
          author_name: "Acme Corp",
          author_handle: "acmecorp",
          author_username: "acmecorp",
          author_avatar: "https://cdn.example.com/acme-avatar.png",
          author_logo: "https://cdn.example.com/acme-logo.png",
          author_verified: true,
          author_monetized: true,
          custom_sponsor_logo: "https://cdn.example.com/sponsor.png",
          custom_logo_url: "https://cdn.example.com/sponsor2.png",
          post_style: "branded",
          is_admin_post: true,
          bid_price: 189062.5,
          is_bidded: true,
        },
      ]);

      expect(mapped).toHaveLength(1);
      const hl = mapped[0] as any;
      expect(hl.id).toBe("hl-feed-1");
      expect(hl.publisher_key).toBe("pub_1234567890");
      expect(hl.author_name).toBe("Acme Corp");
      expect(hl.author_username).toBe("acmecorp");
      expect(hl.author_logo).toBe("https://cdn.example.com/acme-logo.png");
      expect(hl.author_monetized).toBe(true);
      expect(hl.custom_sponsor_logo).toBe("https://cdn.example.com/sponsor.png");
      expect(hl.custom_logo_url).toBe("https://cdn.example.com/sponsor2.png");
      expect(hl.post_style).toBe("branded");
      expect(hl.is_admin_post).toBe(true);
    });

    it("persists and prunes 24h rolling feed highlight exposure in localStorage so refreshes obey <20% and max 2/brand/24h", async () => {
      const store = new Map<string, string>();
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
          removeItem: (k: string) => {
            store.delete(k);
          },
        },
      });

      const {
        FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY,
        readFeedHighlightExposure24h,
        recordFeedHighlightExposure24h,
        ROLLING_24H_MS,
      } = await import("../hooks/useFeedHighlights");

      const now = 1_800_000_000_000;
      const staleTs = now - ROLLING_24H_MS - 5000;
      store.set(
        FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY,
        JSON.stringify({
          ads: [{ id: "stale-ad", ts: staleTs }],
          highlights: [{ id: "stale-hl", brandKey: "brand:stale", ts: staleTs }],
        })
      );

      // Expired >24h entries are pruned automatically
      const initialSnap = readFeedHighlightExposure24h(now);
      expect(initialSnap.adsSeenIn24h).toBe(0);
      expect(initialSnap.highlightsSeenIn24h).toBe(0);
      expect(initialSnap.brandSeenCounts24h).toEqual({});

      // Record 5 earnable ads + 1 feed highlight from brand:acme
      const batchAds = Array.from({ length: 5 }, (_, i) => ({ id: `ad-${i + 1}` }));
      const hlAcme = {
        id: "hl-acme-1",
        is_highlight: true,
        highlight_type: "feed",
        custom_brand_name: "Acme",
      };
      const snap1 = recordFeedHighlightExposure24h([...batchAds, hlAcme], now);
      expect(snap1.adsSeenIn24h).toBe(5);
      expect(snap1.highlightsSeenIn24h).toBe(1);
      expect(snap1.brandSeenCounts24h["brand:acme"]).toBe(1);

      // Simulating refresh with the same 5 earnable ads: priorAdsSeen = 0, so budget = 1 - 1 = 0
      const currentBatchIds = new Set(batchAds.map((a) => a.id));
      const priorAds = snap1.adIds.filter((id) => !currentBatchIds.has(id)).length;
      const onRefresh1 = interleaveSafeFeedHighlights(batchAds, [hlAcme], {
        adsSeenIn24h: priorAds,
        highlightsSeenIn24h: snap1.highlightsSeenIn24h,
        brandSeenCounts24h: snap1.brandSeenCounts24h,
      });
      expect(onRefresh1.some((x: any) => x.feedType === "highlight")).toBe(false);

      // Record 10 more new ads + 1 more Acme highlight (total 2 for brand:acme)
      const moreAds = Array.from({ length: 10 }, (_, i) => ({ id: `ad-new-${i + 1}` }));
      const snap2 = recordFeedHighlightExposure24h([...moreAds, hlAcme], now + 10_000);
      expect(snap2.brandSeenCounts24h["brand:acme"]).toBe(2);

      // Even with 10 fresh ads, Acme is blocked because brandSeenCounts24h["brand:acme"] === 2
      const freshBatch = Array.from({ length: 10 }, (_, i) => ({ id: `ad-fresh-${i + 1}` }));
      const freshSet = new Set(freshBatch.map((a) => a.id));
      const onRefresh2 = interleaveSafeFeedHighlights(freshBatch, [hlAcme], {
        adsSeenIn24h: snap2.adIds.filter((id) => !freshSet.has(id)).length,
        highlightsSeenIn24h: snap2.highlightsSeenIn24h,
        brandSeenCounts24h: snap2.brandSeenCounts24h,
      });
      expect(onRefresh2.some((x: any) => x.feedType === "highlight")).toBe(false);

      vi.unstubAllGlobals();
    });

    it("verifies /advertiser-guidelines Rollover & 72h Performance Report clause, 72h countdown, and Highlight tier UI", async () => {
      const guidelinesSrc = readRepoFile("components/AdvertiserGuidelines/page.tsx");
      expect(guidelinesSrc).toContain("Rollover");
      expect(guidelinesSrc).toContain("72 Hour Exit Window");
      expect(guidelinesSrc).toContain("Campaign Performance Reports");

      const newsTargetingSrc = readRepoFile("components/News/NewsStepTargeting.tsx");
      expect(newsTargetingSrc).toContain("dailyRetargetCap");
      expect(
        newsTargetingSrc.includes("+175% per tier") ||
          (newsTargetingSrc.includes("computeFeedRetargetDailyCost") && newsTargetingSrc.includes("3x retarget tier"))
      ).toBe(true);
      expect(newsTargetingSrc).toContain("Flash Highlights");
      expect(newsTargetingSrc).toContain("Feed Highlight");

      const myHlSrc = readRepoFile("components/MyNews/MyHighlightCard.tsx");
      expect(myHlSrc).toContain("computeFeedRetargetDailyCost");
      expect(myHlSrc).toContain("totalCost <= 0");

      const receiptModalSrc = readRepoFile("components/Receipt/TransactionReceiptModal.tsx");
      expect(receiptModalSrc).toContain("ArrowDown");
      expect(receiptModalSrc).toContain("#10b981");

      const adminUserStmtSrc = readRepoFile("components/AdminDashboardClient/AdminUserSuiteStatementTab.tsx");
      expect(adminUserStmtSrc).toContain("Earnings (${earning.sourceLabel})");
      expect(adminUserStmtSrc).toContain('"Earnings"');
      expect(adminUserStmtSrc).not.toContain('"Earning"');

      for (const rel of [
        "components/AdminDashboardClient/AdminCampaignInsightsTab.tsx",
        "components/MyAds/PublishAdPaymentModal.tsx",
        "components/MyAds/MyAdCard.tsx",
        "components/MyAds/CampaignSpecsDrawer.tsx",
        "components/MyAds/MyAdsAnalyticsPanel.tsx",
      ]) {
        expect(readRepoFile(rel)).toContain("convertFromNgn: true");
      }

      const { getDeletionCountdown } = await import("../../components/MyAds/adUtils");
      const now = Date.now();
      // At 60 hours post-completion (within 72h window), countdown must still be active
      const completed60hAgo = new Date(now - 60 * 60 * 60 * 1000).toISOString();
      expect(getDeletionCountdown(completed60hAgo, now)).toBe("12h 0m");
      // At 73 hours post-completion, countdown returns null
      const completed73hAgo = new Date(now - 73 * 60 * 60 * 1000).toISOString();
      expect(getDeletionCountdown(completed73hAgo, now)).toBeNull();
    });

    it("includes poll CTA in campaignReport and preserves poll fields on archival hydration", () => {
      const pollReport = buildCampaignPerformanceReport({
        impressions: 500,
        impression_count: 450,
        ad_action_buttons: ["poll", "website"],
        action_website: "https://example.com",
        clicks_website: 30,
        clicks_poll: 120,
        poll_question: "Favorite product?",
        poll_options: ["Option A", "Option B"],
        poll_vote_counts: [70, 50],
        poll_total_votes: 120,
      });

      expect(pollReport.ctaBreakdown.map((c) => c.key)).toEqual(["website", "poll"]);
      expect(pollReport.ctaBreakdown.find((c) => c.key === "poll")?.label).toBe("poll votes");
      expect(pollReport.ctaBreakdown.find((c) => c.key === "poll")?.clicks).toBe(120);
      expect(pollReport.summaryText).toContain("120 poll votes");

      // Unchosen poll must NOT appear
      const noPollReport = buildCampaignPerformanceReport({
        impressions: 500,
        impression_count: 400,
        ad_action_buttons: ["website"],
        action_website: "https://example.com",
        clicks_website: 50,
        clicks_poll: 99,
      });
      expect(noPollReport.ctaBreakdown.some((c) => c.key === "poll")).toBe(false);

      const archived = buildInsightArchivalRecord(
        {
          id: "ad-poll-arch",
          ad_type: "business",
          impressions: 500,
          impression_count: 450,
          raw_payload: {
            ad_action_buttons: ["poll"],
            clicks_poll: 88,
            poll_question: "Best time?",
            poll_options: ["Morning", "Evening"],
            poll_vote_counts: [50, 38],
            poll_total_votes: 88,
          },
        },
        "expired_exit"
      );
      expect(archived.clicks_poll).toBe(88);
      expect(archived.poll_question).toBe("Best time?");
      expect(archived.poll_total_votes).toBe(88);
    });

    it("enforces Edge manageHighlights.ts two-tier pricing & bounded exact-ID cron archival deletion", async () => {
      const edgeManageHlSrc = readRepoFile("supabase/functions/campaigns-action/manageHighlights.ts");
      expect(edgeManageHlSrc).toContain("computeHighlightTierDailyNgnEdge(userCountry, highlightType, dailyRetargetCap)");
      expect(edgeManageHlSrc).toContain("highlight_type: highlightType");
      expect(edgeManageHlSrc).toContain("daily_retarget_cap: dailyRetargetCap");
      expect(edgeManageHlSrc).toContain("broadening_stage: 0");
      expect(edgeManageHlSrc).toContain("total_cost: totalCost");

      const edgePricingSrc = readRepoFile("supabase/functions/_shared/adPricing.ts");
      expect(edgePricingSrc).toContain("computeHighlightTierDailyNgnEdge");
      expect(edgePricingSrc).toContain("25000.00");
      expect(edgePricingSrc).toContain("1000.00");
      expect(edgePricingSrc).toContain("75.00");
      expect(edgePricingSrc).toContain("3.00");
      expect(edgePricingSrc).toContain("2.75");

      // Test bounded exact-ID deletion in /api/cron/database-cleanup:
      // Only IDs whose outcome upsert succeeds may be deleted from sourceTable
      vi.resetModules();
      process.env.CRON_SECRET = "test-cron-secret";
      const deletedCalls: Array<{ table: string; ids: string[] }> = [];
      const expiredSuccessRow = {
        id: "ad-exp-success",
        impressions: 1000,
        impression_count: 900,
        completed_at: new Date(Date.now() - 80 * 3600 * 1000).toISOString(),
      };
      const expiredFailRow = {
        id: "ad-exp-fail",
        impressions: 1000,
        impression_count: 100,
        completed_at: new Date(Date.now() - 80 * 3600 * 1000).toISOString(),
      };

      let completedReads = 0;
      const makeCronTable = (table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          not: vi.fn(() => chain),
          lt: vi.fn(() => chain),
          or: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          is: vi.fn(() => chain),
          gte: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(async () => {
            if (table === "completed_ads" && completedReads === 0) {
              completedReads += 1;
              return { data: [expiredSuccessRow, expiredFailRow], error: null };
            }
            return { data: [], error: null };
          }),
          upsert: vi.fn(async () => {
            // successful_ads succeeds, unsuccessful_ads fails -> only ad-exp-success may be deleted
            if (table === "unsuccessful_ads") {
              return { error: { message: "simulated upsert failure" } };
            }
            return { error: null };
          }),
          update: vi.fn(() => chain),
          delete: vi.fn(() => ({
            in: vi.fn(async (_col: string, ids: string[]) => {
              deletedCalls.push({ table, ids });
              return { error: null };
            }),
            lt: vi.fn(async () => ({ error: null })),
            eq: vi.fn(async () => ({ error: null })),
          })),
        };
        return chain;
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((t: string) => makeCronTable(t)),
          rpc: vi.fn(async () => ({ data: [], error: null })),
        },
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: vi.fn(async () => undefined),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn(async () => undefined),
      }));
      vi.doMock("@/lib/services/rolloverService", () => ({
        runRolloverSweep: vi.fn(async () => ({ transitionedCount: 0, notifiedCount: 0 })),
      }));
      vi.doMock("@/lib/affiliateEngine", () => ({
        flushPendingAffiliateYield: vi.fn(async () => undefined),
      }));

      const { GET } = await import("../../app/api/cron/database-cleanup/route");
      const cronRes = await GET(
        new NextRequest("https://paayh.com/api/cron/database-cleanup", {
          headers: { authorization: "Bearer test-cron-secret" },
        })
      );
      expect(cronRes.status).toBe(200);
      const completedDeletes = deletedCalls.filter((c) => c.table === "completed_ads");
      expect(completedDeletes).toHaveLength(1);
      expect(completedDeletes[0].ids).toEqual(["ad-exp-success"]);
      expect(completedDeletes[0].ids).not.toContain("ad-exp-fail");
    });
  });

  describe("5. Completed Campaign Adjust Resubmission, Continue & Pay Refresh & Bidded Edit Hydration", () => {
    function mountTestHook<TProps, TResult>(
      hookFn: (props: TProps) => TResult,
      initialProps: TProps
    ) {
      const internals = (React as any)
        .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
      const slots: any[] = [];
      const pendingEffects: Array<() => void> = [];
      let props = initialProps;
      let result!: TResult;

      const makeDispatcher = () => {
        let idx = 0;
        return {
          useState: (init: any) => {
            const i = idx++;
            if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
            return [
              slots[i],
              (upd: any) => {
                slots[i] = typeof upd === "function" ? upd(slots[i]) : upd;
              },
            ];
          },
          useReducer: (reducer: any, init: any, initArg: any) => {
            const i = idx++;
            if (!(i in slots)) slots[i] = initArg !== undefined ? initArg(init) : init;
            return [
              slots[i],
              (action: any) => {
                slots[i] = reducer(slots[i], action);
              },
            ];
          },
          useRef: (init: any) => {
            const i = idx++;
            if (!(i in slots)) slots[i] = { current: init };
            return slots[i];
          },
          useEffect: (fn: () => any, deps?: any[]) => {
            const i = idx++;
            const prev = slots[i];
            const changed =
              !prev ||
              !deps ||
              !prev.deps ||
              deps.length !== prev.deps.length ||
              deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
            if (changed) {
              pendingEffects.push(() => {
                prev?.cleanup?.();
                const cleanup = fn();
                slots[i] = {
                  deps,
                  cleanup: typeof cleanup === "function" ? cleanup : undefined,
                  isEffect: true,
                };
              });
            }
          },
          useLayoutEffect: () => {},
          useInsertionEffect: () => {},
          useMemo: (fn: () => any, deps?: any[]) => {
            const i = idx++;
            const prev = slots[i];
            const changed =
              !prev ||
              !deps ||
              !prev.deps ||
              deps.length !== prev.deps.length ||
              deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
            if (changed) slots[i] = { val: fn(), deps };
            return slots[i].val;
          },
          useCallback: (fn: any, deps?: any[]) => {
            const i = idx++;
            const prev = slots[i];
            const changed =
              !prev ||
              !deps ||
              !prev.deps ||
              deps.length !== prev.deps.length ||
              deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
            if (changed) slots[i] = { val: fn, deps };
            return slots[i].val;
          },
          useContext: (c: any) => c?._currentValue,
          useImperativeHandle: () => {},
          useDebugValue: () => {},
          useDeferredValue: (v: any) => v,
          useTransition: () => [false, (cb: () => void) => cb()],
          useId: () => ":r-test:",
          useSyncExternalStore: (_sub: any, getSnapshot: () => any) => getSnapshot(),
        };
      };

      const render = (nextProps: TProps = props) => {
        props = nextProps;
        const prevH = internals.H;
        internals.H = makeDispatcher();
        try {
          result = hookFn(props);
        } finally {
          internals.H = prevH;
        }
        while (pendingEffects.length > 0) {
          const fn = pendingEffects.shift()!;
          fn();
        }
        return result;
      };

      return {
        get current() {
          return result;
        },
        act: async (fn?: () => void | Promise<void>) => {
          if (fn) await fn();
          render(props);
          await Promise.resolve();
          await new Promise((r) => setTimeout(r, 0));
          render(props);
        },
        rerender: (nextProps: TProps) => render(nextProps),
        unmount: () => {
          for (const slot of slots) {
            if (slot?.isEffect && typeof slot.cleanup === "function") {
              slot.cleanup();
            }
          }
        },
      };
    }

    function installMockWindowAndStorage() {
      const store = new Map<string, string>();
      const memStorage = {
        get length() {
          return store.size;
        },
        clear: () => store.clear(),
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        removeItem: (k: string) => {
          store.delete(k);
        },
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
      };
      const winListeners = new Map<string, Set<(...args: any[]) => void>>();
      const docListeners = new Map<string, Set<(...args: any[]) => void>>();
      const mockWindow: any = {
        localStorage: memStorage,
        sessionStorage: memStorage,
        scrollTo: vi.fn(),
        location: { href: "http://localhost:3000/logged-in", search: "" },
        addEventListener: (t: string, fn: (...args: any[]) => void) => {
          if (!winListeners.has(t)) winListeners.set(t, new Set());
          winListeners.get(t)!.add(fn);
        },
        removeEventListener: (t: string, fn: (...args: any[]) => void) => {
          winListeners.get(t)?.delete(fn);
        },
        dispatchEvent: (ev: any) => {
          winListeners.get(ev?.type)?.forEach((fn) => fn(ev));
          return true;
        },
      };
      const mockDocument: any = {
        cookie: "",
        visibilityState: "visible",
        addEventListener: (t: string, fn: (...args: any[]) => void) => {
          if (!docListeners.has(t)) docListeners.set(t, new Set());
          docListeners.get(t)!.add(fn);
        },
        removeEventListener: (t: string, fn: (...args: any[]) => void) => {
          docListeners.get(t)?.delete(fn);
        },
        dispatchEvent: (ev: any) => {
          docListeners.get(ev?.type)?.forEach((fn) => fn(ev));
          return true;
        },
      };
      vi.stubGlobal("window", mockWindow);
      vi.stubGlobal("document", mockDocument);
      vi.stubGlobal("localStorage", memStorage);
      vi.stubGlobal("sessionStorage", memStorage);
      return { mockWindow, memStorage };
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("POST /api/campaigns/submit & Edge manageAds.ts allow Adjust resubmission from completed_ads, reset metrics, and delete stale completed_ads row", async () => {
      vi.resetModules();
      const upsertedAdds: Array<Record<string, any>> = [];
      const deletedCompletedFilters: Array<{ col: string; val: string }> = [];
      const evictSpy = vi.fn();
      const invalidateCacheSpy = vi.fn().mockResolvedValue(undefined);

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("advertiser@brand.com"),
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: evictSpy,
        invalidateCachedUserCampaigns: invalidateCacheSpy,
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("../../lib/ads/capacityEstimator", () => ({
        assessAdDeliveryCapacity: vi.fn().mockResolvedValue({ telemetryAvailable: true, allowed: true }),
        toPublicAdCapacityResponse: vi.fn(),
      }));

      const makeChain = (table: string) => {
        const filters: Array<{ col: string; val: string }> = [];
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn((col: string, val: string) => {
            filters.push({ col, val });
            return chain;
          }),
          is: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => {
            if (table === "users") {
              return { data: { ad_account_status: "active", country: "Nigeria" }, error: null };
            }
            if (table === "completed_ads") {
              return { data: { id: "ad-comp-1", user_email: "advertiser@brand.com" }, error: null };
            }
            return { data: null, error: null };
          }),
          upsert: vi.fn(async (row: Record<string, any>) => {
            if (table === "adds") upsertedAdds.push(row);
            return { error: null };
          }),
          insert: vi.fn(async () => ({ error: null })),
          delete: vi.fn(() => {
            const delFilters: Array<{ col: string; val: string }> = [];
            const delChain: any = {
              eq: vi.fn((col: string, val: string) => {
                delFilters.push({ col, val });
                return delChain;
              }),
              then: (resolve: any) => {
                if (table === "completed_ads") {
                  deletedCompletedFilters.push(...delFilters);
                }
                return Promise.resolve({ error: null }).then(resolve);
              },
            };
            return delChain;
          }),
        };
        return chain;
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn((t: string) => makeChain(t)) },
      }));

      const { POST } = await import("../../app/api/campaigns/submit/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/campaigns/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            editingId: "ad-comp-1",
            adData: {
              adType: "business",
              impressions: 200,
              campaignDays: 5,
              adMediaType: "text",
              adContent: "Adjusted offer after fair rating",
              costPerImpression: 76,
              totalCost: 15200,
            },
          }),
        })
      );

      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.adId).toBe("ad-comp-1");
      expect(json.status).toBe("pending_review");
      expect(upsertedAdds).toHaveLength(1);
      expect(upsertedAdds[0]).toMatchObject({
        id: "ad-comp-1",
        status: "pending_review",
        payment_status: "unpaid",
        completed_at: null,
        impression_count: 0,
        daily_impression_count: 0,
        clicks_phone: 0,
        clicks_website: 0,
        clicks_poll: 0,
        poll_total_votes: 0,
        is_rollover: false,
        broadening_stage: 0,
        rollover_started_at: null,
        rollover_notified_at: null,
      });
      expect(deletedCompletedFilters).toEqual([
        { col: "id", val: "ad-comp-1" },
        { col: "user_email", val: "advertiser@brand.com" },
      ]);
      expect(evictSpy).toHaveBeenCalledWith("ad-comp-1");
      expect(invalidateCacheSpy).toHaveBeenCalledWith("advertiser@brand.com");

      // Edge manageAds.ts parity verification
      const edgeManageAdsSrc = readRepoFile("supabase/functions/campaigns-action/manageAds.ts");
      expect(edgeManageAdsSrc).toContain('.from("completed_ads")');
      expect(edgeManageAdsSrc).toContain("wasCompleted");
      expect(edgeManageAdsSrc).toContain("completed_at: null");
      expect(edgeManageAdsSrc).toContain("is_rollover: false");
      expect(edgeManageAdsSrc).toContain("...(isActiveEdit && editingId ? { editing_id: editingId } : {})");
    });

    it("useMyAdsDashboard refreshes & switches to active tab on paayh:payment_verified type=continue_campaign", async () => {
      vi.resetModules();
      const { mockWindow } = installMockWindowAndStorage();

      const clearCacheSpy = vi.fn();
      const fetchCampaignsSpy = vi.fn().mockResolvedValue({
        adsQueue: [],
        adsActive: [{ id: "ad-cont-1", ad_content: "Continued live ad", impressions: 200, impression_count: 0 }],
        reportsMap: {},
        dismissalsMap: {},
      });

      vi.doMock("@/lib/utils/db", () => ({
        default: {
          channel: () => ({
            on: () => ({ subscribe: () => ({}) }),
          }),
          removeChannel: vi.fn().mockResolvedValue(undefined),
        },
      }));
      vi.doMock("@/lib/campaignsClient", () => ({
        fetchUserCampaignsShared: fetchCampaignsSpy,
        clearUserCampaignsCache: clearCacheSpy,
        readUserCampaignsSyncCache: () => null,
        mergeMonotonicAdMetrics: (_prev: any[], inc: any[]) => inc,
      }));
      vi.doMock("@/lib/utils/adShare", () => ({
        shareAdToDeviceOrClipboard: vi.fn(),
      }));
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ balance: 5000, country: "Nigeria" }) }))
      );

      const { useMyAdsDashboard } = await import("../../components/MyAds/useMyAdsDashboard");
      const hook = mountTestHook(
        () => useMyAdsDashboard({ user: { email: "adv@paayh.com" } }),
        undefined
      );
      await hook.act();

      await hook.act(() => {
        hook.current.setActiveTab("completed");
      });
      expect(hook.current.activeTab).toBe("completed");

      clearCacheSpy.mockClear();
      fetchCampaignsSpy.mockClear();

      await hook.act(() => {
        mockWindow.dispatchEvent({
          type: "paayh:payment_verified",
          detail: { reference: "pay_cont_1", data: { type: "continue_campaign", success: true } },
        });
      });

      expect(clearCacheSpy).toHaveBeenCalledWith("adv@paayh.com");
      expect(hook.current.activeTab).toBe("active");
      expect(fetchCampaignsSpy).toHaveBeenCalledWith("adv@paayh.com", true);
      hook.unmount();

      const loggedInSrc = readRepoFile("app/user/logged-in/LoggedInClientContainer.tsx");
      expect(loggedInSrc).toContain('data.type === "continue_campaign"');
    });

    it("useAdFormDraftAndEdit loadAdForEdit restores isBiddingEnabled & converts canonical NGN bid_price to USD, and useNewsComposer hydrates highlight tiers", async () => {
      vi.resetModules();
      const { mockWindow } = installMockWindowAndStorage();

      vi.doMock("next/navigation", () => ({
        useSearchParams: () => new URLSearchParams(),
      }));
      vi.doMock("@/lib/ads/ctaRestrictions", () => import("../ads/ctaRestrictions"));

      let activeAdPayload: any = {
        id: "ad-bid-usd",
        ad_type: "business",
        ad_content: "USD Bidded Campaign",
        impressions: 100,
        campaign_days: 5,
        is_bidded: true,
        bid_price: 1500, // ₦1,500 canonical = $1.00 USD
        cost_per_impression: 1500,
        total_cost: 150000, // ₦150,000 canonical = $100.00 USD
      };

      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).includes("/api/campaigns/details")) {
            return {
              ok: true,
              json: async () => ({
                success: true,
                isDeliveringActive: true,
                originalTotalCost: activeAdPayload.total_cost,
                ad: activeAdPayload,
              }),
            };
          }
          if (String(url).includes("/api/highlights/details")) {
            return {
              ok: true,
              json: async () => ({
                success: true,
                isDeliveringActive: false,
                originalTotalCost: 189062.5,
                highlight: {
                  id: "hl-edit-tier3",
                  title: "Tier 3 Feed Highlight",
                  content: "Retargeting campaign body",
                  highlight_type: "feed",
                  daily_retarget_cap: 3,
                  interest: "Tech",
                  country: "Nigeria",
                  campaign_days: 2,
                  is_bidded: true,
                  bid_price: 210000,
                  total_cost: 420000,
                  image_url: "https://cdn.example.com/hl.jpg",
                },
              }),
            };
          }
          return { ok: true, json: async () => ({}) };
        })
      );

      const { _resetDraftMediaMemoryCacheForTests } = await import("../utils/composerDraftStorage");
      _resetDraftMediaMemoryCacheForTests();

      const { useAdFormDraftAndEdit } = await import("../../components/Ad/useAdFormDraftAndEdit");
      const adHook = mountTestHook(
        (props: { email: string; country: string | null }) =>
          useAdFormDraftAndEdit(props.email, props.country),
        { email: "usd@brand.com", country: "United States" }
      );
      await adHook.act();

      await adHook.act(() => {
        mockWindow.dispatchEvent({ type: "paayh_edit_ad", detail: { adId: "ad-bid-usd" } });
      });

      expect(adHook.current.editingId).toBe("ad-bid-usd");
      expect(adHook.current.isBiddingEnabled).toBe(true);
      expect(adHook.current.bidPrice).toBe(1);
      expect(adHook.current.originalTotalCost).toBe(100);

      // Switching to a non-bidded ad clears stale bidding state
      activeAdPayload = {
        id: "ad-nobid",
        ad_type: "individual",
        ad_content: "Standard Campaign",
        impressions: 100,
        campaign_days: 3,
        is_bidded: false,
        bid_price: null,
        cost_per_impression: 60,
        total_cost: 6000,
      };
      await adHook.act(() => {
        mockWindow.dispatchEvent({ type: "paayh_edit_ad", detail: { adId: "ad-nobid" } });
      });
      expect(adHook.current.isBiddingEnabled).toBe(false);
      expect(adHook.current.bidPrice).toBe(0);
      adHook.unmount();

      // Highlight edit hydration (highlightType, dailyRetargetCap, bidPrice)
      vi.doMock("@/lib/utils/db", () => ({ default: { storage: { from: () => ({}) } } }));
      vi.doMock("@/components/ui/AppleAlert", () => ({ showAppleAlert: vi.fn() }));
      vi.doMock("@/lib/adminHelper", () => ({ isAdminEmail: () => false }));
      vi.doMock("@/lib/campaignsClient", () => ({ clearUserCampaignsCache: vi.fn() }));

      const { useNewsComposer } = await import("../../components/News/useNewsComposer");
      const hlHook = mountTestHook(
        () => useNewsComposer({ user: { email: "adv@news.io", name: "Adv" } }),
        undefined
      );
      await hlHook.act();

      await hlHook.act(() => {
        mockWindow.dispatchEvent({ type: "paayh_edit_news", detail: { newsId: "hl-edit-tier3" } });
      });

      expect(hlHook.current.editingId).toBe("hl-edit-tier3");
      expect(hlHook.current.highlightType).toBe("feed");
      expect(hlHook.current.dailyRetargetCap).toBe(3);
      expect(hlHook.current.isBiddingEnabled).toBe(true);
      expect(hlHook.current.bidPrice).toBe(210000);
      hlHook.unmount();

      // In-app Report Ad modal in AdOptionsMenu (no /help navigation redirect)
      const optionsMenuSrc = readRepoFile("components/ui/AdOptionsMenu.tsx");
      expect(optionsMenuSrc).toContain('role="dialog"');
      expect(optionsMenuSrc).toContain("/api/campaigns/report");
      expect(optionsMenuSrc).not.toContain("window.location.href");
    });
  });
});
