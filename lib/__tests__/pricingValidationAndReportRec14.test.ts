import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  buildCampaignPerformanceReport,
  getOutcomeBucket,
  getPerformanceRating,
} from "@/lib/ads/campaignReport";
import { computeBoostPricingAndPayload } from "@/lib/ads/boostHelpers";
import { convertUsdToNgn, getCanonicalHighlightFloorRateNgn, NGN_PER_USD } from "@/lib/utils/currency";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const MOBILE_ROOT = path.resolve(REPO_ROOT, "..", "Desktop", "xea-mobile");

function readWeb(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function readMobile(relPath: string): string {
  return fs.readFileSync(path.join(MOBILE_ROOT, relPath), "utf8");
}

describe("Recommendation #14 (P1 #6): Pricing/Currency Heuristics, Highlight Validation, Create Parity & Report Grading", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("1. Explicit currency replaces magic-number USD guessing (< 50, < 500, < 2000)", () => {
    it("does NOT multiply small NGN amounts by FX rate for USD-profile users unless currency === 'USD'", async () => {
      const ad = {
        id: "ad-usd-user",
        ad_type: "individual",
        impressions: 1000,
        impression_count: 200,
        cost_per_impression: 105, // $0.07 * 1500
        campaign_days: 5,
      };

      // Small amount (40) with explicit currency: "NGN" -> must be treated as ₦40 (below ₦105 floor), NOT ₦60,000!
      const ngnLowRes = await computeBoostPricingAndPayload({
        ad,
        isHighlight: false,
        userCountry: "United States",
        currency: "NGN",
        addImpressionsNum: 100,
        addDaysNum: 0,
        newCostPerImpression: 40,
      });
      expect(ngnLowRes.error).toMatch(/below category floor/i);

      // Omitted currency defaults safely to NGN (no < 50 guessing!)
      const omittedCurrencyRes = await computeBoostPricingAndPayload({
        ad,
        isHighlight: false,
        userCountry: "United States",
        addImpressionsNum: 100,
        addDaysNum: 0,
        newCostPerImpression: 40,
      });
      expect(omittedCurrencyRes.error).toMatch(/below category floor/i);

      // Explicit currency: "USD" -> 0.10 USD converts cleanly to ₦150 (above ₦105 floor)
      const usdRes = await computeBoostPricingAndPayload({
        ad,
        isHighlight: false,
        userCountry: "United States",
        currency: "USD",
        addImpressionsNum: 100,
        addDaysNum: 0,
        newCostPerImpression: 0.1,
      });
      expect(usdRes.error).toBeUndefined();
      expect(usdRes.effectiveCost).toBe(convertUsdToNgn(0.1));
    });

    it("handles highlight customPriorityBid with explicit currency instead of < 2000 guessing", async () => {
      const hl = {
        id: "hl-usd-user",
        highlight_type: "status",
        campaign_days: 3,
        is_bidded: false,
        bid_price: null,
        boosted_amount: 0,
      };

      // Explicit NGN with customPriorityBid: 1000 (< 2000) must stay ₦1,000, NOT ₦1,500,000!
      const ngnRes = await computeBoostPricingAndPayload({
        ad: hl,
        isHighlight: true,
        userCountry: "United States",
        currency: "NGN",
        addImpressionsNum: 0,
        addDaysNum: 0,
        customPriorityBid: 1000,
      });
      expect(ngnRes.customPriorityBidNgn).toBe(1000);
      expect(ngnRes.totalCost).toBe(1000);

      // Explicit USD with customPriorityBid: 10 must convert to ₦15,000
      const usdRes = await computeBoostPricingAndPayload({
        ad: hl,
        isHighlight: true,
        userCountry: "United States",
        currency: "USD",
        addImpressionsNum: 0,
        addDaysNum: 0,
        customPriorityBid: 10,
      });
      expect(usdRes.customPriorityBidNgn).toBe(10 * NGN_PER_USD);
      expect(usdRes.totalCost).toBe(10 * NGN_PER_USD);
    });

    it("removes magic-number heuristics from Web boost/create/payment & Mobile callers", () => {
      const boostHelpers = readWeb("lib/ads/boostHelpers.ts");
      expect(boostHelpers).not.toMatch(/parsedRequestedRaw < 50\b/);
      expect(boostHelpers).not.toMatch(/< 2000\b/);

      const boostRoute = readWeb("app/api/campaigns/boost/route.ts");
      expect(boostRoute).toContain("currency,");

      const createRoute = readWeb("app/api/campaigns/create/route.ts");
      expect(createRoute).not.toMatch(/rawBid < 500\b/);

      const processPayment = readWeb("lib/payment/processPayment.ts");
      expect(processPayment).not.toMatch(/customPriorityLocal < 2000\b/);
      expect(processPayment).toContain("const advertiserCountry = advertiserRow?.country || null;");
      expect(processPayment).toContain("const hlPricingCountry = hlUserRow?.country || null;");

      const webAdBoostCaller = readWeb("components/MyAds/CampaignBoosterTargetingFields.tsx");
      expect(webAdBoostCaller).toContain('currency: "NGN"');

      const webHlBoostCaller = readWeb("components/MyNews/HighlightBoosterModal.tsx");
      expect(webHlBoostCaller).toContain('currency: "NGN"');
      expect(webHlBoostCaller).toContain("customPriorityBid: boostQuote.customPriorityBidNgn");

      const webHlSubmit = readWeb("components/News/newsSubmitHelper.ts");
      expect(webHlSubmit).toContain('currency: "NGN"');

      if (fs.existsSync(MOBILE_ROOT)) {
        const mobBooster = readMobile("components/campaigns/BoosterModal.tsx");
        expect(mobBooster).toContain('currency: "NGN"');
        expect(mobBooster).toContain("customPriorityBid: hlQuote ? hlQuote.customPriorityBidNgn : 0");
        expect(mobBooster).toContain("const pricingCountry = userCountry || null;");

        const mobManageApi = readMobile("lib/api/campaignsManageApi.ts");
        expect(mobManageApi).not.toContain("getUserCurrency(boostData.country ||");

        const mobMyCampaigns = readMobile("components/campaigns/MyCampaignsTab.tsx");
        expect(mobMyCampaigns).not.toContain("hl.country || userCountry");
        expect(mobMyCampaigns).not.toContain("usdThreshold");

        const mobHlCard = readMobile("components/campaigns/MyCampaignHighlightCard.tsx");
        expect(mobHlCard).not.toContain("item.country || userCountry");
        expect(mobHlCard).not.toContain("usdThreshold");

        const mobAdCard = readMobile("components/campaigns/MyCampaignAdCard.tsx");
        expect(mobAdCard).not.toContain("item.country || userCountry");
        expect(mobAdCard).not.toMatch(/rawCpi < 1\b/);

        const mobActions = readMobile("components/campaigns/useMyCampaignsActions.ts");
        expect(mobActions).not.toContain("item.country || userCountry");
        expect(mobActions).not.toMatch(/rawCpi < 1\b/);

        const mobCreateHl = readMobile("components/campaigns/CreateHighlightTab.tsx");
        expect(mobCreateHl).not.toContain("editingHighlight.country || userCountry");
        expect(mobCreateHl).not.toContain("usdThreshold");
      }
    });

    it("MyHighlightCard and MyNews/page use advertiser userCountry, not target item.country", () => {
      const card = readWeb("components/MyNews/MyHighlightCard.tsx");
      expect(card).toContain("const pricingCountry = userCountry || null;");
      expect(card).not.toContain("getCanonicalHighlightFloorRateNgn(item.country");
      const page = readWeb("components/MyNews/page.tsx");
      expect(page.match(/userCountry=\{userCountry\}/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    });
  });

  describe("2. POST /api/highlights/submit validates canonical floors & computes total_cost (create & edit)", () => {
    function setupHighlightSubmitMocks(opts: {
      email?: string;
      userCountry?: string | null;
      activeHl?: any;
      draftHl?: any;
    }) {
      const insertedNews: any[] = [];
      const updatedNews: any[] = [];

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue(opts.email || "user@example.com"),
        isAdminEmail: vi.fn().mockImplementation((e: string) => e === "admin@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
        invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn().mockResolvedValue("uid-1"),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/security/consentLog", () => ({
        recordUserConsent: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/ads/queueLimits", () => ({
        evaluateCampaignQueueLimits: vi.fn().mockReturnValue({
          canSubmitNew: true,
          approvedUnpaidCount: 0,
          inReviewCount: 0,
        }),
      }));

      const makeChain = (table: string) => {
        const chain: any = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          maybeSingle: vi.fn().mockImplementation(async () => {
            if (table === "users") {
              return {
                data: {
                  id: "uid-1",
                  country: opts.userCountry ?? "Nigeria",
                  ad_account_status: "active",
                },
                error: null,
              };
            }
            if (table === "newsactive") return { data: opts.activeHl ?? null, error: null };
            if (table === "news") return { data: opts.draftHl ?? null, error: null };
            return { data: null, error: null };
          }),
          insert: vi.fn().mockImplementation((rows: any) => {
            const arr = Array.isArray(rows) ? rows : [rows];
            if (table === "news") insertedNews.push(...arr);
            return {
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: { id: "hl-new-1" }, error: null }),
              }),
              then: (resolve: any) => resolve({ data: arr, error: null }),
            };
          }),
          update: vi.fn().mockImplementation((payload: any) => {
            if (table === "news") updatedNews.push(payload);
            return {
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
                then: (resolve: any) => resolve({ error: null }),
              }),
            };
          }),
          delete: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: null }),
              then: (resolve: any) => resolve({ error: null }),
            }),
          }),
        };
        return chain;
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn((table: string) => makeChain(table)) },
      }));

      return { insertedNews, updatedNews };
    }

    it("rejects below-floor bid_price using canonical advertiser country rate (USD user targeting Nigeria)", async () => {
      setupHighlightSubmitMocks({ userCountry: "United States" });
      const { POST } = await import("@/app/api/highlights/submit/route");

      // USD status floor is $3 = ₦4,500; sending ₦1,500 must be rejected with 400!
      const res = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            highlightData: {
              title: "Launch",
              content: "Hello",
              image_url: "https://cdn.paayh.com/news/hl.jpg",
              country: "Nigeria", // target country must NOT lower floor!
              highlight_type: "status",
              campaign_days: 3,
              is_bidded: true,
              bid_price: 1500,
              currency: "NGN",
            },
          }),
        })
      );

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("4500");
    });

    it("computes canonical feed retarget total_cost on create and preserves boosted_amount on edit", async () => {
      const { insertedNews, updatedNews } = setupHighlightSubmitMocks({
        userCountry: "Nigeria",
        activeHl: {
          id: "hl-active-1",
          user_email: "user@example.com",
          campaign_days: 2,
          highlight_type: "feed",
          daily_retarget_cap: 1,
          is_bidded: false,
          bid_price: null,
          total_cost: 50000,
          boosted_amount: 12000,
        },
        draftHl: null,
      });
      const { POST } = await import("@/app/api/highlights/submit/route");

      // Create: feed highlight, 2x retarget cap = 25000 * 2.75 = 68,750/day * 2 days = 137,500
      const createRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            highlightData: {
              title: "Feed Highlight",
              content: "Body",
              image_url: "https://cdn.paayh.com/news/feed.jpg",
              highlight_type: "feed",
              daily_retarget_cap: 2,
              campaign_days: 2,
              currency: "NGN",
            },
          }),
        })
      );
      expect(createRes.status).toBe(200);
      expect(insertedNews[0].total_cost).toBe(137500);
      expect(insertedNews[0].highlight_type).toBe("feed");
      expect(insertedNews[0].daily_retarget_cap).toBe(2);

      // Edit active highlight: must preserve boosted_amount (12000) and compute canonical total_cost (25000 * 3 = 75000)
      const editRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            editingId: "hl-active-1",
            highlightData: {
              title: "Updated Feed Highlight",
              content: "Body",
              image_url: "https://cdn.paayh.com/news/feed2.jpg",
              highlight_type: "feed",
              daily_retarget_cap: 1,
              campaign_days: 3,
              currency: "NGN",
            },
          }),
        })
      );
      expect(editRes.status).toBe(200);
      const editRow = insertedNews[insertedNews.length - 1];
      expect(editRow.total_cost).toBe(75000);
      expect(editRow.boosted_amount).toBe(12000);
      expect(updatedNews.length).toBe(0);
    });

    it("stores zero total_cost and zero bid_price for admin highlight posts", async () => {
      const { insertedNews } = setupHighlightSubmitMocks({
        email: "admin@paayh.com",
        userCountry: "United States",
      });
      const { POST } = await import("@/app/api/highlights/submit/route");

      const res = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            highlightData: {
              title: "Admin Announcement",
              content: "Info",
              image_url: "https://cdn.paayh.com/news/admin.jpg",
              highlight_type: "feed",
              daily_retarget_cap: 3,
              campaign_days: 5,
            },
          }),
        })
      );
      expect(res.status).toBe(200);
      expect(insertedNews[0].total_cost).toBe(0);
      expect(insertedNews[0].bid_price).toBe(0);
      expect(insertedNews[0].is_admin_post).toBe(true);
    });
  });

  describe("3. POST /api/campaigns/create highlight_type & daily_retarget_cap parity", () => {
    function setupCreateMocks(userCountry = "United States") {
      const queuedJobs: any[] = [];
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("creator@example.com"),
      }));
      vi.doMock("@/lib/adminHelper", () => ({
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/queue", () => ({
        campaignsQueue: {
          add: vi.fn(async (_name: string, data: any) => {
            queuedJobs.push(data);
            return { id: "job-1" };
          }),
        },
      }));
      vi.doMock("@/lib/ads/queueLimits", () => ({
        evaluateCampaignQueueLimits: vi.fn().mockReturnValue({ canSubmitNew: true }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn().mockResolvedValue(1) },
        isRedisReady: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn().mockResolvedValue({
              data: table === "users" ? { ad_account_status: "active", country: userCountry, mutuals: [] } : null,
              error: null,
            }),
          })),
        },
      }));
      return { queuedJobs };
    }

    it("rejects invalid highlight_type, clamps daily_retarget_cap 1..3 for feed (1 for status), and uses explicit currency", async () => {
      const { queuedJobs } = setupCreateMocks("United States");
      const { POST } = await import("@/app/api/campaigns/create/route");

      // Invalid highlight_type -> 400
      const badRes = await POST(
        new NextRequest("http://localhost/api/campaigns/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "highlight",
            payload: { title: "T", content: "C", highlight_type: "banner" },
          }),
        })
      );
      expect(badRes.status).toBe(400);

      // Feed highlight with daily_retarget_cap: 9 (clamped to 3) and explicit NGN small bid (300 -> must NOT convert to 450,000!)
      const feedFloor = getCanonicalHighlightFloorRateNgn("United States", "feed"); // 112,500
      const expected3x = Number((Number((feedFloor * 2.75).toFixed(2)) * 2.75).toFixed(2));
      const feedRes = await POST(
        new NextRequest("http://localhost/api/campaigns/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "highlight",
            payload: {
              title: "Feed HL",
              content: "Body",
              highlight_type: "feed",
              daily_retarget_cap: 9,
              campaign_days: 2,
              bid_price: 300,
              currency: "NGN",
            },
          }),
        })
      );
      expect(feedRes.status).toBe(200);
      expect(queuedJobs[0].payload.highlight_type).toBe("feed");
      expect(queuedJobs[0].payload.daily_retarget_cap).toBe(3);
      expect(queuedJobs[0].payload.is_bidded).toBe(false);
      expect(queuedJobs[0].payload.bid_price).toBe(0);
      expect(queuedJobs[0].payload.total_cost).toBe(Number((expected3x * 2).toFixed(2)));

      // Status highlight forces daily_retarget_cap: 1 even if 3 is passed; explicit USD bid of 10 -> 15,000/day
      const statusRes = await POST(
        new NextRequest("http://localhost/api/campaigns/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "highlight",
            payload: {
              title: "Status HL",
              content: "Body",
              highlight_type: "status",
              daily_retarget_cap: 3,
              campaign_days: 2,
              bid_price: 10,
              currency: "USD",
            },
          }),
        })
      );
      expect(statusRes.status).toBe(200);
      expect(queuedJobs[1].payload.highlight_type).toBe("status");
      expect(queuedJobs[1].payload.daily_retarget_cap).toBe(1);
      expect(queuedJobs[1].payload.bid_price).toBe(15000);
      expect(queuedJobs[1].payload.total_cost).toBe(30000);
    });
  });

  describe("4. campaignReport.ts engagement-aware grading (Web & Mobile parity)", () => {
    it("does NOT grade 10,000 views / 0 clicks CTA campaign as Excellent", () => {
      const zeroClickReport = buildCampaignPerformanceReport({
        impressions: 10000,
        impression_count: 10000,
        ad_action_buttons: ["website"],
        action_website: "https://example.com",
        clicks_website: 0,
      });
      expect(zeroClickReport.successPercentage).toBe(100);
      expect(zeroClickReport.ctrPercent).toBe(0);
      expect(zeroClickReport.rating).toBe("Fair");
      expect(zeroClickReport.bucket).toBe("other");
      expect(zeroClickReport.isSuccessful).toBe(false);
      expect(zeroClickReport.adviceText).toContain("0 clicks");
    });

    it("tiers delivery+CTR cleanly: <0.2% Good, <1.0% Very Good, >=1.0% Excellent", () => {
      expect(
        getPerformanceRating(100, { hasCtas: true, attentionsReached: 10000, totalClicks: 0 })
      ).toBe("Fair");
      expect(
        getPerformanceRating(100, { hasCtas: true, attentionsReached: 10000, totalClicks: 10 })
      ).toBe("Good");
      expect(
        getPerformanceRating(100, { hasCtas: true, attentionsReached: 10000, totalClicks: 50 })
      ).toBe("Very Good");
      expect(
        getPerformanceRating(100, { hasCtas: true, attentionsReached: 10000, totalClicks: 150 })
      ).toBe("Excellent");
      expect(
        getOutcomeBucket(100, { hasCtas: true, attentionsReached: 10000, totalClicks: 0 })
      ).toBe("other");
      expect(
        getOutcomeBucket(100, { hasCtas: true, attentionsReached: 10000, totalClicks: 150 })
      ).toBe("successful");
    });

    it("keeps awareness-only ads (no CTAs configured) graded on delivery fill", () => {
      const awareness = buildCampaignPerformanceReport({
        impressions: 1000,
        impression_count: 900,
      });
      expect(awareness.rating).toBe("Excellent");
      expect(awareness.bucket).toBe("successful");
    });
  });

  describe("5. action_read_more verification (no non-existent column on addsactive)", () => {
    it("omits action_read_more from both Web AD_SELECT_FIELDS and Edge EDGE_AD_SELECT_FIELDS", () => {
      const feedAds = readWeb("supabase/functions/campaigns-action/feedAds.ts");
      const edgeSelectMatch = feedAds.match(/const EDGE_AD_SELECT_FIELDS\s*=\s*"([^"]+)"/);
      expect(edgeSelectMatch).not.toBeNull();
      expect(edgeSelectMatch![1]).not.toContain("action_read_more");

      const feedCaches = readWeb("lib/feed/feedCaches.ts");
      expect(feedCaches).not.toContain("action_read_more");
    });
  });

  describe("6. Review round fixes: initialize, walletPayActivations, useNewsComposer, Publish modals, MyAdCard, Edge manageHighlights & Mobile submitHighlight", () => {
    it("evaluateHighlightWalletCost uses explicit currency instead of usdThreshold (< 500 / < 2000)", async () => {
      const { evaluateHighlightWalletCost } = await import("@/lib/payment/walletPayActivations");

      // USD-profile user passing explicit NGN small bid (400 < 500) -> treated as NGN, clamped to ₦4,500 floor (NOT ₦600,000!)
      const ngnSmallRes = evaluateHighlightWalletCost({
        campaignDays: 1,
        highlightType: "status",
        dailyRetargetCap: 1,
        isBidded: true,
        bidPrice: 400,
        currency: "NGN",
        amountNum: 4500,
        userCountry: "United States",
        isAdmin: false,
      });
      expect(ngnSmallRes.ok).toBe(true);
      if (ngnSmallRes.ok) {
        expect(ngnSmallRes.dailyRateNgn).toBe(4500);
        expect(ngnSmallRes.expectedCost).toBe(4500);
      }

      // Omitted currency also defaults safely to NGN (no < 500 guessing)
      const omittedRes = evaluateHighlightWalletCost({
        campaignDays: 1,
        highlightType: "status",
        dailyRetargetCap: 1,
        isBidded: true,
        bidPrice: 400,
        amountNum: 4500,
        userCountry: "United States",
        isAdmin: false,
      });
      expect(omittedRes.ok).toBe(true);
      if (omittedRes.ok) {
        expect(omittedRes.dailyRateNgn).toBe(4500);
      }

      // Explicit currency: "USD" converts 10 USD -> ₦15,000
      const usdRes = evaluateHighlightWalletCost({
        campaignDays: 2,
        highlightType: "status",
        dailyRetargetCap: 1,
        isBidded: true,
        bidPrice: 10,
        currency: "USD",
        amountNum: 30000,
        userCountry: "United States",
        isAdmin: false,
      });
      expect(usdRes.ok).toBe(true);
      if (usdRes.ok) {
        expect(usdRes.dailyRateNgn).toBe(15000);
        expect(usdRes.expectedCost).toBe(30000);
      }
    });

    it("removes remaining usdThreshold heuristics and target-country pricing fallbacks across Web, Edge & Mobile", () => {
      const initRoute = readWeb("app/api/payments/initialize/route.ts");
      expect(initRoute).not.toContain("usdThreshold");
      expect(initRoute).toContain('explicitCurrency === "USD"');

      const walletPayRoute = readWeb("app/api/payments/wallet-pay/route.ts");
      expect(walletPayRoute).toContain("currency: metadata?.currency ?? body?.currency");
      expect(walletPayRoute).toContain('currency: "NGN"');

      const newsComposer = readWeb("components/News/useNewsComposer.ts");
      expect(newsComposer).not.toContain("usdThreshold");
      expect(newsComposer).not.toContain("|| hl.country");

      const pubHlModal = readWeb("components/MyNews/PublishHighlightPaymentModal.tsx");
      expect(pubHlModal).not.toContain("userCountry || hl.country");
      expect(pubHlModal).not.toContain("userCountry || item.country");

      const myAdCard = readWeb("components/MyAds/MyAdCard.tsx");
      expect(myAdCard).toContain("const pricingCountry = userCountry || null;");
      expect(myAdCard).not.toMatch(/formatCurrency\([^)]*ad\.country/);

      const specsDrawer = readWeb("components/MyAds/CampaignSpecsDrawer.tsx");
      expect(specsDrawer).toContain("const pricingCountry = userCountry || null;");
      expect(specsDrawer).not.toMatch(/formatCurrency\([^)]*ad\.country/);

      const pubAdModal = readWeb("components/MyAds/PublishAdPaymentModal.tsx");
      expect(pubAdModal).toContain("const pricingCountry = userCountry || null;");
      expect(pubAdModal).not.toMatch(/formatCurrency\([^)]*ad\.country/);

      const processPayment = readWeb("lib/payment/processPayment.ts");
      expect(processPayment).toContain('explicitAdCurrency === "USD"');
      expect(processPayment).toContain('explicitHlRateCurrency === "USD"');

      const edgeManageHl = readWeb("supabase/functions/campaigns-action/manageHighlights.ts");
      expect(edgeManageHl).toContain("preservedBoostedAmount");
      expect(edgeManageHl).toContain("boosted_amount: preservedBoostedAmount");
      expect(edgeManageHl).toContain("Invalid highlight bid price.");
      expect(edgeManageHl).toContain("Highlight bid rate cannot be below floor rate");

      const edgePayVal = readWeb("supabase/functions/_shared/paymentValidation.ts");
      expect(edgePayVal).toContain('explicitAdCurrency === "USD"');

      if (fs.existsSync(MOBILE_ROOT)) {
        const mobCampaignsApi = readMobile("lib/api/campaignsApi.ts");
        expect(mobCampaignsApi).not.toContain("highlightData.currencyCountry || highlightData.country");
        expect(mobCampaignsApi).not.toContain("getHighlightDailyFloorRateLocal(highlightType, highlightData.country)");
        expect(mobCampaignsApi).not.toContain("adData.currencyCountry || adData.country");
        expect(mobCampaignsApi).not.toContain("getLocalizedAdFloorRate(adType, adData.country)");

        const mobCreateHl = readMobile("components/campaigns/CreateHighlightTab.tsx");
        expect(mobCreateHl).not.toContain("currencyCountry: userCountry || country || null");

        const mobCreateAd = readMobile("components/campaigns/CreateAdTab.tsx");
        expect(mobCreateAd).not.toContain("currencyCountry: userCountry || country || null");

        const mobMyCampaigns = readMobile("components/campaigns/MyCampaignsTab.tsx");
        expect(mobMyCampaigns).not.toContain("const publishCountry = data.country || userCountry;");
      }
    });
  });
});
