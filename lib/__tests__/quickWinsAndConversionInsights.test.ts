import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  buildAdActionHref,
  buildAdInquiryMessage,
  buildAdSharePayload,
  buildCleanAdSnippet,
  resolvePollInquiryContext,
} from "../utils/adShare";
import {
  buildCampaignPerformanceReport,
  buildInsightArchivalRecord,
} from "../ads/campaignReport";
import { buildCampaignInsightsRollup } from "../ads/campaignInsightsRollup";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

describe("Quick win bundle & conversion insights", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("1. Cleaner snippet & poll-choice tailoring", () => {
    it("strips inline URLs, markdown prefixes, outer quotes, and avoids mid-word chopping", () => {
      expect(
        buildCleanAdSnippet(
          '• "Check out https://example.com/sale   huge weekend solar inverter discount in Lagos today!"',
          46
        )
      ).toBe("Check out huge weekend solar inverter...");

      expect(buildCleanAdSnippet("https://only-a-url.example/path", 70)).toBe("");
      expect(buildCleanAdSnippet("   ", 70)).toBe("");
      expect(buildCleanAdSnippet(null, 70)).toBe("");
      expect(buildCleanAdSnippet('"Fast repair service"', 70)).toBe("Fast repair service");
      expect(
        buildCleanAdSnippet("## **Big Sale** today\n- Free quote (https://example.com/q)", 70)
      ).toBe("Big Sale today Free quote");

      // Balanced nested parentheses/brackets around URLs and markdown links
      expect(
        buildCleanAdSnippet("Check out (https://en.wikipedia.org/wiki/Foo_(bar)) today!", 100)
      ).toBe("Check out today!");
      expect(
        buildCleanAdSnippet("See (https://en.wikipedia.org/wiki/A_(b)_(c)) now", 100)
      ).toBe("See now");
      expect(
        buildCleanAdSnippet("See (https://en.wikipedia.org/wiki/A_(b_(c))) now", 100)
      ).toBe("See now");
      expect(
        buildCleanAdSnippet("See [https://example.com/a_[b]] now", 100)
      ).toBe("See now");
      expect(
        buildCleanAdSnippet("See [https://example.com/Foo_(bar)] now", 100)
      ).toBe("See now");
      expect(
        buildCleanAdSnippet("Check (https://en.wikipedia.org/wiki/Foo_(bar)) and (20% off)", 100)
      ).toBe("Check and (20% off)");
      expect(
        buildCleanAdSnippet("(https://en.wikipedia.org/wiki/Foo_(bar))", 70)
      ).toBe("");
      expect(
        buildCleanAdSnippet("[Read more](https://en.wikipedia.org/wiki/Foo_(bar)) today", 100)
      ).toBe("Read more today");
      expect(
        buildCleanAdSnippet("Offer [VIP] (https://example.com/a_(b)) today", 100)
      ).toBe("Offer [VIP] today");
      expect(
        buildCleanAdSnippet("Info (https://example.com/sale and more)", 100)
      ).toBe("Info ( and more)");
      expect(
        buildCleanAdSnippet("[https://a.example](https://b.example)", 100)
      ).toBe("");
      expect(
        buildCleanAdSnippet("Visit ( https://en.wikipedia.org/wiki/Foo_(bar) ) soon", 100)
      ).toBe("Visit soon");
      // Poll option holding only a nested-paren wrapped URL must resolve to empty -> null
      expect(
        resolvePollInquiryContext({
          poll_question: "Which plan suits you best?",
          poll_options: ["(https://en.wikipedia.org/wiki/Foo_(bar))", "Pro Plan"],
          user_poll_vote: 0,
        })
      ).toBeNull();
    });

    it("tailors inquiry copy ONLY when poll intent is unmistakable and option is affirmative/specific", () => {
      expect(
        resolvePollInquiryContext({
          poll_question: "What is your budget?",
          poll_options: ["₦50k - ₦100k", "₦100k+", "Just browsing"],
          user_poll_vote: 0,
        })?.intent
      ).toBe("pricing");

      expect(
        resolvePollInquiryContext({
          poll_question: "When would you like to start?",
          poll_options: ["This week", "Next month", "Not sure"],
          user_poll_vote: 0,
        })?.intent
      ).toBe("timing");

      expect(
        resolvePollInquiryContext({
          poll_question: "Which city should we deliver to?",
          poll_options: ["Abuja", "Lagos"],
          user_poll_vote: 0,
        })?.intent
      ).toBe("location");

      expect(
        resolvePollInquiryContext({
          poll_question: "Which plan suits you best?",
          poll_options: ["Starter Plan", "Pro Plan"],
          user_poll_vote: 1,
        })?.intent
      ).toBe("preference");

      // Falls back to null (generic copy) on ambiguous, negative, bare yes/no, attribution, or unvoted polls
      expect(
        resolvePollInquiryContext({
          poll_question: "What is your budget?",
          poll_options: ["₦50k", "Just browsing"],
          user_poll_vote: 1,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Do you want free delivery?",
          poll_options: ["Yes", "No"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Do you want free delivery?",
          poll_options: ["Yes", "No"],
          user_poll_vote: 1,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Where did you hear about us?",
          poll_options: ["Instagram", "Friend"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "How much time do you spend commuting?",
          poll_options: ["30 mins", "1 hour"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Do you agree with this?",
          poll_options: ["Strongly agree", "Disagree"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Which option?",
          poll_options: ["Option A", "Option B"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "",
          poll_options: ["Abuja", "Lagos"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Which city?",
          poll_options: ["Abuja", "Lagos"],
          user_poll_vote: null,
        })
      ).toBeNull();
      // Extended exclusions: non-committal phrases, survey/rating/competitor/past-tense questions, unknown objects
      expect(
        resolvePollInquiryContext({
          poll_question: "Which city should we deliver to?",
          poll_options: ["Abuja", "None of the above"],
          user_poll_vote: 1,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Which pricing tier fits you?",
          poll_options: ["Pro", "No preference"],
          user_poll_vote: 1,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Which option?",
          poll_options: ["Option 6", "Choice A"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "How would you rate our service?",
          poll_options: ["5 stars", "1 star"],
          user_poll_vote: 1,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Which brand do you currently use?",
          poll_options: ["Brand X", "Brand Y"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Do you like our service?",
          poll_options: ["Love it", "Needs work"],
          user_poll_vote: 1,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "When did you last buy shoes?",
          poll_options: ["Last year", "Last week"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "How often do you buy a product?",
          poll_options: ["Daily", "Weekly"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "What is your favorite color?",
          poll_options: ["Blue", "Green"],
          user_poll_vote: 0,
        })
      ).toBeNull();
      expect(
        resolvePollInquiryContext({
          poll_question: "Which city should we deliver to?",
          poll_options: [{ label: "Abuja" }, { label: "Lagos" }],
          user_poll_vote: 0,
        })?.selectedOption
      ).toBe("Abuja");
      expect(
        resolvePollInquiryContext({
          poll_question: "Which city should we deliver to?",
          poll_options: [{ bad: 1 }, { bad: 2 }],
          user_poll_vote: 0,
        })
      ).toBeNull();
    });

    it("includes tailored poll follow-up in WhatsApp inquiry when intent is clear and generic otherwise", () => {
      const tailoredMsg = buildAdInquiryMessage(
        {
          id: "ad-poll-1",
          product_name: "Solar Home Kit",
          poll_question: "What is your budget range?",
          poll_options: ["₦200k", "₦500k", "None"],
          user_poll_vote: 1,
        },
        "https://paayh.com"
      );
      expect(tailoredMsg).toContain("on Paayh");
      expect(tailoredMsg).toContain('My poll choice: "₦500k"');
      expect(tailoredMsg).toContain("pricing details");

      const genericMsg = buildAdInquiryMessage(
        {
          id: "ad-poll-1",
          product_name: "Solar Home Kit",
          poll_question: "Do you need solar?",
          poll_options: ["Yes", "No"],
          user_poll_vote: 0,
        },
        "https://paayh.com"
      );
      expect(genericMsg).toContain("I'm interested in your ad on Paayh");
      expect(genericMsg).not.toContain("My poll choice:");

      const waHref = buildAdActionHref("action_whatsapp", "+2348012345678", {
        id: "ad-poll-1",
        product_name: "Solar Home Kit",
        poll_question: "Which package fits you?",
        poll_options: ["Home", "Office"],
        user_poll_vote: 1,
      });
      expect(decodeURIComponent(waHref)).toContain('My poll choice: "Office"');

      const sharePayload = buildAdSharePayload(
        { id: "ad-s1", ad_content: "Visit https://spam.example Great home cleaning service!" },
        "https://paayh.com"
      );
      expect(sharePayload.text).not.toContain("https://spam.example");
      expect(sharePayload.text).toContain("Great home cleaning service!");
    });
  });

  describe("2. Conversion metrics in campaignReport.ts & Admin rollup", () => {
    it("surfaces bookmark_count, pitch_request_count, and fraud_intercepted_count in report & archival record", () => {
      const report = buildCampaignPerformanceReport({
        impressions: 1000,
        impression_count: 900,
        ad_action_buttons: ["whatsapp"],
        action_whatsapp: "+2348012345678",
        clicks_whatsapp: 40,
        bookmark_count: 18,
        pitch_request_count: 5,
        fraud_intercepted_count: 3,
        inquiry_bought_count: 4,
        inquiry_talking_count: 7,
        inquiry_not_yet_count: 2,
      });

      expect(report.bookmarkCount).toBe(18);
      expect(report.pitchRequestCount).toBe(5);
      expect(report.fraudInterceptedCount).toBe(3);
      expect(report.inquiryBoughtCount).toBe(4);
      expect(report.inquiryTalkingCount).toBe(7);
      expect(report.inquiryNotYetCount).toBe(2);
      expect(report.summaryText).toContain("18 bookmarks");
      expect(report.summaryText).toContain("5 pitch requests");
      expect(report.summaryText).toContain("3 blocked");

      const archived = buildInsightArchivalRecord(
        {
          id: "ad-conv-1",
          impressions: 500,
          impression_count: 400,
          raw_payload: {
            bookmark_count: 9,
            pitch_request_count: 2,
            fraud_intercepted_count: 1,
            inquiry_bought_count: 1,
            inquiry_talking_count: 3,
            inquiry_not_yet_count: 0,
          },
        },
        "expired_exit"
      );
      expect(archived.bookmark_count).toBe(9);
      expect(archived.pitch_request_count).toBe(2);
      expect(archived.fraud_intercepted_count).toBe(1);
      expect(archived.inquiry_bought_count).toBe(1);
      expect(archived.inquiry_talking_count).toBe(3);
      expect(archived.inquiry_not_yet_count).toBe(0);
    });

    it("computes category, country, and CTA rollups accurately and handles empty input", () => {
      const empty = buildCampaignInsightsRollup([]);
      expect(empty.sampleSize).toBe(0);
      expect(empty.byCategory).toEqual([]);
      expect(empty.byCountry).toEqual([]);
      expect(empty.byCta).toEqual([]);

      const rollup = buildCampaignInsightsRollup([
        {
          ad_type: "business",
          country: "Nigeria",
          impressions: 1000,
          impression_count: 800,
          ad_action_buttons: ["whatsapp", "website"],
          action_whatsapp: "+234801",
          action_website: "https://a.example",
          clicks_whatsapp: 20,
          clicks_website: 60,
          bookmark_count: 10,
          pitch_request_count: 3,
          fraud_intercepted_count: 2,
          inquiry_bought_count: 2,
        },
        {
          ad_type: "business",
          country: "Ghana",
          impressions: 500,
          impression_count: 500,
          ad_action_buttons: ["whatsapp"],
          action_whatsapp: "+233201",
          clicks_whatsapp: 30,
          bookmark_count: 4,
          pitch_request_count: 1,
          fraud_intercepted_count: 0,
          inquiry_talking_count: 5,
        },
      ]);

      expect(rollup.totals.campaigns).toBe(2);
      expect(rollup.totals.totalBookmarks).toBe(14);
      expect(rollup.totals.totalPitchRequests).toBe(4);
      expect(rollup.totals.totalFraudIntercepted).toBe(2);
      expect(rollup.totals.inquiryBought).toBe(2);
      expect(rollup.totals.inquiryTalking).toBe(5);
      expect(rollup.totals.avgSuccessPct).toBe(90);
      expect(rollup.byCategory[0]?.label).toBe("Business");
      expect(rollup.byCategory[0]?.campaigns).toBe(2);
      expect(rollup.byCountry).toHaveLength(2);
      expect(rollup.byCta[0]?.key).toBe("website");
      expect(rollup.byCta[0]?.clicks).toBe(60);
      expect(rollup.byCta[1]?.key).toBe("whatsapp");
      expect(rollup.byCta[1]?.clicks).toBe(50);
    });
  });

  describe("3. /api/campaigns/inquiry-outcome & /api/admin/campaign-insights fallback", () => {
    it("validates auth, UUID, outcome enum, and returns atomic RPC result", async () => {
      const VALID_UUID = "11111111-1111-4111-8111-111111111111";
      let authEmail: string | null = null;
      const rpcMock = vi.fn().mockResolvedValue({
        data: { success: true, outcome: "talking", changed: true },
        error: null,
      });
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => authEmail),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcMock },
      }));

      const { POST } = await import("../../app/api/campaigns/inquiry-outcome/route");

      const unauth = await POST(
        new NextRequest("https://paayh.com/api/campaigns/inquiry-outcome", {
          method: "POST",
          body: JSON.stringify({ adId: VALID_UUID, channel: "whatsapp", outcome: "talking" }),
        })
      );
      expect(unauth.status).toBe(401);

      authEmail = "viewer@test.com";
      const badUuid = await POST(
        new NextRequest("https://paayh.com/api/campaigns/inquiry-outcome", {
          method: "POST",
          body: JSON.stringify({ adId: "bad-id", channel: "whatsapp", outcome: "talking" }),
        })
      );
      expect(badUuid.status).toBe(400);

      const badOutcome = await POST(
        new NextRequest("https://paayh.com/api/campaigns/inquiry-outcome", {
          method: "POST",
          body: JSON.stringify({ adId: VALID_UUID, channel: "whatsapp", outcome: "invalid" }),
        })
      );
      expect(badOutcome.status).toBe(400);

      const ok = await POST(
        new NextRequest("https://paayh.com/api/campaigns/inquiry-outcome", {
          method: "POST",
          body: JSON.stringify({ adId: VALID_UUID, channel: "action_whatsapp", outcome: "talking" }),
        })
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true, outcome: "talking", changed: true });
      expect(rpcMock).toHaveBeenCalledWith("record_ad_inquiry_outcome_atomic", {
        p_user_email: "viewer@test.com",
        p_ad_id: VALID_UUID,
        p_channel: "whatsapp",
        p_outcome: "talking",
      });
    });

    it("falls back cleanly to legacy columns when new insight columns are not yet migrated", async () => {
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn().mockResolvedValue({ email: "admin@paayh.com" }),
      }));
      const selectCalls: string[] = [];
      const mockDb = {
        from: vi.fn((table: string) => {
          let lastCols = "";
          const c: any = {
            select: vi.fn((cols?: string, opts?: { head?: boolean }) => {
              if (opts?.head) return Promise.resolve({ count: 1, error: null });
              lastCols = String(cols || "");
              selectCalls.push(lastCols);
              return c;
            }),
            eq: vi.fn(() => c),
            maybeSingle: vi.fn(async () =>
              table === "admin_roles" ? { data: null, error: null } : { data: null, error: null }
            ),
            order: vi.fn(() => c),
            range: vi.fn(async () => {
              if (lastCols.includes("inquiry_bought_count")) {
                return {
                  data: null,
                  error: { code: "42703", message: "column inquiry_bought_count does not exist" },
                };
              }
              return {
                data: [
                  {
                    id: "11111111-1111-4111-8111-111111111111",
                    ad_type: "business",
                    country: "Nigeria",
                    impressions: 1000,
                    impression_count: 800,
                  },
                ],
                count: 1,
                error: null,
              };
            }),
          };
          return c;
        }),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));

      const { GET } = await import("../../app/api/admin/campaign-insights/route");
      const res = await GET(
        new NextRequest("https://paayh.com/api/admin/campaign-insights?bucket=successful")
      );
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.data).toHaveLength(1);
      expect(json.summaryRollup?.totals?.campaigns).toBe(1);
      expect(selectCalls.some((s) => s.includes("inquiry_bought_count"))).toBe(true);
      expect(selectCalls.some((s) => !s.includes("inquiry_bought_count"))).toBe(true);
      expect(selectCalls.every((s) => !s.includes("total_clicks"))).toBe(true);
      expect(selectCalls.some((s) => s.includes("action_whatsapp") && s.includes("poll_options"))).toBe(true);
      expect(selectCalls.filter((s) => !s.includes("inquiry_bought_count")).every((s) => !s.includes("boosted_amount") && !s.includes("clicks_share"))).toBe(true);
    });
  });

  describe("4. Guardrails & post-Earned prompt wiring", () => {
    it("wires post-Earned prompt cleanly with zero inline CSS, zero .ilike(, and hardened SQL migration", () => {
      const stagesSrc = readRepoFile("components/ui/ad-card/AdInteractionStagesView.tsx");
      const actionBarSrc = readRepoFile("components/ui/AdCardActionBar.tsx");
      const modalBarSrc = readRepoFile("components/ui/ad-card/AdModalBottomBar.tsx");
      const promptSrc = readRepoFile("components/ui/ad-card/AdInquiryOutcomePrompt.tsx");
      const rollupSrc = readRepoFile("components/AdminDashboardClient/AdminCampaignInsightsRollup.tsx");
      const insightsRouteSrc = readRepoFile("app/api/admin/campaign-insights/route.ts");
      const inquiryRouteSrc = readRepoFile("app/api/campaigns/inquiry-outcome/route.ts");
      const migrationSrc = readRepoFile(
        "supabase/migrations/20261227100000_campaign_insights_conversion_metrics.sql"
      );

      expect(stagesSrc).toContain("Liked it? Bookmark or act now.");
      expect(actionBarSrc).toContain("Liked it? Bookmark or act now.");
      expect(modalBarSrc).toContain("Liked it? Bookmark or act now.");
      expect(modalBarSrc).toContain("Liked it? Act now.");

      const interactionCss = readRepoFile("components/ui/ad-card/AdCardInteraction.module.css");
      const modalsCss = readRepoFile("components/ui/ad-card/AdCardModals.module.css");
      expect(interactionCss).toMatch(/\.postEarnPrompt\s*\{[^}]*color:\s*var\(--post-earn-prompt-color,\s*var\(--text-muted\)\)/);
      expect(modalsCss).toMatch(/\.lightboxBottomBar\s*\{[^}]*--post-earn-prompt-color:\s*rgba\(255,\s*255,\s*255,\s*0\.72\)/);
      expect(modalsCss).toMatch(/\.modalPostEarnPrompt\s*\{[^}]*color:\s*var\(--post-earn-prompt-color,\s*rgba\(255,\s*255,\s*255,\s*0\.72\)\)/);
      expect(modalsCss).toMatch(/\.textReaderDialog\s+\.lightboxBottomBar\s*\{[^}]*--post-earn-prompt-color:\s*var\(--text-muted\)/);
      expect(promptSrc).toContain("closeTimerRef");
      expect(rollupSrc).toContain("Latest Sample");
      expect(insightsRouteSrc).not.toContain("total_clicks");
      expect(migrationSrc).toContain("ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2)");
      expect(migrationSrc).toContain("SET statement_timeout = '3000ms'");
      expect(migrationSrc).toContain("FOR UPDATE;");
      expect(migrationSrc).toContain("CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)");
      expect(migrationSrc).toContain("'inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count'");

      for (const src of [stagesSrc, actionBarSrc, modalBarSrc, promptSrc, rollupSrc]) {
        expect(src).not.toContain("style={{");
      }
      for (const src of [insightsRouteSrc, inquiryRouteSrc]) {
        expect(src.toLowerCase()).not.toContain(".ilike(");
        expect(src.toLowerCase()).not.toContain(".ilike.");
      }

      // Confirm Weak Copy Guard was NOT added to Step 3
      const step3Src = readRepoFile("components/Ad/Step3OfferAndCopySection.tsx");
      expect(step3Src).not.toContain("Weak Copy Guard");
      expect(step3Src).not.toContain("3-Point Check");
    });
  });
});
