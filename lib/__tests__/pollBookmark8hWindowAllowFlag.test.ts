import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";

describe("Poll Hydration, Bookmark View Restrictions, 8h Window Caps (2*X), Detailed Breakdown & Allow-Bookmark Toggle", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("1. click/route.ts and poll/vote/route.ts use full AD_SELECT_FIELDS so ad:detail cache is never stripped of poll metadata", () => {
    const clickSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/campaigns/click/route.ts"),
      "utf8"
    );
    const pollVoteSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/campaigns/poll/vote/route.ts"),
      "utf8"
    );
    const publicResolverSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/ads/publicAdResolver.ts"),
      "utf8"
    );

    expect(clickSrc).toContain("AD_SELECT_FIELDS");
    expect(clickSrc).toContain("AD_SELECT_FIELDS_FALLBACK");
    expect(pollVoteSrc).toContain("AD_SELECT_FIELDS");
    expect(pollVoteSrc).toContain("AD_SELECT_FIELDS_FALLBACK");
    expect(publicResolverSrc).toContain("poll_options");
    expect(publicResolverSrc).toContain("poll_question");
    expect(publicResolverSrc).toContain("allow_bookmark");
  });

  it("2. SSR Dashboard, Shared Ad page, BookmarkService, and BookmarksFeed all hydrate & sync poll metadata", () => {
    const dashboardSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/getUserProfileForDashboard.ts"),
      "utf8"
    );
    const loggedInPageSrc = fs.readFileSync(
      path.join(process.cwd(), "app/logged-in/page.tsx"),
      "utf8"
    );
    const bookmarkServiceSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/bookmarks/bookmarkService.ts"),
      "utf8"
    );
    const edgeBookmarksSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );
    const bookmarksFeedSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Feed/BookmarksFeed.tsx"),
      "utf8"
    );

    expect(dashboardSrc).toContain("hydrateFeedPollAndStyleMetadata");
    expect(loggedInPageSrc).toContain("hydrateFeedPollAndStyleMetadata");
    expect(bookmarkServiceSrc).toContain("hydrateFeedPollAndStyleMetadata");
    expect(edgeBookmarksSrc).toContain("ad_poll_votes");
    expect(edgeBookmarksSrc).toContain("user_poll_vote");
    expect(bookmarksFeedSrc).toContain("xea:ad-poll-voted");
    expect(bookmarksFeedSrc).toContain("isBookmarkView={true}");
  });

  it("3. eightHourWindowCap math: 2*X per 8h window (1x -> 2, 3x -> 6) and 24h Earn+ spacing (3x -> 8h)", async () => {
    const {
      computeEightHourWindowCap,
      computeEarnRetargetSpacingMs,
      evaluateEarnRetargetCooldown,
      resolveDailyRetargetMultiplier,
    } = await import("@/lib/ads/eightHourWindowCap");

    expect(computeEightHourWindowCap(1)).toBe(2);
    expect(computeEightHourWindowCap(3)).toBe(6);
    expect(computeEarnRetargetSpacingMs(1)).toBe(86_400_000);
    expect(computeEarnRetargetSpacingMs(2)).toBe(43_200_000);
    expect(computeEarnRetargetSpacingMs(3)).toBe(28_800_000);

    const nowMs = 1_750_000_000_000;
    const blockedAt4h = evaluateEarnRetargetCooldown({
      lastEarnedOrViewedAtMs: nowMs - 4 * 3_600_000,
      viewCount: 1,
      dailyRetargetMultiplier: 3,
      nowMs,
    });
    expect(blockedAt4h.allowed).toBe(false);
    expect(blockedAt4h.retryAfterSeconds).toBeGreaterThan(3 * 3600);

    const allowedAt8h = evaluateEarnRetargetCooldown({
      lastEarnedOrViewedAtMs: nowMs - 8 * 3_600_000,
      viewCount: 1,
      dailyRetargetMultiplier: 3,
      nowMs,
    });
    expect(allowedAt8h.allowed).toBe(true);

    expect(
      resolveDailyRetargetMultiplier({
        user_frequency_cap: 15,
        campaign_days: 5,
        impressions: 5000,
        impression_count: 100,
      })
    ).toBe(3);
  });

  it("4. /api/campaigns/click enforces 2*X per 8h across ALL clicks (feed & bookmark), rolls back bookmark unique slot when 8h-capped, and skips seen/monetization credit on bookmarks", async () => {
    vi.useFakeTimers();
    let fakeNow = Date.now();
    vi.setSystemTime(fakeNow);
    const kv = new Map<string, number>();
    const clickSpy = vi.fn(async () => {});
    const seenSpy = vi.fn(async () => 1);
    const progressSpy = vi.fn(async () => ({
      clicksCount: 10,
      isMonetized: false,
      atwTier: "ATW1",
      attentionWorthScore: 0.1,
      isExempt: false,
      monetizationUnlocked: false,
      atwUpgraded: false,
      milestoneNotified: false,
    }));

    const adId = "11111111-1111-1111-1111-111111111111";
    const servedAt = Date.now();
    process.env.EARN_TOKEN_SECRET = "test-secret-for-8h-cap-verification";
    const token = crypto
      .createHmac("sha256", process.env.EARN_TOKEN_SECRET)
      .update(`${adId}:viewer@paayh.com:${servedAt}`)
      .digest("hex");

    const mockRedis = {
      get: vi.fn(async (k: string) => {
        if (k === `ad:detail:${adId}`) {
          return JSON.stringify({
            id: adId,
            ad_type: "business",
            user_email: "owner@paayh.com",
            is_paused: false,
            completed_at: null,
            impressions: 1000,
            impression_count: 5,
            campaign_days: 5,
            user_frequency_cap: 1,
          });
        }
        return kv.has(k) ? String(kv.get(k)) : null;
      }),
      set: vi.fn(async (k: string, _v: string, ...args: string[]) => {
        if (args.includes("NX") && kv.has(k)) return null;
        if (k.startsWith("ad:bm_click:")) {
          kv.set(k, 1);
          return "OK";
        }
        if (k.startsWith("used:feed_progress:")) return "OK";
        return "OK";
      }),
      del: vi.fn(async (k: string) => {
        kv.delete(k);
        return 1;
      }),
      incr: vi.fn(async (k: string) => {
        const next = (kv.get(k) || 0) + 1;
        kv.set(k, next);
        return next;
      }),
      expire: vi.fn(async () => 1),
      eval: vi.fn(async (_lua: string, _numKeys: number, key: string, limRaw: string) => {
        const lim = Number(limRaw);
        const cur = kv.get(key) || 0;
        if (cur >= lim) return [0, cur, 28800];
        const next = cur + 1;
        kv.set(key, next);
        return [1, next, 28800];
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
      recordCoalescedAdSeen: seenSpy,
    }));
    vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
      recordUserClickProgress: progressSpy,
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
    const makeClickReq = (clickType: string, source?: string) => {
      const n = clickSeq++;
      return new Request("http://localhost:3000/api/campaigns/click", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          adId,
          clickType,
          token,
          servedAt,
          telemetry: [
            { x: 100 + n * 40, y: 200 + n * 25, t: 0, p: 0.5, mode: "tap" },
            { x: 101 + n * 40, y: 202 + n * 25, t: 85 + n * 35, p: 0.52, mode: "tap" },
          ],
          ...(source ? { source, isBookmarkView: source === "bookmark" } : {}),
        }),
      }) as any;
    };

    // 1. Feed clicks enforce 2*X per 8h (X=1 -> 2 allowed, 3rd capped at 2)
    for (let i = 0; i < 2; i++) {
      const feedRes = await (await POST(makeClickReq("website", "feed"))).json();
      expect(feedRes.success).toBe(true);
      expect(feedRes.windowCapped).toBeUndefined();
      fakeNow += 16_000;
      vi.setSystemTime(fakeNow);
    }
    const cappedFeedRes = await (await POST(makeClickReq("website", "feed"))).json();
    expect(cappedFeedRes.success).toBe(true);
    expect(cappedFeedRes.windowCapped).toBe(true);
    expect(cappedFeedRes.windowCap).toBe(2);
    expect(clickSpy).toHaveBeenCalledTimes(2);
    fakeNow += 16_000;
    vi.setSystemTime(fakeNow);

    // 2. Bookmark click on the same 8h-capped channel is also capped and rolls back unique bookmark lock
    const bmCappedWebsite = await (await POST(makeClickReq("website", "bookmark"))).json();
    expect(bmCappedWebsite.success).toBe(true);
    expect(bmCappedWebsite.windowCapped).toBe(true);
    expect(bmCappedWebsite.windowCap).toBe(2);
    expect(kv.has(`ad:bm_click:viewer@paayh.com:${adId}:website`)).toBe(false);
    expect(clickSpy).toHaveBeenCalledTimes(2);
    expect(seenSpy).toHaveBeenCalledTimes(1); // only from the first valid feed view token
    expect(progressSpy).toHaveBeenCalledTimes(1); // only from the first valid feed view token

    // 3. Bookmark click on phone with 1 slot used in 8h succeeds without recording seen or monetization credit
    kv.set(`ad:8h_win:viewer@paayh.com:${adId}:phone`, 1);
    const phoneBm1 = await (await POST(makeClickReq("phone", "bookmark"))).json();
    expect(phoneBm1.windowCapped).toBeUndefined();
    expect(clickSpy).toHaveBeenCalledTimes(3);
    expect(seenSpy).toHaveBeenCalledTimes(1);
    expect(progressSpy).toHaveBeenCalledTimes(1);

    fakeNow += 16_000;
    vi.setSystemTime(fakeNow);
    kv.set(`ad:8h_win:viewer@paayh.com:${adId}:whatsapp`, 2);
    const whatsappBmCapped = await (await POST(makeClickReq("whatsapp", "bookmark"))).json();
    expect(whatsappBmCapped.success).toBe(true);
    expect(whatsappBmCapped.windowCapped).toBe(true);
    expect(whatsappBmCapped.windowCap).toBe(2);
    expect(clickSpy).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("5. /api/campaigns/click raises bookmark 8h cap to 6 when retargeted 3x/day", async () => {
    vi.useFakeTimers();
    let fakeNow = Date.now();
    vi.setSystemTime(fakeNow);
    const kv = new Map<string, number>();
    const clickSpy = vi.fn(async () => {});
    const adId = "22222222-2222-2222-2222-222222222222";
    const servedAt = Date.now();
    process.env.EARN_TOKEN_SECRET = "test-secret-for-8h-cap-verification";
    const token = crypto
      .createHmac("sha256", process.env.EARN_TOKEN_SECRET)
      .update(`${adId}:viewer@paayh.com:${servedAt}`)
      .digest("hex");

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
            user_frequency_cap: 15, // 3x/day -> 2*3 = 6 in 8h
          });
        }
        return kv.has(k) ? String(kv.get(k)) : null;
      }),
      set: vi.fn(async () => "OK"),
      eval: vi.fn(async (_lua: string, _numKeys: number, key: string, limRaw: string) => {
        const lim = Number(limRaw);
        const cur = kv.get(key) || 0;
        if (cur >= lim) return [0, cur, 28800];
        const next = cur + 1;
        kv.set(key, next);
        return [1, next, 28800];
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
        clicksCount: 1,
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

    // 5 prior bookmark whatsapp quota slots + 1 real bookmark click = 6 (all allowed under 3x/day = 6 cap)
    kv.set(`ad:8h_win:viewer@paayh.com:${adId}:whatsapp`, 5);
    fakeNow += 16_000;
    vi.setSystemTime(fakeNow);
    const sixth = await (
      await POST(
        new Request("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "whatsapp",
            token,
            servedAt,
            telemetry: [
              { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
              { x: 101, y: 202, t: 85, p: 0.52, mode: "tap" },
            ],
            source: "bookmark",
            isBookmarkView: true,
          }),
        }) as any
      )
    ).json();
    expect(sixth.windowCapped).toBeUndefined();
    expect(clickSpy).toHaveBeenCalledTimes(1);

    fakeNow += 16_000;
    vi.setSystemTime(fakeNow);

    // 7th bookmark click on another channel with quota=6 in 8h window is capped at 6
    kv.set(`ad:8h_win:viewer@paayh.com:${adId}:phone`, 6);
    const seventh = await (
      await POST(
        new Request("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "phone",
            token,
            servedAt,
            telemetry: [
              { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
              { x: 101, y: 202, t: 85, p: 0.52, mode: "tap" },
            ],
            source: "bookmark",
            isBookmarkView: true,
          }),
        }) as any
      )
    ).json();
    expect(seventh.windowCapped).toBe(true);
    expect(seventh.windowCap).toBe(6);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("6. Web UI bookmark restrictions, default-checked allowBookmark, Edge 8h guards, SQL migration & policy disclosures are in place", () => {
    const adCardSrc = fs.readFileSync(path.join(process.cwd(), "components/ui/AdCard.tsx"), "utf8");
    const actionBarSrc = fs.readFileSync(path.join(process.cwd(), "components/ui/AdCardActionBar.tsx"), "utf8");
    const modalsSrc = fs.readFileSync(path.join(process.cwd(), "components/ui/AdCardModals.tsx"), "utf8");
    const step2Src = fs.readFileSync(path.join(process.cwd(), "components/Ad/Step2Budget.tsx"), "utf8");
    const draftSrc = fs.readFileSync(path.join(process.cwd(), "components/Ad/useAdFormDraftAndEdit.ts"), "utf8");
    const termsSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Terms/TermsEligibilityAndEarnSections.tsx"),
      "utf8"
    );
    const policySrc = fs.readFileSync(path.join(process.cwd(), "components/Policy/page.tsx"), "utf8");
    const guidelinesSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdvertiserGuidelines/page.tsx"),
      "utf8"
    );
    const faqSrc = fs.readFileSync(path.join(process.cwd(), "components/FaqAccordion.tsx"), "utf8");
    const faqDataSrc = fs.readFileSync(path.join(process.cwd(), "components/faqData.ts"), "utf8");
    const myAdsSrc = fs.readFileSync(path.join(process.cwd(), "components/MyAds/page.tsx"), "utf8");
    const myAdCardSrc = fs.readFileSync(path.join(process.cwd(), "components/MyAds/MyAdCard.tsx"), "utf8");
    const specsDrawerSrc = fs.readFileSync(
      path.join(process.cwd(), "components/MyAds/CampaignSpecsDrawer.tsx"),
      "utf8"
    );
    const adminCardsSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminCampaignCards.tsx"),
      "utf8"
    );
    const processPaymentSrc = fs.readFileSync(path.join(process.cwd(), "lib/payment/processPayment.ts"), "utf8");
    const walletPaySrc = fs.readFileSync(path.join(process.cwd(), "lib/payment/walletPayActivations.ts"), "utf8");
    const sqlSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261206010000_bookmark_allow_flag_and_8h_cap.sql"),
      "utf8"
    );

    expect(adCardSrc).toContain("isBookmarkView");
    expect(adCardSrc).toContain("clickedChannelsSessionRef");
    expect(adCardSrc).toContain("!isBookmarkView && isPlatformPost && !isAdSeen");
    expect(adCardSrc).toContain("!isBookmarkView && !isOwner && !isAdSeen");
    expect(adCardSrc).toContain('source: isBookmarkView ? "bookmark" : "feed"');
    expect(actionBarSrc).toContain("!isBookmarkView");
    expect(actionBarSrc).toContain("ad.allow_bookmark !== false || isBookmarked");
    expect(modalsSrc).toContain("isBookmarkView");
    expect(step2Src).toContain("allowBookmark");
    expect(draftSrc).toContain("allowBookmark: true");
    expect(termsSrc).toContain("3.4 Bookmarks, Pitch, and Fair Engagement Limits");
    expect(termsSrc).toContain("do not grant attention rewards, seen credits");
    expect(policySrc).toContain("bookmark view farming");
    expect(guidelinesSrc).toContain("8-Hour Click &amp; Seen Caps");
    expect(faqSrc).toContain('from "./faqData"');
    expect(faqDataSrc).toContain("8-hour click caps");
    expect(myAdsSrc).toContain("Bookmarks &amp; 8h Attention Protection");
    expect(myAdCardSrc).toContain("Detailed Click Type Breakdown");
    expect(specsDrawerSrc).toContain("Detailed Click Type Breakdown");
    expect(adminCardsSrc).toContain("Detailed Click Type Breakdown");
    expect(processPaymentSrc).toContain("poll_options: pollOptsRaw");
    expect(walletPaySrc).toContain("poll_options: pollOptsRaw");
    expect(sqlSrc).toContain("allow_bookmark BOOLEAN NOT NULL DEFAULT true");
    expect(sqlSrc).toContain("DROP FUNCTION IF EXISTS public.toggle_ad_bookmark_atomic(UUID, TEXT);");
    expect(sqlSrc).toContain("p_action TEXT DEFAULT 'toggle'");
    expect(sqlSrc).toContain("DROP FUNCTION IF EXISTS public.consume_ad_8h_window_quota(UUID, TEXT, TEXT, INTEGER);");
    expect(sqlSrc).toContain("p_window_seconds INTEGER DEFAULT 28800");
    expect(sqlSrc).toContain("GREATEST(1, COALESCE(p_limit, 2))");
    expect(sqlSrc).toContain("MAKE_INTERVAL(secs => v_window_sec)");
    expect(sqlSrc).toContain("GRANT EXECUTE ON FUNCTION public.consume_ad_8h_window_quota(UUID, TEXT, TEXT, INTEGER, INTEGER)");
    expect(sqlSrc).toContain("BOOKMARK_DISABLED");
    expect(sqlSrc).not.toContain("unread_update");
    expect(sqlSrc).toContain("INSERT INTO public.ad_bookmarks (user_email, ad_id, created_at)");

    const adminModalSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminAdIntelligenceModal.tsx"),
      "utf8"
    );
    const adminSharedSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/admin/adminCampaignShared.ts"),
      "utf8"
    );
    const edgeSeenClickSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"),
      "utf8"
    );
    const edgeEarnIndexSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/earn-payout/index.ts"),
      "utf8"
    );
    const edgeEarnClaimSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/earn-payout/claimProcessor.ts"),
      "utf8"
    );

    expect(adCardSrc).toContain("!isBookmarkView && typeof data.clicksCount === \"number\"");
    expect(adminModalSrc).toContain("Detailed Click Type Breakdown");
    expect(adminSharedSrc).toContain('"allow_bookmark"');
    expect(edgeSeenClickSrc).toContain('import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";');
    expect(edgeSeenClickSrc).toContain("bookmarkViewsDisabled: true");
    expect(edgeSeenClickSrc).toContain("rawClickType !== \"share\"");
    expect(edgeEarnIndexSrc).toContain("BOOKMARK_NOT_EARNABLE");
    expect(edgeEarnClaimSrc).toContain("edgeDailyRetargetCap");
    expect(edgeEarnClaimSrc).toContain("RETARGET_COOLDOWN");
  });

  it("7. /api/seen & /api/earn block bookmark farming and /api/campaigns/click allows share on individual ads", async () => {
    vi.resetModules();
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        eval: vi.fn(async () => [1, 1, 28800]),
      },
      isRedisReady: vi.fn(() => false),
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

    const seenRoute = await import("@/app/api/seen/route");
    const earnRoute = await import("@/app/api/earn/route");

    const seenRes = await (
      await seenRoute.POST(
        new Request("http://localhost:3000/api/seen", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId: "33333333-3333-3333-3333-333333333333",
            source: "bookmark",
            isBookmarkView: true,
          }),
        }) as any
      )
    ).json();
    expect(seenRes.success).toBe(true);
    expect(seenRes.bookmarkViewsDisabled).toBe(true);
    expect(seenRes.duplicate).toBe(true);

    const earnHttpRes = await earnRoute.POST(
      new Request("http://localhost:3000/api/earn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          adId: "33333333-3333-3333-3333-333333333333",
          type: "earn",
          source: "bookmark",
          isBookmarkView: true,
        }),
      }) as any
    );
    expect(earnHttpRes.status).toBe(403);
    const earnJson = await earnHttpRes.json();
    expect(earnJson.code).toBe("BOOKMARK_NOT_EARNABLE");
  });

  it("8. /api/campaigns/click calls 5-arg consume_ad_8h_window_quota (p_limit=1, p_window_seconds=90d) on Redis-off bookmark dedup", async () => {
    vi.resetModules();
    const adId = "44444444-4444-4444-4444-444444444444";
    const servedAt = Date.now();
    process.env.EARN_TOKEN_SECRET = "test-secret-for-bm-rpc-fallback";
    const token = crypto
      .createHmac("sha256", process.env.EARN_TOKEN_SECRET)
      .update(`${adId}:bm-viewer@paayh.com:${servedAt}`)
      .digest("hex");

    const rpcCalls: Array<{ fn: string; args: Record<string, any> }> = [];
    let bmCallCount = 0;

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "bm-viewer@paayh.com"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(), set: vi.fn(), eval: vi.fn() },
      isRedisReady: vi.fn(() => false),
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
      evaluateKinematics: vi.fn(() => ({ isHuman: true, score: 1 })),
    }));
    vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
      bufferAdCtaClick: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      recordCoalescedAdClick: vi.fn(async () => {}),
      recordCoalescedAdSeen: vi.fn(async () => 1),
    }));
    vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
      recordUserClickProgress: vi.fn(async () => ({ clicksCount: 1, isMonetized: false })),
    }));
    vi.doMock("@/lib/feed/feedCaches", () => ({
      l1AdDetailsCache: new Map([
        [
          adId,
          {
            ad: {
              id: adId,
              ad_type: "business",
              user_email: "owner@paayh.com",
              is_paused: false,
              completed_at: null,
              impressions: 1000,
              impression_count: 5,
              campaign_days: 5,
              user_frequency_cap: 1,
            },
            expiresAt: Date.now() + 60_000,
          },
        ],
      ]),
      AD_SELECT_FIELDS: "id",
      AD_SELECT_FIELDS_FALLBACK: "id",
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        })),
        rpc: vi.fn(async (fn: string, args: Record<string, any>) => {
          rpcCalls.push({ fn, args });
          if (fn === "consume_ad_8h_window_quota" && String(args.p_channel).startsWith("bm:")) {
            bmCallCount += 1;
            return {
              data: {
                allowed: bmCallCount === 1,
                count: bmCallCount,
                limit: args.p_limit,
                reset_in_seconds: args.p_window_seconds,
              },
              error: null,
            };
          }
          return { data: { allowed: true, count: 1, limit: 2, reset_in_seconds: 28800 }, error: null };
        }),
      },
    }));

    const { POST } = await import("@/app/api/campaigns/click/route");
    const res1 = await (
      await POST(
        new Request("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "website",
            token,
            servedAt,
            telemetry: [
              { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
              { x: 101, y: 202, t: 85, p: 0.52, mode: "tap" },
            ],
            source: "bookmark",
            isBookmarkView: true,
          }),
        }) as any
      )
    ).json();

    expect(res1.success).toBe(true);
    expect(res1.windowCapped).toBeUndefined();
    const bmRpc = rpcCalls.find(
      (c) => c.fn === "consume_ad_8h_window_quota" && c.args.p_channel === "bm:website"
    );
    expect(bmRpc).toBeDefined();
    expect(bmRpc?.args.p_limit).toBe(1);
    expect(bmRpc?.args.p_window_seconds).toBe(86400 * 90);
  });

  it("9. toggleBookmarkForUser & Edge handleToggleBookmark fall back cleanly when allow_bookmark column is absent", async () => {
    vi.resetModules();
    const adId = "55555555-5555-5555-5555-555555555555";
    const selectedColumns: string[] = [];

    const makeBuilder = (table: string) => {
      let currentSelect = "";
      const chain: any = {
        select: vi.fn((cols: string) => {
          currentSelect = cols;
          if (table === "addsactive") selectedColumns.push(cols);
          return chain;
        }),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        order: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        upsert: vi.fn(async () => ({ error: null })),
        update: vi.fn(() => chain),
        delete: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => {
          if (table === "ad_bookmarks") return { data: null, error: null };
          if (table === "addsactive") {
            if (currentSelect.includes("allow_bookmark")) {
              return {
                data: null,
                error: { code: "42703", message: 'column "allow_bookmark" does not exist' },
              };
            }
            return {
              data: {
                id: adId,
                user_email: "owner@paayh.com",
                is_admin_post: false,
                post_style: "standard",
                cost_per_impression: 15,
                created_at: new Date().toISOString(),
                completed_at: null,
                is_paused: false,
                impressions: 100,
                impression_count: 10,
                campaign_days: 5,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        then: (resolve: any) => resolve({ data: [], count: 1, error: null }),
      };
      return chain;
    };

    const mockDb = {
      from: vi.fn((table: string) => makeBuilder(table)),
      rpc: vi.fn(async () => ({ data: null, error: { message: "RPC missing" } })),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: vi.fn(() => false),
    }));

    const { toggleBookmarkForUser } = await import("@/lib/bookmarks/bookmarkService");
    const res = await toggleBookmarkForUser("viewer@paayh.com", adId, "add");

    expect(res.success).toBe(true);
    expect(res.bookmarked).toBe(true);
    expect(selectedColumns.some((c) => c.includes("allow_bookmark"))).toBe(true);
    expect(selectedColumns.some((c) => !c.includes("allow_bookmark"))).toBe(true);

    const edgeBookmarksSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );
    expect(edgeBookmarksSrc).toContain("activeAdErr");
    expect(edgeBookmarksSrc).toContain("select(\"id, completed_at, is_paused, impressions, impression_count\")");
  });

  it("10. processEarnClaim falls back to DB ad_impressions spacing check on Redis miss when dailyRetargetCap > 1", async () => {
    vi.resetModules();
    const now = 1_750_000_000_000;
    const adId = "66666666-6666-6666-6666-666666666666";
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null), // Simulate Redis cache miss/eviction
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
      },
      isRedisReady: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
      getCachedProfile: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => {
            if (table === "ad_impressions") {
              return {
                data: {
                  view_count: 1,
                  earned_count: 1,
                  total_earned: 12.3,
                  last_earned_at: new Date(now - 2 * 3_600_000).toISOString(), // 2h ago (< 8h spacing for 3x/day)
                  last_viewed_at: new Date(now - 2 * 3_600_000).toISOString(),
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
        })),
        rpc: rpcSpy,
      },
    }));

    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const out = await processEarnClaim({
      request: new Request("http://localhost:3000/api/earn", { method: "POST" }) as any,
      adId,
      emailKey: "earner@paayh.com",
      rawCpi: 15,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now,
      logToTerminal: () => {},
      cachedProf: { monetized: "true", monetization_clicks: 600 },
      adDetail: {
        id: adId,
        user_frequency_cap: 15,
        campaign_days: 5, // 3x/day -> 8h spacing
      },
    });

    expect(out.errorResponse).toBeDefined();
    expect(out.errorResponse?.status).toBe(429);
    const body = await out.errorResponse!.json();
    expect(body.code).toBe("RETARGET_COOLDOWN");
    expect(body.retryAfterSeconds).toBeGreaterThan(5 * 3600);
    expect(rpcSpy).not.toHaveBeenCalled();

    const edgeClaimSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/earn-payout/claimProcessor.ts"),
      "utf8"
    );
    expect(edgeClaimSrc).not.toContain("else if (!cdRes)");
    expect(edgeClaimSrc).toContain("} else {");
  });

  it("11. POST /api/campaigns/click bookmark dedup falls back to DB RPC when Redis throws instead of swallowing error", async () => {
    vi.resetModules();
    const adId = "77777777-7777-7777-7777-777777777777";
    const servedAt = Date.now();
    process.env.EARN_TOKEN_SECRET = "test-secret-for-8h-cap-verification";
    const token = crypto
      .createHmac("sha256", process.env.EARN_TOKEN_SECRET)
      .update(`${adId}:viewer@paayh.com:${servedAt}`)
      .digest("hex");
    const rpcSpy = vi.fn(async () => ({
      data: { allowed: false, count: 1, limit: 1 },
      error: null,
    }));

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async (key: string) => {
          if (String(key).startsWith("ad:bm_click:")) {
            throw new Error("ECONNRESET Redis failure");
          }
          return "OK";
        }),
      },
      isRedisReady: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: adId,
                  user_email: "owner@paayh.com",
                  ad_type: "business",
                  is_admin_post: false,
                  user_frequency_cap: 1,
                  campaign_days: 5,
                  impressions: 100,
                  impression_count: 10,
                },
                error: null,
              })),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          };
        }),
        rpc: rpcSpy,
      },
    }));

    const { POST } = await import("@/app/api/campaigns/click/route");
    const req = new Request("http://localhost:3000/api/campaigns/click", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        adId,
        clickType: "website",
        source: "bookmark",
        token,
        servedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
          { x: 101, y: 202, t: 85, p: 0.52, mode: "tap" },
        ],
      }),
    });
    const res = await POST(req as any);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expect(body.bookmarkUniqueRecorded).toBe(true);
    expect(rpcSpy).toHaveBeenCalledWith("consume_ad_8h_window_quota", {
      p_ad_id: adId,
      p_user_email: "viewer@paayh.com",
      p_channel: "bm:website",
      p_limit: 1,
      p_window_seconds: 86400 * 90,
    });
  });

  it("12. admin save_ad_edit preserves poll fields when allow_bookmark column is missing pre-migration", async () => {
    vi.resetModules();
    const adId = "88888888-8888-8888-8888-888888888888";
    const updatePayloads: Array<Record<string, any>> = [];

    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn(async () => 1) },
      isRedisReady: vi.fn(() => false),
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          update: vi.fn((payload: Record<string, any>) => {
            if (table === "addsactive") updatePayloads.push(payload);
            return {
              eq: vi.fn().mockReturnThis(),
              select: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(async () => {
                if ("allow_bookmark" in payload) {
                  return {
                    data: null,
                    error: { code: "42703", message: 'column "allow_bookmark" does not exist' },
                  };
                }
                return {
                  data: { id: adId, user_email: "owner@paayh.com", ...payload },
                  error: null,
                };
              }),
            };
          }),
          delete: vi.fn(() => ({
            eq: vi.fn(() => Promise.resolve({ error: null })),
          })),
          insert: vi.fn(async () => ({ error: null })),
        })),
      },
    }));

    const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
    const res = await handleAdminAdCampaignAction(
      "save_ad_edit",
      "admin@paayh.com",
      new Date().toISOString(),
      adId,
      {
        allow_bookmark: false,
        ad_action_buttons: ["poll", "website"],
        poll_question: "Which offer wins?",
        poll_options: ["Discount 20%", "Free Delivery"],
      }
    );

    expect(res.status).toBe(200);
    expect(updatePayloads.length).toBe(2);
    expect("allow_bookmark" in updatePayloads[0]).toBe(true);
    expect("allow_bookmark" in updatePayloads[1]).toBe(false);
    expect(updatePayloads[1].poll_question).toBe("Which offer wins?");
    expect(updatePayloads[1].poll_options).toEqual(["Discount 20%", "Free Delivery"]);
  });

  it("13. Ad Manager discloses Bookmarks & 8h Attention Protection and Allow Bookmarks state", () => {
    const adminTabsSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminLayoutAndCampaignTabs.tsx"),
      "utf8"
    );
    const adminCardsSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminCampaignCards.tsx"),
      "utf8"
    );
    expect(adminTabsSrc).toContain("Bookmarks &amp; 8h Attention Protection");
    expect(adminTabsSrc).toContain("2x per 8h by default");
    expect(adminCardsSrc).toContain("Allow Bookmarks:");
  });
});
