import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MAX_MUTUAL_TARGETS,
  normalizeMutualTargets,
  isEmailInMutualTargets,
  getMutualTargetCount,
} from "@/lib/ads/mutualTargets";
import {
  getAdSeenCount,
  getAdMutualSeenCount,
  getAdMutualTargetCount,
  getAdTotalSeenCount,
  getAdTotalTargetCount,
  getCampaignDaysInfo,
  computeFallbackAnalyticsSummary,
} from "@/components/MyAds/adUtils";
import { buildCampaignPerformanceReport } from "@/lib/ads/campaignReport";
import { mergeMonotonicAdMetrics } from "@/lib/campaignsClient";
import { buildCampaignAnalyticsPayload } from "@/lib/ads/campaignAnalytics";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("Separate Paid (100) vs Mutual (50) Tracking, Dashboard Total (150), Mutual Earn Guard & Auto-Seen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("1. normalizeMutualTargets & isEmailInMutualTargets deduplicate, exclude owner, lowercase, and cap at 50", () => {
    const raw = [
      "Owner@Example.com",
      " Alice@Test.com ",
      "alice@test.com",
      "",
      ...Array.from({ length: 65 }, (_, i) => `mutual${i + 1}@paayh.com`),
    ];
    const normalized = normalizeMutualTargets(raw, "owner@example.com");
    expect(normalized.length).toBe(MAX_MUTUAL_TARGETS);
    expect(normalized).not.toContain("owner@example.com");
    expect(normalized[0]).toBe("alice@test.com");
    expect(isEmailInMutualTargets(normalized, "ALICE@test.com")).toBe(true);
    expect(isEmailInMutualTargets(normalized, "stranger@test.com")).toBe(false);
    expect(isEmailInMutualTargets([], "alice@test.com")).toBe(false);
    // Also supports PostgreSQL array literal strings e.g. "{alice@test.com,\"bob@test.com\"}"
    expect(isEmailInMutualTargets('{alice@test.com,"Bob@Test.com"}', "bob@test.com")).toBe(true);
    expect(normalizeMutualTargets('{Owner@Example.com,"Alice@Test.com",bob@test.com}', "owner@example.com")).toEqual([
      "alice@test.com",
      "bob@test.com",
    ]);
    expect(getMutualTargetCount({ mutual_targets: normalized })).toBe(50);
    expect(getMutualTargetCount({ mutual_target_count: 12 })).toBe(12);
    expect(getMutualTargetCount({})).toBe(0);
  });

  it("2. Separate paid (100) vs mutual (50) completion & combined dashboard total (150) across adUtils, analytics, report & monotonic merge", async () => {
    const mutualList = Array.from({ length: 50 }, (_, i) => `m${i + 1}@paayh.com`);
    const now = Date.now();

    // Case A: Paid reaches 100/100 while only 32/50 mutuals are online -> campaign IS complete, dashboard total = 132/150
    const completedPaidAd: any = {
      id: "ad-paid-done-1",
      ad_content: "Test campaign",
      created_at: new Date(now - 2 * 86_400_000).toISOString(),
      completed_at: null,
      campaign_days: 5,
      impressions: 100,
      impression_count: 100,
      mutual_targets: mutualList,
      mutual_impression_count: 32,
      clicks_website: 15,
      total_cost: 1500,
    };

    expect(getAdSeenCount(completedPaidAd)).toBe(100);
    expect(getAdMutualTargetCount(completedPaidAd)).toBe(50);
    expect(getAdMutualSeenCount(completedPaidAd)).toBe(32);
    expect(getAdTotalSeenCount(completedPaidAd)).toBe(132);
    expect(getAdTotalTargetCount(completedPaidAd)).toBe(150);

    const daysCompleted = getCampaignDaysInfo(completedPaidAd, now);
    expect(daysCompleted.remaining).toBe(0);
    expect(daysCompleted.isRollover).toBe(false);

    const report = buildCampaignPerformanceReport(completedPaidAd);
    expect(report.successPercentage).toBe(100);
    expect(report.rating).toBe("Excellent");
    expect(report.summaryText).toContain("32/50 mutuals");
    expect(report.summaryText).toContain("132 total");

    // Case B: Paid is only 60/100 even though all 50/50 mutuals saw it -> NOT complete (total = 110/150, paid still has 40 left!)
    const partialPaidAd: any = {
      ...completedPaidAd,
      id: "ad-paid-partial-2",
      impression_count: 60,
      mutual_impression_count: 50,
    };
    expect(getAdSeenCount(partialPaidAd)).toBe(60);
    expect(getAdMutualSeenCount(partialPaidAd)).toBe(50);
    expect(getAdTotalSeenCount(partialPaidAd)).toBe(110);
    expect(getAdTotalTargetCount(partialPaidAd)).toBe(150);
    const daysPartial = getCampaignDaysInfo(partialPaidAd, now);
    expect(daysPartial.remaining).toBeGreaterThan(0);

    // Case C: All 100 paid + all 50 mutuals seen -> total = 150/150 in dashboard KPIs & analytics summary
    const fullAd: any = {
      ...completedPaidAd,
      id: "ad-full-150",
      impression_count: 100,
      mutual_impression_count: 50,
    };
    const fallbackSummary = computeFallbackAnalyticsSummary([fullAd]);
    expect(fallbackSummary.totalViews).toBe(150);

    const analytics = await buildCampaignAnalyticsPayload({
      supabase: null,
      adIds: [],
      adsQueue: [],
      adsActive: [fullAd],
    });
    expect(analytics.analyticsSummary.totalViews).toBe(150);

    // Case D: mergeMonotonicAdMetrics preserves monotonic mutual_impression_count without inflating paid impression_count
    const merged = mergeMonotonicAdMetrics(
      [{ id: "ad-m1", impressions: 100, impression_count: 80, mutual_impression_count: 35, total_impression_count: 115 }],
      [{ id: "ad-m1", impressions: 100, impression_count: 75, mutual_impression_count: 20, total_impression_count: 95 }]
    );
    expect(merged[0].impression_count).toBe(80);
    expect(merged[0].mutual_impression_count).toBe(35);
    expect(merged[0].total_impression_count).toBe(115);

    // Case E: mutual_impression_count caps cleanly at mutual_targets length
    expect(getAdMutualSeenCount({ ...completedPaidAd, mutual_impression_count: 99 })).toBe(50);
  });

  it("3. Web AdInteractionHandler shows ONLY Seen button immediately for mutual target (no countdown, no Earn+, no Vote to earn, no Mutual+, no cooldown block)", async () => {
    const { default: AdInteractionHandler } = await import(
      "../../components/ui/AdInteractionHandler"
    );

    const mutualPollAd: any = {
      id: "ad-mutual-ui-1",
      user_email: "advertiser@brand.io",
      ad_content: "Special update for mutuals",
      ad_type: "business",
      cost_per_impression: 50,
      impressions: 100,
      poll_question: "Like this?",
      poll_options: ["Yes", "No"],
      user_poll_vote: null,
      display_mutual_button: true,
      is_mutual_target: true,
    };

    const html = renderToStaticMarkup(
      React.createElement(AdInteractionHandler, {
        ad: mutualPollAd,
        userEmail: "friend@paayh.com",
        isPlatformPost: false,
        isMutualTarget: true,
        isAlreadyMutual: true,
        viewerProfile: {
          balance: 500,
          mutual_count: 10,
          mutuals: ["advertiser@brand.io"],
          monetized: true,
          monetization_clicks: 600,
          has_cancelled_monetization: false,
          cooldown_until: new Date(Date.now() + 600_000).toISOString(),
        },
        isProcessing: false,
        isSuspended: true,
        successAction: null,
        activeAction: null,
        handleAction: vi.fn(async () => {}),
        onMarkSeen: vi.fn(async () => true),
        onAdEarn: vi.fn(async () => true),
        onAdMutual: vi.fn(async () => true),
        brandName: "BrandCo",
        targetLink: "https://brand.io",
        forceInView: true,
        hasPoll: true,
        hasVotedPoll: false,
        externalStage: "countdown",
        externalSecondsLeft: 14,
      })
    );

    expect(html).toContain("Seen");
    expect(html).not.toContain("Verify in");
    expect(html).not.toContain("Earn+");
    expect(html).not.toContain("Vote to earn");
    expect(html).not.toContain("Mutual+");
    expect(html).not.toContain("Attention timer:");

    // Also applies to existing mutuals (isAlreadyMutual=true) even when ad.mutual_targets is empty (isMutualTarget=false)
    const existingMutualHtml = renderToStaticMarkup(
      React.createElement(AdInteractionHandler, {
        ad: { ...mutualPollAd, is_mutual_target: false, is_mutual: true },
        userEmail: "friend@paayh.com",
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: true,
        viewerProfile: {
          balance: 500,
          mutual_count: 10,
          mutuals: ["advertiser@brand.io"],
          monetized: true,
          monetization_clicks: 600,
          has_cancelled_monetization: false,
        },
        isProcessing: false,
        isSuspended: false,
        successAction: null,
        activeAction: null,
        handleAction: vi.fn(async () => {}),
        onMarkSeen: vi.fn(async () => true),
        onAdEarn: vi.fn(async () => true),
        onAdMutual: vi.fn(async () => true),
        brandName: "BrandCo",
        targetLink: "https://brand.io",
        forceInView: true,
        hasPoll: true,
        hasVotedPoll: false,
        externalStage: "countdown",
        externalSecondsLeft: 14,
      })
    );
    expect(existingMutualHtml).toContain("Seen");
    expect(existingMutualHtml).not.toContain("Verify in");
    expect(existingMutualHtml).not.toContain("Earn+");
    expect(existingMutualHtml).not.toContain("Vote to earn");
    expect(existingMutualHtml).not.toContain("Mutual+");
    expect(existingMutualHtml).not.toContain("Attention timer:");
  });

  it("4. Web AdCardHeaderRow shows 'Mutual Ad' top-right badge for both isMutualTarget and isAlreadyMutual, and normal category badge for non-mutuals", async () => {
    const { AdCardHeaderRow } = await import(
      "../../components/ui/ad-card/AdCardHeaderAndBody"
    );
    const baseAd: any = {
      id: "ad-hdr-1",
      user_email: "adv@brand.io",
      ad_type: "business",
      ad_content: "Hello",
    };

    const mutualTargetHtml = renderToStaticMarkup(
      React.createElement(AdCardHeaderRow, {
        ad: baseAd,
        advertiserProfile: null,
        brandName: "BrandCo",
        brandHandle: "@brandco",
        isBrandedAdminPost: false,
        isPlatformPost: false,
        isMutualTarget: true,
        isAlreadyMutual: true,
        showThreeDotMenu: false,
        onToggleMenu: () => {},
        onDismiss: () => {},
        onShowToast: () => {},
      })
    );
    expect(mutualTargetHtml).toContain("Mutual Ad");

    const existingMutualHtml = renderToStaticMarkup(
      React.createElement(AdCardHeaderRow, {
        ad: baseAd,
        advertiserProfile: null,
        brandName: "BrandCo",
        brandHandle: "@brandco",
        isBrandedAdminPost: false,
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: true,
        showThreeDotMenu: false,
        onToggleMenu: () => {},
        onDismiss: () => {},
        onShowToast: () => {},
      })
    );
    expect(existingMutualHtml).toContain("Mutual Ad");

    const nonMutualHtml = renderToStaticMarkup(
      React.createElement(AdCardHeaderRow, {
        ad: baseAd,
        advertiserProfile: null,
        brandName: "BrandCo",
        brandHandle: "@brandco",
        isBrandedAdminPost: false,
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: false,
        showThreeDotMenu: false,
        onToggleMenu: () => {},
        onDismiss: () => {},
        onShowToast: () => {},
      })
    );
    expect(nonMutualHtml).not.toContain("Mutual Ad");
    expect(nonMutualHtml).toContain(">Ad<");
  });

  it("5. processEarnClaim rejects both mutual_targets and existing viewer mutuals on server with HTTP 400 MUTUAL_AD_NOT_EARNABLE before touching wallet or budget", async () => {
    vi.resetModules();
    const rpcSpy = vi.fn();
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: vi.fn() },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
    }));

    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const result = await processEarnClaim({
      request: new Request("http://localhost/api/earn", { method: "POST" }) as any,
      adId: "11111111-1111-4111-8111-111111111111",
      emailKey: "friend@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
      adDetail: {
        id: "11111111-1111-4111-8111-111111111111",
        user_email: "adv@paayh.com",
        mutual_targets: ["Friend@Paayh.com"],
        impressions: 100,
        impression_count: 10,
      },
    });

    expect(result.errorResponse).toBeDefined();
    expect(result.errorResponse?.status).toBe(400);
    const body = await result.errorResponse!.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe("MUTUAL_AD_NOT_EARNABLE");
    expect(rpcSpy).not.toHaveBeenCalled();

    // Existing mutual whose ad has empty mutual_targets is ALSO rejected before touching wallet/budget
    const existingMutualResult = await processEarnClaim({
      request: new Request("http://localhost/api/earn", { method: "POST" }) as any,
      adId: "11111111-1111-4111-8111-111111111112",
      emailKey: "friend@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: {
        monetized: true,
        mutuals: ["adv@paayh.com"],
      },
      adDetail: {
        id: "11111111-1111-4111-8111-111111111112",
        user_email: "adv@paayh.com",
        mutual_targets: [],
        impressions: 100,
        impression_count: 10,
      },
    });
    expect(existingMutualResult.errorResponse).toBeDefined();
    expect(existingMutualResult.errorResponse?.status).toBe(400);
    const existingMutualBody = await existingMutualResult.errorResponse!.json();
    expect(existingMutualBody.success).toBe(false);
    expect(existingMutualBody.code).toBe("MUTUAL_AD_NOT_EARNABLE");
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it("6. overlayPendingCampaignMetrics tracks mutual buffer separately without consuming paid impressions or paid remaining", async () => {
    vi.resetModules();
    const hashes = new Map<string, Map<string, string>>();
    const mockRedis = {
      status: "ready",
      hincrby: vi.fn(async (key: string, field: string, delta: number) => {
        if (!hashes.has(key)) hashes.set(key, new Map());
        const h = hashes.get(key)!;
        const next = (parseInt(h.get(field) || "0", 10) || 0) + delta;
        h.set(field, String(next));
        return next;
      }),
      hmget: vi.fn(async (key: string, ...fields: string[]) => {
        const h = hashes.get(key);
        return fields.map((f) => h?.get(f) ?? null);
      }),
    };
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));

    const { bufferAdImpression, bufferAdMutualImpression, overlayPendingCampaignMetrics } = await import(
      "@/lib/impressionBuffer"
    );

    const adId = "22222222-2222-4222-8222-222222222222";
    await bufferAdImpression(adId, 5);
    await bufferAdMutualImpression(adId, 12);

    const [overlaid] = await overlayPendingCampaignMetrics<Record<string, any>>([
      {
        id: adId,
        impressions: 100,
        impression_count: 95,
        mutual_targets: Array.from({ length: 50 }, (_, i) => `m${i}@x.com`),
        mutual_impression_count: 20,
        clicks_website: 13,
      },
    ]);

    expect(overlaid.impression_count).toBe(100);
    expect(overlaid.remaining_impressions).toBe(0);
    expect(overlaid.progress_percent).toBe(100);
    expect(overlaid.mutual_impression_count).toBe(32);
    expect(overlaid.mutual_target_count).toBe(50);
    expect(overlaid.total_impression_count).toBe(132);
    expect(overlaid.total_target_impressions).toBe(150);
  });

  it("7. SQL migration, Web/Edge earn & seen routes, submission paths, and auto-seen invariants are wired end-to-end", () => {
    const sql = readRepoFile("supabase/migrations/20261213200000_separate_mutual_impressions_and_earn_guard.sql");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_ad_mutual_impressions_bulk(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_ad_mutual_impressions_batch(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.archive_completed_ad(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.record_ad_seen(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(");
    expect(sql).toContain("'MUTUAL_AD_NOT_EARNABLE'");
    expect(sql).toContain("RETURNING view_count INTO v_new_user_views");
    expect(sql).toContain("mutual_adds_count");
    expect(sql).toContain("CAMPAIGN_NOT_ACTIVE");
    expect(sql).not.toContain("nonsom019@gmail.com");
    expect(sql).not.toContain("nonsom2023@gmail.com");

    // Feed behavioral filter preserves mutual_targets & cross-country query has pre-migration fallback
    expect(readRepoFile("app/api/feed/route.ts")).toContain("isEmailInMutualTargets(a?.mutual_targets, emailKey)");
    expect(readRepoFile("app/api/feed/feedCandidateResolver.ts")).toContain("AD_SELECT_FIELDS_FALLBACK");
    expect(readRepoFile("supabase/functions/campaigns-action/engagementSeenClick.ts")).toContain("skipLegacyRpcForPreMigrationMutual");
    expect(readRepoFile("supabase/functions/earn-payout/engagementActions.ts")).toContain("skipLegacyRpcForPreMigrationMutual");
    expect(readRepoFile("lib/hooks/feedActions/handleAdSeenAction.ts")).toContain("data?.paceLimited === true");

    // Server-side earn guards across Web & Edge
    expect(readRepoFile("app/api/earn/route.ts")).toContain("MUTUAL_AD_NOT_EARNABLE");
    expect(readRepoFile("lib/earn/claimProcessor.ts")).toContain('"MUTUAL_AD_NOT_EARNABLE"');
    expect(readRepoFile("lib/earn/claimFallback.ts")).toContain("MUTUAL_AD_NOT_EARNABLE");
    expect(readRepoFile("supabase/functions/earn-payout/claimProcessor.ts")).toContain("MUTUAL_AD_NOT_EARNABLE");
    expect(readRepoFile("supabase/functions/earn-payout/claimFallback.ts")).toContain("MUTUAL_AD_NOT_EARNABLE");

    // Seen routing never decrements paid budget for mutuals & routes to separate mutual buffer
    const seenRoute = readRepoFile("app/api/seen/route.ts");
    expect(seenRoute).toContain("isMutualView");
    expect(seenRoute).toContain("if (!isPlatformPost && !isMutualView) {");
    expect(readRepoFile("lib/impressions/constants.ts")).toContain("buffer:{ad_mutual_impressions}");
    expect(readRepoFile("lib/ads/impressionFlushWorker.ts")).toContain("increment_ad_mutual_impressions_batch");
    expect(readRepoFile("supabase/functions/campaigns-action/engagementHelpers.ts")).toContain("mutual_impression_count");
    expect(readRepoFile("supabase/functions/earn-payout/engagementActions.ts")).toContain("mutual_impression_count");
    expect(readRepoFile("supabase/functions/_shared/targeting.ts")).toContain("ad.mutual_targets");

    // Submission & activation populate mutual_targets and reset mutual_impression_count on continue
    expect(readRepoFile("app/api/campaigns/submit/route.ts")).toContain("mutual_targets: resolvedMutualTargets");
    expect(readRepoFile("app/api/campaigns/create/route.ts")).toContain("mutual_targets: resolvedMutualTargets");
    expect(readRepoFile("supabase/functions/campaigns-action/manageAds.ts")).toContain("mutual_targets: resolvedMutualTargets");
    expect(readRepoFile("lib/payment/walletPayActivations.ts")).toContain("mutual_impression_count: 0");
    expect(readRepoFile("supabase/functions/_shared/paymentResourceActivator.ts")).toContain("mutual_impression_count: 0");

    // Auto-seen for ALL ads without Earn+ button (mutual ads, platform posts, non-monetized viewers) excluding owner & bookmarks
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    expect(adCardSrc).toContain("const hasEarnButton = Boolean(");
    expect(adCardSrc).toContain("const shouldAutoRecordSeen = Boolean(!isBookmarkView && !isOwner && !hasEarnButton);");
    expect(adCardSrc).toContain("shouldObserveAutoSeen: shouldAutoRecordSeen");
    expect(adCardSrc).toContain("triggerAutoSeenOnce");

    // Offscreen Mutual Ad guard: scroll-away & unmount auto-seen require hasBeenInViewRef
    const handlerSrc = readRepoFile("components/ui/AdInteractionHandler.tsx");
    expect(handlerSrc).toContain("hasBeenInViewRef.current");
    expect(handlerSrc).toContain('isMutualAd ? "unlocked" : rawStage');

    // Dashboard shows separate Paid & Mutual bars + combined Total Reach
    const myAdCardSrc = readRepoFile("components/MyAds/MyAdCard.tsx");
    expect(myAdCardSrc).toContain("Paid Delivery");
    expect(myAdCardSrc).toContain("Mutuals Seen");
    expect(myAdCardSrc).toContain("Total Reach:");
    expect(myAdCardSrc).toContain("Completes at");
  });

  it("8. Web AdCardActionBar keeps Mutual+ visible for non-mutuals after Seen/Earned, hides Earn+/Seen/Mutual+ on platform posts, and hides Mutual+ for mutuals", async () => {
    const { AdCardActionBar } = await import("../../components/ui/AdCardActionBar");
    const baseAd: any = {
      id: "ad-bar-1",
      ad_type: "business",
      ad_content: "Check this out",
      cost_per_impression: 25,
      impressions: 100,
      display_mutual_button: true,
    };
    const commonProps: any = {
      ad: baseAd,
      userEmail: "viewer@paayh.com",
      brandName: "BrandCo",
      targetLink: "https://brand.io",
      actionButtons: [],
      isOwner: false,
      isVerified: true,
      isBookmarkView: false,
      viewerProfile: { balance: 0, mutual_count: 2, mutuals: [], monetized: false },
      isProcessing: false,
      isSuspended: false,
      earnedAds: [],
      activeAction: null,
      successAction: null,
      interactionSecondsLeft: 16,
      setInteractionSecondsLeft: vi.fn(),
      interactionStage: "unlocked",
      setInteractionStage: vi.fn(),
      isTextReaderOpen: false,
      setIsTextReaderOpen: vi.fn(),
      handleAction: vi.fn(async () => {}),
      handleCtaClick: vi.fn(),
      onMarkSeen: vi.fn(async () => true),
      onAdEarn: vi.fn(async () => true),
      onAdMutual: vi.fn(async () => true),
      onShare: vi.fn(),
      showToast: vi.fn(),
      getIcon: () => null,
      getHref: () => "#",
    };

    // Case A: Non-mutual viewer AFTER auto-Seen (seenAds includes ad.id) still sees Mutual+ next to Seen
    const seenNonMutualHtml = renderToStaticMarkup(
      React.createElement(AdCardActionBar, {
        ...commonProps,
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: false,
        seenAds: [baseAd.id],
      })
    );
    expect(seenNonMutualHtml).toContain("Seen");
    expect(seenNonMutualHtml).toContain("Mutual+");
    expect(seenNonMutualHtml).not.toContain("Earn+");

    // Case B: Non-mutual viewer on admin/platform post NEVER sees Earn+, Seen, or Mutual+ even if display_mutual_button=true
    const platformNonMutualHtml = renderToStaticMarkup(
      React.createElement(AdCardActionBar, {
        ...commonProps,
        isPlatformPost: true,
        isMutualTarget: false,
        isAlreadyMutual: false,
        seenAds: [],
      })
    );
    expect(platformNonMutualHtml).not.toContain("Mutual+");
    expect(platformNonMutualHtml).not.toContain("Earn+");
    expect(platformNonMutualHtml).not.toContain("Seen");

    // Case C: Already mutual viewer never sees Mutual+ or Earn+
    const seenAlreadyMutualHtml = renderToStaticMarkup(
      React.createElement(AdCardActionBar, {
        ...commonProps,
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: true,
        seenAds: [baseAd.id],
      })
    );
    expect(seenAlreadyMutualHtml).toContain("Seen");
    expect(seenAlreadyMutualHtml).not.toContain("Mutual+");
    expect(seenAlreadyMutualHtml).not.toContain("Earn+");
  });
});
