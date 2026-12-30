import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  AD_CATEGORY_BIT,
  AUDIENCE_FLAG,
  CTA_CHANNEL_BIT,
  emptySavedAudienceSummary,
  evaluateSavedAudienceDelivery,
  extractRetargetAdvertiserId,
  formatSavedAudienceLabel,
  isSummaryFastPathEligible,
  matchesSavedAudienceRow,
  normalizeSavedAudienceFilter,
  normalizeSavedAudienceSpec,
  resolveSummaryFastPathCount,
} from "@/lib/ads/savedAudience";
import {
  ALLOWED_AD_EDIT_FIELDS,
  ALLOWED_DIRECT_AD_FIELDS,
  ALLOWED_HIGHLIGHT_EDIT_FIELDS,
} from "@/lib/admin/adminCampaignShared";
import { buildOrderedCandidateFeed } from "@/lib/feed/feedRankerAndInterleaver";
import { sanitizePublicFeedItems } from "@/lib/feed/publisherProfiles";
import { buildCompletedAdSnapshot } from "@/lib/ads/completedAdSnapshot";
import { computeAdSubmissionIntentSig } from "@/components/Ad/useAdSubmission";
import { parseEditAdPayload, restoreSelectionsFromDraft } from "@/components/Ad/adFormDraftHelpers";
import { initialFormSelections } from "@/components/Ad/useAdFormDraftAndEdit";

const ADV_UUID = "11111111-1111-4111-8111-111111111111";
const SPOOF_UUID = "99999999-9999-4999-8999-999999999999";
const VIEWER_UUID = "22222222-2222-4222-8222-222222222222";
const ROOT = process.cwd();
const readRepo = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Saved Audience History & Retargeting — domain helpers", () => {
  it("normalizes filters safely, clamps bounds, and clears contradictory exclude bits", () => {
    const f = normalizeSavedAudienceFilter({
      includeMask: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA | 4096,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA | AUDIENCE_FLAG.BOOKMARKED,
      ctaMask: CTA_CHANNEL_BIT.whatsapp | 8192,
      categoryMask: AD_CATEGORY_BIT.product_sales | 128,
      recencyDays: 999,
      minViews: 0,
    });
    expect(f.includeMask).toBe(AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA);
    expect(f.excludeMask & AUDIENCE_FLAG.CLICKED_CTA).toBe(0);
    expect(f.excludeMask & AUDIENCE_FLAG.BOOKMARKED).toBe(AUDIENCE_FLAG.BOOKMARKED);
    expect(f.ctaMask).toBe(CTA_CHANNEL_BIT.whatsapp);
    expect(f.categoryMask).toBe(AD_CATEGORY_BIT.product_sales);
    expect(f.recencyDays).toBe(365);
    expect(f.minViews).toBe(1);
  });

  it("overrides spoofed client advertiserId with serverAdvertiserId and rejects invalid mode", () => {
    expect(normalizeSavedAudienceSpec({ mode: "off" }, { serverAdvertiserId: ADV_UUID })).toBeNull();
    expect(normalizeSavedAudienceSpec({ mode: "hacked" }, { serverAdvertiserId: ADV_UUID })).toBeNull();
    expect(normalizeSavedAudienceSpec(null, { serverAdvertiserId: ADV_UUID })).toBeNull();

    const spec = normalizeSavedAudienceSpec(
      {
        mode: "custom",
        advertiserId: SPOOF_UUID,
        targetCount: 500,
        savedFrequencyCap: 3,
        includeNew: true,
        includeMask: AUDIENCE_FLAG.VIEWED,
        excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      },
      { serverAdvertiserId: ADV_UUID }
    );
    expect(spec).not.toBeNull();
    expect(spec?.advertiserId).toBe(ADV_UUID);
    expect(spec?.mode).toBe("custom");
    expect(spec?.targetCount).toBe(500);
    expect(spec?.savedFrequencyCap).toBe(3);
    expect(spec?.includeNew).toBe(true);
    expect(formatSavedAudienceLabel(spec)).toBe("500 saved + new · 3x");
  });

  it("uses O(1) summary fast-path for all single-variable presets and returns null for combos", () => {
    const summary = {
      ...emptySavedAudienceSummary(),
      totalCount: 1000,
      viewedCount: 950,
      clickedCtaCount: 120,
      noCtaClickCount: 830,
      bookmarkedCount: 80,
      pinnedCount: 15,
      pitchRequestedCount: 25,
      pitchedCount: 10,
      inquiryBoughtCount: 5,
      inquiryTalkingCount: 7,
      inquiryNotYetCount: 9,
      polledCount: 40,
      sharedCount: 30,
    };

    expect(resolveSummaryFastPathCount(normalizeSavedAudienceFilter({}), summary)).toBe(1000);
    expect(
      resolveSummaryFastPathCount(
        normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.VIEWED, excludeMask: AUDIENCE_FLAG.CLICKED_CTA }),
        summary
      )
    ).toBe(830);
    expect(
      resolveSummaryFastPathCount(normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.BOOKMARKED }), summary)
    ).toBe(80);
    expect(
      resolveSummaryFastPathCount(normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.PINNED }), summary)
    ).toBe(15);
    expect(
      resolveSummaryFastPathCount(normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.PITCHED }), summary)
    ).toBe(10);
    expect(
      resolveSummaryFastPathCount(
        normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.BOOKMARKED, ctaMask: CTA_CHANNEL_BIT.whatsapp }),
        summary
      )
    ).toBeNull();
    expect(
      resolveSummaryFastPathCount(
        normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.VIEWED, recencyDays: 30 }),
        summary
      )
    ).toBeNull();
    expect(
      resolveSummaryFastPathCount(
        normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.VIEWED, minViews: 2 }),
        summary
      )
    ).toBeNull();
  });

  it("matches viewers across flags, CTA channels, categories, minViews, and recency window", () => {
    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const row = {
      advertiserId: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.BOOKMARKED | AUDIENCE_FLAG.PINNED,
      ctaMask: 0,
      categoryMask: AD_CATEGORY_BIT.product_sales,
      viewCount: 3,
      lastSeenAt: "2026-12-20T12:00:00Z",
    };

    const nonCtaBookmarked = normalizeSavedAudienceFilter({
      includeMask: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.BOOKMARKED,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      categoryMask: AD_CATEGORY_BIT.product_sales,
      recencyDays: 14,
      minViews: 2,
    });
    expect(matchesSavedAudienceRow(nonCtaBookmarked, row, nowMs)).toBe(true);

    // Fails recency if older than 7 days
    expect(matchesSavedAudienceRow({ ...nonCtaBookmarked, recencyDays: 7 }, row, nowMs)).toBe(false);
    // Fails minViews
    expect(matchesSavedAudienceRow({ ...nonCtaBookmarked, minViews: 4 }, row, nowMs)).toBe(false);
    // Fails CTA channel requirement
    expect(matchesSavedAudienceRow({ ...nonCtaBookmarked, ctaMask: CTA_CHANNEL_BIT.whatsapp }, row, nowMs)).toBe(false);
    // Fails if clicked CTA
    expect(
      matchesSavedAudienceRow(nonCtaBookmarked, { ...row, flags: row.flags | AUDIENCE_FLAG.CLICKED_CTA }, nowMs)
    ).toBe(false);
    // Fails if null row or invalid timestamp
    expect(matchesSavedAudienceRow(nonCtaBookmarked, null, nowMs)).toBe(false);
    expect(matchesSavedAudienceRow({ ...nonCtaBookmarked, recencyDays: 30 }, { ...row, lastSeenAt: "bad-date" }, nowMs)).toBe(
      false
    );
  });

  it("enforces delivery mode, custom count cap, frequency cap, and Stage 1/2 auto-broadening", () => {
    const matchedRow = {
      advertiserId: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      ctaMask: 0,
      categoryMask: AD_CATEGORY_BIT.business,
      viewCount: 2,
      lastSeenAt: "2026-12-27T00:00:00Z",
    };

    // mode = all: saved viewer prioritized w/ cap override, non-saved blocked at Stage 0, admitted at Stage 1
    const allSpec = {
      mode: "all",
      includeMask: AUDIENCE_FLAG.VIEWED,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      savedFrequencyCap: 4,
      includeNew: false,
    };
    const savedHit = evaluateSavedAudienceDelivery({
      rawSpec: allSpec,
      viewerMatch: matchedRow,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 100,
      broadeningStage: 0,
    });
    expect(savedHit).toEqual({
      eligible: true,
      isSavedViewer: true,
      bypassTargeting: true,
      prioritize: true,
      effectiveCapOverride: 4,
    });

    const coldStage0 = evaluateSavedAudienceDelivery({
      rawSpec: allSpec,
      viewerMatch: null,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 100,
      broadeningStage: 0,
    });
    expect(coldStage0.eligible).toBe(false);

    const coldStage1 = evaluateSavedAudienceDelivery({
      rawSpec: allSpec,
      viewerMatch: null,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 100,
      broadeningStage: 1,
    });
    expect(coldStage1.eligible).toBe(true);
    expect(coldStage1.isSavedViewer).toBe(false);

    // mode = custom (targetCount = 50): fresh saved blocked once enrolled >= 50 unless includeNew or broadening
    const customSpec = {
      mode: "custom",
      targetCount: 50,
      includeNew: false,
      savedFrequencyCap: 3,
      includeMask: AUDIENCE_FLAG.VIEWED,
    };
    expect(
      evaluateSavedAudienceDelivery({
        rawSpec: customSpec,
        viewerMatch: matchedRow,
        alreadyEnrolledViews: 0,
        savedEnrolledCount: 50,
        broadeningStage: 0,
      }).eligible
    ).toBe(false);

    // Already-enrolled saved viewer keeps finishing their 3x cap even when targetCount is full
    expect(
      evaluateSavedAudienceDelivery({
        rawSpec: customSpec,
        viewerMatch: { ...matchedRow, flags: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA },
        alreadyEnrolledViews: 1,
        savedEnrolledCount: 50,
        broadeningStage: 0,
      })
    ).toMatchObject({ eligible: true, isSavedViewer: true, effectiveCapOverride: 3 });

    // mode = all_plus_new: cold viewers allowed at Stage 0
    expect(
      evaluateSavedAudienceDelivery({
        rawSpec: { mode: "all_plus_new", savedFrequencyCap: 2, includeNew: true },
        viewerMatch: null,
        alreadyEnrolledViews: 0,
        savedEnrolledCount: 0,
        broadeningStage: 0,
      })
    ).toEqual({
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    });
  });
});

describe("Saved Audience Feed ranking & privacy sanitization", () => {
  const nowMs = Date.parse("2026-12-28T12:00:00Z");
  const todayDate = "2026-12-28";

  it("prioritizes matched saved-audience retarget ads, bypasses Stage 0 mismatch, respects own-ad block & broadening", () => {
    const retargetAd = {
      id: "ad-retarget",
      user_email: "adv@example.com",
      ad_type: "business",
      country: "United Kingdom", // deliberately different from viewer country
      interest: ["Luxury"],
      impressions: 1000,
      impression_count: 10,
      user_frequency_cap: 1,
      campaign_days: 5,
      created_at: "2026-12-28T08:00:00Z",
      approved_at: "2026-12-28T08:00:00Z",
      cost_per_impression: 10,
      retarget_spec: {
        mode: "all",
        includeMask: AUDIENCE_FLAG.VIEWED,
        excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
        anyMask: 0,
        ctaMask: 0,
        categoryMask: 0,
        recencyDays: null,
        minViews: 1,
        targetCount: null,
        includeNew: false,
        savedFrequencyCap: 3,
        advertiserId: ADV_UUID,
      },
      saved_audience_enrolled: 0,
    };

    const freshAd = {
      id: "ad-fresh",
      user_email: "other@example.com",
      ad_type: "business",
      country: "Nigeria",
      targeting_all: true,
      impressions: 1000,
      impression_count: 5,
      user_frequency_cap: 1,
      campaign_days: 5,
      created_at: "2026-12-28T10:00:00Z",
      approved_at: "2026-12-28T10:00:00Z",
      cost_per_impression: 50,
    };

    const viewerProfile = { country: "Nigeria", interest: ["Sports"] };
    const matchedMap = new Map([
      [
        ADV_UUID,
        {
          advertiserId: ADV_UUID,
          flags: AUDIENCE_FLAG.VIEWED,
          ctaMask: 0,
          categoryMask: AD_CATEGORY_BIT.business,
          viewCount: 1,
          lastSeenAt: "2026-12-27T10:00:00Z",
        },
      ],
    ]);

    // Saved viewer sees retarget ad FIRST even with country/interest mismatch
    const savedFeed = buildOrderedCandidateFeed({
      rawAds: [freshAd, retargetAd],
      viewerProfile,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs,
      savedAudienceMatches: matchedMap,
    });
    expect(savedFeed.orderedCandidateAds.map((a) => a.id)).toEqual(["ad-retarget", "ad-fresh"]);

    // Non-saved viewer at Stage 0 does NOT see mode="all" retarget ad
    const coldFeed = buildOrderedCandidateFeed({
      rawAds: [freshAd, retargetAd],
      viewerProfile,
      emailKey: "stranger@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs,
      savedAudienceMatches: new Map(),
    });
    expect(coldFeed.orderedCandidateAds.map((a) => a.id)).toEqual(["ad-fresh"]);

    // Advertiser never sees their own retarget ad even if bypassTargeting would match
    const selfFeed = buildOrderedCandidateFeed({
      rawAds: [retargetAd],
      viewerProfile,
      emailKey: "adv@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs,
      savedAudienceMatches: matchedMap,
    });
    expect(selfFeed.orderedCandidateAds).toEqual([]);

    // Saved viewer with 2 views still sees retarget ad under savedFrequencyCap=3 (even though base user_frequency_cap=1)
    const savedRepeatFeed = buildOrderedCandidateFeed({
      rawAds: [retargetAd],
      viewerProfile,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(["ad-retarget"]),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map([
        [
          "ad-retarget",
          {
            view_count: 2,
            today_view_count: 0,
            last_viewed_at: "2026-12-26T00:00:00Z",
          },
        ],
      ]),
      todayPacingMap: {},
      todayDate,
      nowMs,
      savedAudienceMatches: matchedMap,
    });
    expect(savedRepeatFeed.orderedCandidateAds.map((a) => a.id)).toEqual(["ad-retarget"]);

    // Once saved viewer reaches savedFrequencyCap=3, it stops serving
    const savedCappedFeed = buildOrderedCandidateFeed({
      rawAds: [retargetAd],
      viewerProfile,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map([
        [
          "ad-retarget",
          {
            view_count: 3,
            today_view_count: 0,
            last_viewed_at: "2026-12-26T00:00:00Z",
          },
        ],
      ]),
      todayPacingMap: {},
      todayDate,
      nowMs,
      savedAudienceMatches: matchedMap,
    });
    expect(savedCappedFeed.orderedCandidateAds).toEqual([]);
  });

  it("strips retarget_spec and saved_audience_enrolled on BOTH Web and Edge public feed sanitizers", async () => {
    const rawAd = {
      id: "ad-priv-1",
      user_email: "adv@example.com",
      ad_content: "Hi",
      retarget_spec: { mode: "all", advertiserId: ADV_UUID, includeMask: 4 },
      saved_audience_enrolled: 42,
    };
    const webRes = sanitizePublicFeedItems([rawAd], {}, { viewerEmail: "v@example.com" });
    expect("retarget_spec" in webRes.items[0]).toBe(false);
    expect("saved_audience_enrolled" in webRes.items[0]).toBe(false);

    vi.resetModules();
    vi.doMock("../../supabase/functions/_shared/crypto.ts", () => ({
      decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
    }));
    vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
      isAdminEmail: () => false,
    }));
    vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
      upstashPipeline: vi.fn(async () => []),
    }));
    const edgeProfilesPath = "../../supabase/functions/campaigns-action/feedProfiles.ts";
    const edgeMod = (await import(/* @vite-ignore */ edgeProfilesPath)) as {
      sanitizeEdgePublicFeedItems: (items: Array<Record<string, unknown>>, v: string) => Promise<Array<Record<string, unknown>>>;
    };
    const edgeRes = await edgeMod.sanitizeEdgePublicFeedItems([rawAd], "v@example.com");
    expect("retarget_spec" in edgeRes[0]).toBe(false);
    expect("saved_audience_enrolled" in edgeRes[0]).toBe(false);
  });

  it("preserves retarget_spec and saved_audience_enrolled in completedAdSnapshot (Web + Edge)", async () => {
    const row = {
      id: "ad-snap-1",
      retarget_spec: { mode: "custom", targetCount: 100, savedFrequencyCap: 2, advertiserId: ADV_UUID },
      saved_audience_enrolled: 77,
    };
    const webSnap = buildCompletedAdSnapshot(row);
    expect(webSnap.retarget_spec).toEqual(row.retarget_spec);
    expect(webSnap.saved_audience_enrolled).toBe(77);

    const edgeSnapPath = "../../supabase/functions/_shared/completedAdSnapshot.ts";
    const edgeMod = (await import(/* @vite-ignore */ edgeSnapPath)) as {
      buildCompletedAdSnapshot: (r: Record<string, unknown>) => Record<string, unknown>;
    };
    const edgeSnap = edgeMod.buildCompletedAdSnapshot(row);
    expect(edgeSnap.retarget_spec).toEqual(row.retarget_spec);
    expect(edgeSnap.saved_audience_enrolled).toBe(77);
  });
});

describe("API route /api/campaigns/saved-audience security & privacy", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("rejects unauthenticated requests with 401 and ignores spoofed advertiserId on POST", async () => {
    const rpcSpy = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "get_advertiser_audience_summary") {
        return {
          data: { totalCount: 1200, viewedCount: 1100, noCtaClickCount: 900, bookmarkedCount: 55 },
          error: null,
        };
      }
      if (name === "get_advertiser_audience_count") {
        return { data: { count: 42, isEstimate: false, capped: false }, error: null };
      }
      return { data: null, error: { code: "42883", message: `unexpected ${name} ${JSON.stringify(args)}` } };
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => ADV_UUID),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy },
      supabaseReadOnly: { rpc: rpcSpy },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));

    const route = await import("@/app/api/campaigns/saved-audience/route");
    const unauthGet = await route.GET(new NextRequest("http://localhost/api/campaigns/saved-audience"));
    expect(unauthGet.status).toBe(401);
    const unauthPost = await route.POST(
      new NextRequest("http://localhost/api/campaigns/saved-audience", {
        method: "POST",
        body: JSON.stringify({ includeMask: 4 }),
      })
    );
    expect(unauthPost.status).toBe(401);

    // Authenticated user with spoofed advertiserId -> MUST use session owner ADV_UUID
    const authMod = await import("@/lib/authHelper");
    vi.mocked(authMod.getAuthenticatedEmail).mockResolvedValue("owner@example.com");

    const okGet = await route.GET(new NextRequest("http://localhost/api/campaigns/saved-audience"));
    expect(okGet.status).toBe(200);
    const getJson = await okGet.json();
    expect(getJson.summary.totalCount).toBe(1200);
    expect(JSON.stringify(getJson)).not.toContain("owner@example.com");
    expect(JSON.stringify(getJson)).not.toContain(ADV_UUID);

    const okPost = await route.POST(
      new NextRequest("http://localhost/api/campaigns/saved-audience", {
        method: "POST",
        body: JSON.stringify({
          advertiserId: SPOOF_UUID,
          includeMask: AUDIENCE_FLAG.BOOKMARKED,
          ctaMask: CTA_CHANNEL_BIT.whatsapp,
        }),
      })
    );
    expect(okPost.status).toBe(200);
    const postJson = await okPost.json();
    expect(postJson.count).toBe(42);
    expect(JSON.stringify(postJson)).not.toContain(SPOOF_UUID);
    expect(rpcSpy).toHaveBeenCalledWith("get_advertiser_audience_count", expect.objectContaining({
      p_advertiser_id: ADV_UUID,
    }));
  });
});

describe("Edge savedAudience parity & submission helpers", () => {
  it("keeps Edge handler auth-scoped and matches draft/intent helper contracts", async () => {
    vi.resetModules();
    const rpcSpy = vi.fn(async () => ({
      data: { total_count: 300, viewed_count: 280, clicked_cta_count: 30, no_cta_click_count: 250 },
      error: null,
    }));
    vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
      errorResponse: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
      jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    }));
    vi.doMock("../../supabase/functions/_shared/userIdResolver.ts", () => ({
      resolveUserIdByEmailEdge: vi.fn(async () => ADV_UUID),
    }));
    const edgeHandlerPath = "../../supabase/functions/campaigns-action/savedAudience.ts";
    const edgeMod = (await import(/* @vite-ignore */ edgeHandlerPath)) as {
      handleSavedAudienceSummaryEdge: (db: unknown, email: string) => Promise<Response>;
      handleSavedAudienceCountEdge: (db: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
    };

    const sumRes = await edgeMod.handleSavedAudienceSummaryEdge({ rpc: rpcSpy }, "owner@example.com");
    const sumJson = await sumRes.json();
    expect(sumJson.summary.noCtaClickCount).toBe(250);

    const cntRes = await edgeMod.handleSavedAudienceCountEdge(
      { rpc: rpcSpy },
      "owner@example.com",
      { advertiserId: SPOOF_UUID, includeMask: AUDIENCE_FLAG.VIEWED, excludeMask: AUDIENCE_FLAG.CLICKED_CTA }
    );
    const cntJson = await cntRes.json();
    expect(cntJson.count).toBe(250);
    expect(rpcSpy).toHaveBeenCalledWith("get_advertiser_audience_summary", { p_advertiser_id: ADV_UUID });

    // Intent signature changes when retargetSpec changes
    const baseSig = computeAdSubmissionIntentSig({
      editingId: null,
      adType: "business",
      totalCost: 1000,
      costPerImpression: 10,
      isBiddingEnabled: false,
      bidPrice: 0,
      isAiContent: false,
      paymentMethod: "card",
      formSelections: initialFormSelections,
    });
    const retargetSig = computeAdSubmissionIntentSig({
      editingId: null,
      adType: "business",
      totalCost: 1000,
      costPerImpression: 10,
      isBiddingEnabled: false,
      bidPrice: 0,
      isAiContent: false,
      paymentMethod: "card",
      formSelections: {
        ...initialFormSelections,
        retargetSpec: {
          mode: "all_plus_new",
          includeMask: AUDIENCE_FLAG.VIEWED,
          anyMask: 0,
          excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
          ctaMask: 0,
          categoryMask: 0,
          recencyDays: null,
          minViews: 1,
          targetCount: null,
          includeNew: true,
          savedFrequencyCap: 2,
        },
      },
    });
    expect(retargetSig).not.toBe(baseSig);

    // Draft & Edit restore normalize retargetSpec cleanly
    const restored = restoreSelectionsFromDraft(
      initialFormSelections,
      "business",
      { retargetSpec: { mode: "all", savedFrequencyCap: 4, includeMask: AUDIENCE_FLAG.PINNED } as any },
      initialFormSelections.actionDetails
    );
    expect(restored.retargetSpec).toMatchObject({ mode: "all", savedFrequencyCap: 4, includeMask: AUDIENCE_FLAG.PINNED });

    const parsedEdit = parseEditAdPayload(
      {
        ad: {
          id: "ad-edit-1",
          ad_type: "business",
          retarget_spec: { mode: "custom", targetCount: 200, savedFrequencyCap: 3, advertiserId: ADV_UUID },
        },
      },
      "business",
      "Nigeria"
    );
    expect(parsedEdit.buildSelections(initialFormSelections).retargetSpec).toMatchObject({
      mode: "custom",
      targetCount: 200,
      savedFrequencyCap: 3,
      advertiserId: ADV_UUID,
    });
  });

  it("enforces SQL migration invariants (no emails, RLS, concurrent index outside TX, trigger coverage, lock guard)", () => {
    const sql = readRepo("supabase/migrations/20261229000000_saved_audience_history.sql");
    const idxSql = readRepo("supabase/migrations/20261229000100_saved_audience_concurrent_indexes.sql");

    // No email columns in the new tables (strip SQL line comments first)
    const tableBlocks = sql.split("-- 4. Ad lifecycle")[0].replace(/--[^\r\n]*/g, "");
    expect(tableBlocks).not.toMatch(/\buser_email\b|\bemail\b/i);

    // Strict RLS + service_role grants
    expect(sql).toContain("ALTER TABLE public.advertiser_audience ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("REVOKE ALL ON TABLE public.advertiser_audience FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT ALL ON TABLE public.advertiser_audience TO service_role;");

    // All 5 interaction triggers registered
    expect(sql).toContain("ON public.ad_impressions");
    expect(sql).toContain("ON public.ad_cta_clicks");
    expect(sql).toContain("ON public.ad_bookmarks");
    expect(sql).toContain("ON public.ad_pitch_requests");
    expect(sql).toContain("ON public.ad_inquiry_outcomes");

    // Non-blocking flush advisory lock guard
    expect(sql).toContain("pg_try_advisory_xact_lock");

    // Partial index predicate matches query predicate verbatim
    expect(sql).toContain("AND (a.flags::INT & 2046) <> 0");
    expect(idxSql).toContain("WHERE (flags::INT & 2046) <> 0;");

    // All users email lookups must match partial idx_users_lower_email (no lower(trim(u.email)))
    expect(sql).not.toMatch(/lower\(trim\(u\.email\)\)/i);
    expect(sql).toContain("u.email IS NOT NULL AND u.email <> '' AND lower(u.email) =");

    // Lock order invariant in trg_saved_aud_from_impression: apply event BEFORE ad_saved_audience_shards
    const impTrg = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_impression()"),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_cta_click()")
    );
    expect(impTrg.indexOf("PERFORM public.apply_advertiser_audience_event")).toBeLessThan(
      impTrg.indexOf("INSERT INTO public.ad_saved_audience_shards")
    );

    // Pitch trigger resolves category_mask from ad_id
    const pitchTrg = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_pitch()"),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_inquiry()")
    );
    expect(pitchTrg).toContain("resolve_ad_owner_info(NEW.ad_id)");
    expect(pitchTrg).toContain("public.paayh_ad_category_bit(v_ad_type)");

    // GDPR viewer delete decrements advertiser stats shards
    const delFn = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.delete_advertiser_audience_for_user("));
    expect(delFn).toContain("INSERT INTO public.advertiser_audience_stats_shards");
    expect(delFn).toContain("-da.total_c");

    // Recency & immutable first_seen_at columns returned and indexed for viewer reverse lookup + recent ordering
    expect(sql).toContain("first_seen_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())");
    expect(sql).toContain("last_engaged_at TIMESTAMPTZ");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.paayh_saved_audience_row_matches(JSONB, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ);");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.paayh_saved_audience_row_matches(JSONB, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;");
    expect(sql).toContain("IF p_cutoff_at IS NOT NULL THEN");
    expect(sql).toContain("IF p_first_seen_at IS NULL OR p_first_seen_at >= p_cutoff_at THEN");
    expect(sql).toContain("v_existing_row.first_seen_at");
    expect(sql).toContain("v_owner.created_at");
    expect(sql).toContain("a.first_seen_at");
    // UPDATE inside apply_advertiser_audience_event MUST NOT overwrite first_seen_at
    const applyFn = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.apply_advertiser_audience_event("),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_impression()")
    );
    const applyUpdate = applyFn.slice(applyFn.indexOf("UPDATE public.advertiser_audience a"));
    expect(applyUpdate.split("WHERE")[0]).not.toContain("first_seen_at");
    expect(idxSql).toContain("INCLUDE (flags, cta_mask, category_mask, view_count, last_seen_at, last_engaged_at, first_seen_at)");
    expect(idxSql).toContain("idx_advertiser_audience_viewer_recent");

    // Concurrent index migration stays outside BEGIN/COMMIT
    expect(idxSql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(idxSql).not.toMatch(/^\s*COMMIT\s*;/im);
    expect(idxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS");

    // Unused variable guard sanity in test
    expect(VIEWER_UUID).toBeTruthy();
  });

  it("prevents cold-viewer escalation, aligns engaged recency, keeps admin allowlists exact, and falls back in Edge feedAds", async () => {
    const nowMs = Date.parse("2026-12-28T12:00:00Z");

    // 1. Cold viewer with 1 view in all_plus_new / custom+includeNew must NOT escalate to savedFrequencyCap
    const allPlusNew = {
      mode: "all_plus_new",
      includeMask: AUDIENCE_FLAG.BOOKMARKED,
      savedFrequencyCap: 5,
    };
    const coldSeenOnce = evaluateSavedAudienceDelivery({
      rawSpec: allPlusNew,
      viewerMatch: null,
      alreadyEnrolledViews: 1,
      savedEnrolledCount: 0,
      broadeningStage: 0,
      nowMs,
    });
    expect(coldSeenOnce).toEqual({
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    });

    const customPlusNew = {
      mode: "custom",
      targetCount: 50,
      includeNew: true,
      includeMask: AUDIENCE_FLAG.VIEWED,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      savedFrequencyCap: 4,
    };
    expect(
      evaluateSavedAudienceDelivery({
        rawSpec: customPlusNew,
        viewerMatch: {
          advertiserId: ADV_UUID,
          flags: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA,
          ctaMask: CTA_CHANNEL_BIT.whatsapp,
          categoryMask: AD_CATEGORY_BIT.business,
          viewCount: 2,
          lastSeenAt: "2026-12-27T00:00:00Z",
        },
        alreadyEnrolledViews: 1,
        savedEnrolledCount: 10,
        broadeningStage: 0,
        nowMs,
      })
    ).toMatchObject({ isSavedViewer: false, bypassTargeting: false, effectiveCapOverride: null });

    // 2. Saved-only viewer who trips excludeMask stops receiving "No CTA click" retarget ad
    const noCtaOnly = {
      mode: "all",
      includeMask: AUDIENCE_FLAG.VIEWED,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      savedFrequencyCap: 3,
      includeNew: false,
    };
    expect(
      evaluateSavedAudienceDelivery({
        rawSpec: noCtaOnly,
        viewerMatch: {
          advertiserId: ADV_UUID,
          flags: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA,
          ctaMask: CTA_CHANNEL_BIT.website,
          categoryMask: AD_CATEGORY_BIT.business,
          viewCount: 2,
          lastSeenAt: "2026-12-27T00:00:00Z",
        },
        alreadyEnrolledViews: 1,
        savedEnrolledCount: 5,
        broadeningStage: 0,
        nowMs,
      }).eligible
    ).toBe(false);

    // 3. Engaged recency uses lastEngagedAt (not lastSeenAt) to match SQL partial index
    const clicked7d = normalizeSavedAudienceFilter({
      includeMask: AUDIENCE_FLAG.CLICKED_CTA,
      recencyDays: 7,
    });
    expect(
      matchesSavedAudienceRow(
        clicked7d,
        {
          advertiserId: ADV_UUID,
          flags: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA,
          ctaMask: CTA_CHANNEL_BIT.whatsapp,
          categoryMask: AD_CATEGORY_BIT.business,
          viewCount: 5,
          lastSeenAt: "2026-12-27T12:00:00Z",
          lastEngagedAt: "2026-11-01T12:00:00Z",
        },
        nowMs
      )
    ).toBe(false);

    // 4. Multi-variable filter is ineligible for summary fast-path (avoids extra DB RTT)
    expect(isSummaryFastPathEligible(clicked7d)).toBe(false);
    expect(isSummaryFastPathEligible(normalizeSavedAudienceFilter({ includeMask: AUDIENCE_FLAG.PINNED }))).toBe(true);
    expect(extractRetargetAdvertiserId({ retarget_spec: { advertiserId: ADV_UUID } })).toBe(ADV_UUID);

    // 5. seenAdIdsSet with missing imp caps savedFrequencyCap=1 (no infinite loop)
    const oneXRetargetAd = {
      id: "ad-retarget-1x",
      user_email: "adv@example.com",
      ad_type: "business",
      country: "Nigeria",
      impressions: 1000,
      impression_count: 10,
      user_frequency_cap: 1,
      campaign_days: 5,
      created_at: "2026-12-28T08:00:00Z",
      approved_at: "2026-12-28T08:00:00Z",
      cost_per_impression: 10,
      retarget_spec: {
        mode: "all",
        includeMask: AUDIENCE_FLAG.VIEWED,
        excludeMask: 0,
        anyMask: 0,
        ctaMask: 0,
        categoryMask: 0,
        recencyDays: null,
        minViews: 1,
        targetCount: null,
        includeNew: false,
        savedFrequencyCap: 1,
        advertiserId: ADV_UUID,
      },
    };
    const seenMissingImpFeed = buildOrderedCandidateFeed({
      rawAds: [oneXRetargetAd],
      viewerProfile: { country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(["ad-retarget-1x"]),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: "2026-12-28",
      nowMs,
      savedAudienceMatches: new Map([
        [
          ADV_UUID,
          {
            advertiserId: ADV_UUID,
            flags: AUDIENCE_FLAG.VIEWED,
            ctaMask: 0,
            categoryMask: AD_CATEGORY_BIT.business,
            viewCount: 1,
            lastSeenAt: "2026-12-27T00:00:00Z",
          },
        ],
      ]),
    });
    expect(seenMissingImpFeed.orderedCandidateAds).toEqual([]);

    // 6. Admin allowlists preserve retarget_spec for ads ONLY (never highlights)
    expect(ALLOWED_AD_EDIT_FIELDS).toContain("retarget_spec");
    expect(ALLOWED_DIRECT_AD_FIELDS).toContain("retarget_spec");
    expect(ALLOWED_HIGHLIGHT_EDIT_FIELDS).not.toContain("retarget_spec");

    // 7. Pure ranker does not import savedAudienceServer; Edge feedAds has 42703 fallback
    expect(readRepo("lib/feed/feedRankerAndInterleaver.ts")).not.toContain("savedAudienceServer");
    const edgeFeedSrc = readRepo("supabase/functions/campaigns-action/feedAds.ts");
    expect(edgeFeedSrc).toContain("EDGE_AD_SELECT_FIELDS_FALLBACK");
    expect((edgeFeedSrc.match(/isMissingRetargetColErrEdge/g) || []).length).toBeGreaterThanOrEqual(5);

    // 8. Saved audience multi-variable count RPC takes 1 RTT (skips get_advertiser_audience_summary)
    vi.resetModules();
    const rpcSpy = vi.fn(async (name: string) => {
      if (name === "get_advertiser_audience_count") {
        return { data: { count: 17, isEstimate: false, capped: false }, error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy },
      supabaseReadOnly: { rpc: rpcSpy },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));
    const srvMod = await import("@/lib/ads/savedAudienceServer");
    const cntRes = await srvMod.getSavedAudienceFilteredCount(ADV_UUID, clicked7d);
    expect(cntRes).toEqual({ count: 17, isEstimate: false, capped: false, available: true });
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith("get_advertiser_audience_count", expect.any(Object));
  });
});

describe("Follow-up migration 20261229000200, claim cap enforcement & GDPR erasure wiring", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enforces hybrid savedFrequencyCap and bounded GDPR cleanup invariants in 20261229000200 SQL", () => {
    const sql = readRepo("supabase/migrations/20261229000200_saved_audience_claim_cap_and_gdpr.sql");
    const claimIdx = sql.indexOf("CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(");
    const deactIdx = sql.indexOf("CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(");
    expect(deactIdx).toBeGreaterThan(-1);
    expect(claimIdx).toBeGreaterThan(deactIdx);

    const deactSql = sql.slice(deactIdx, claimIdx);
    const claimSql = sql.slice(claimIdx);

    // Exact signatures, security settings, and service_role grants preserved
    expect(deactSql).toContain("SET search_path = pg_catalog, public, extensions, pg_temp");
    expect(deactSql).toContain("SET statement_timeout = '30s'");
    expect(deactSql).toContain("SET lock_timeout = '3s'");
    expect(deactSql).toContain("REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;");
    expect(deactSql).toContain("GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT, BOOLEAN) TO service_role;");
    expect(deactSql).toContain("ADMIN_PROTECTED");
    expect(deactSql).toContain("to_regprocedure('public.delete_advertiser_audience_for_user(uuid,integer)')");
    expect(deactSql).toContain("public.delete_advertiser_audience_for_user(v_user_row.id, 5000)");
    expect(deactSql).toContain("WHEN undefined_table OR undefined_function OR lock_not_available OR query_canceled THEN");
    expect(deactSql).toContain("'saved_audience_cleaned', v_saved_aud_cleaned");
    expect(deactSql).toContain("'has_more_saved_audience', v_saved_aud_has_more");
    // Immutable ledger tables still never mutated/deleted in deactivate_user_atomic
    expect(deactSql).not.toMatch(/DELETE\s+FROM\s+public\.(?:ledger_entries|ledger_hmac_seals|wallet_atomic_ops)/i);
    expect(deactSql).not.toMatch(/UPDATE\s+public\.(?:ledger_entries|ledger_hmac_seals|wallet_atomic_ops)/i);

    expect(claimSql).toContain("SET search_path = pg_catalog, public, pg_temp");
    expect(claimSql).toContain("SET statement_timeout = '10s'");
    expect(claimSql).toContain("SET lock_timeout = '2s'");
    expect(claimSql).toContain("REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;");
    expect(claimSql).toContain("GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;");

    // Null-safe retarget_spec reads, advertiser ownership check, PK lookup & paayh_saved_audience_row_matches
    expect(claimSql).toContain("to_jsonb(addsactive)->'retarget_spec'");
    expect(claimSql).toContain("to_jsonb(ca)->'retarget_spec'");
    expect(claimSql).toContain("jsonb_typeof(v_ad_retarget_spec) = 'object'");
    expect(claimSql).toContain("AND v_retarget_adv_id = v_expected_adv_id");
    expect(claimSql).toContain("AND v_retarget_adv_id <> v_claimant_id_pre");
    expect(claimSql).toContain("to_regprocedure('public.paayh_saved_audience_row_matches(jsonb,smallint,smallint,smallint,integer,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone)')");
    expect(claimSql).toContain("FROM public.advertiser_audience a");
    expect(claimSql).toContain("a.first_seen_at");
    expect(claimSql).toContain("v_aud_first_seen_at");
    expect(claimSql).toContain("v_ad_created_at");
    expect(claimSql).toContain("public.paayh_saved_audience_row_matches(");
    expect(claimSql).toContain("LEAST(5000000, GREATEST(v_effective_cap, GREATEST(1, COALESCE(v_user_freq_cap, 1)), v_saved_freq_cap))");
    expect(claimSql).toContain("IF v_saved_daily_cap > v_daily_user_cap OR v_effective_cap > v_cohort_cap THEN");
    expect(claimSql).toContain("IF NOT v_is_saved_match");
    // Cohort counters remain isolated on v_cohort_cap (cold viewer cap)
    expect(claimSql).toContain("effective_cap = v_cohort_cap");
    expect(claimSql).toContain("IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_cohort_cap > 1 THEN");
    expect(claimSql).toContain("IF NOT v_skip_progress AND v_cohort_cap > 1 AND v_counter_locked THEN");
    // Custom targetCount guard prevents over-enrolling fresh saved viewers
    expect(claimSql).toContain("v_retarget_mode = 'custom'");
    expect(claimSql).toContain("IF v_saved_enrolled_now >= v_retarget_target_count THEN");
    // Rec #28 invariants preserved: no notifications insert inside claim_ad_earning_atomic, no ad_cohort advisory lock
    expect(claimSql).not.toContain("pg_advisory_xact_lock");
    expect(claimSql).not.toMatch(/INSERT\s+INTO\s+public\.notifications/i);
  });

  it("claimProcessor honors savedFrequencyCap for matched saved viewers and keeps base cap for cold/excluded/null ads", async () => {
    const runScenario = async (opts: {
      retargetSpec: Record<string, unknown> | null;
      matchRow: Record<string, unknown> | null;
      nowMs: number;
      lastEarnedIso: string;
      userFreqCap?: number;
      campaignDays?: number;
    }) => {
      vi.resetModules();
      const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const rpcMock = vi.fn(async (name: string, args: Record<string, unknown>) => {
        rpcCalls.push({ name, args });
        if (name === "match_viewer_saved_audiences") {
          return { data: opts.matchRow ? [opts.matchRow] : [], error: null };
        }
        if (name === "claim_ad_earning_atomic") {
          return {
            data: {
              success: true,
              balance: 100,
              clicks: 600,
              net_credited: 10,
              gross_credited: 10,
              raw_cpi: 20,
              views_used: 2,
              max_views: 4,
              daily_user_cap: 4,
              is_monetized: true,
              affiliate_credited: true,
              agent_commission_applied: true,
              agent_commission_amount: 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const maybeSingleMock = vi.fn(async () => ({
        data: { view_count: 1, earned_count: 1, last_earned_at: opts.lastEarnedIso, total_earned: 10 },
        error: null,
      }));
      const mockDb = {
        rpc: rpcMock,
        from: vi.fn(() => {
          const chain: Record<string, unknown> = {};
          chain.select = () => chain;
          chain.eq = () => chain;
          chain.maybeSingle = maybeSingleMock;
          return chain;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), sadd: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async (email: string) =>
          email === "adv@example.com" ? ADV_UUID : VIEWER_UUID
        ),
        primeUserIdCache: vi.fn(),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdImpressionTelemetry: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/earn/redisSync", () => ({
        syncPostEarnCaches: vi.fn(async () => {}),
        publishEarnSideEffects: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/earn/claimPostProcess", async (importOriginal) => {
        const actual = (await importOriginal()) as Record<string, unknown>;
        return {
          ...actual,
          checkPreEarnMonetizationGate: vi.fn(async () => ({
            cachedProfPre: { id: VIEWER_UUID, monetized: true, monetization_clicks: 600, mutuals: [] },
          })),
          recordEarningLedgerSealWeb: vi.fn(async () => {}),
          syncClaimLedgerRow: vi.fn(async () => {}),
          notifyAtomicEarnMilestones: vi.fn(async () => null),
        };
      });

      const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
      const res = await processEarnClaim({
        request: new NextRequest("http://localhost/api/earn", { method: "POST" }),
        adId: "00000000-0000-4000-8000-000000000001",
        emailKey: "viewer@example.com",
        rawCpi: 20,
        bonusSeconds: 0,
        attentionSharePercent: 49.2,
        now: opts.nowMs,
        logToTerminal: () => {},
        cachedProf: { id: VIEWER_UUID, monetized: true, monetization_clicks: 600, mutuals: [] },
        adDetail: {
          id: "00000000-0000-4000-8000-000000000001",
          user_email: "adv@example.com",
          cost_per_impression: 20,
          impressions: 1000,
          impression_count: 10,
          user_frequency_cap: opts.userFreqCap ?? 2,
          campaign_days: opts.campaignDays ?? 1,
          created_at: new Date(opts.nowMs - 3600_000).toISOString(),
          approved_at: new Date(opts.nowMs - 3600_000).toISOString(),
          ...(opts.retargetSpec ? { retarget_spec: opts.retargetSpec } : {}),
        },
      });
      return { res, rpcCalls };
    };

    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const sevenHoursAgo = new Date(nowMs - 7 * 3600_000).toISOString();
    const hybridSpec = {
      mode: "all_plus_new",
      includeMask: AUDIENCE_FLAG.VIEWED,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      savedFrequencyCap: 4, // 6h spacing on 1-day campaign (vs 12h spacing for base user_frequency_cap=2)
      includeNew: true,
      advertiserId: ADV_UUID,
    };

    // 1. Matched saved viewer earns view #2 at 7h (allowed under 4/day = 6h spacing)
    const savedRun = await runScenario({
      retargetSpec: hybridSpec,
      matchRow: {
        advertiser_id: ADV_UUID,
        flags: AUDIENCE_FLAG.VIEWED,
        cta_mask: 0,
        category_mask: AD_CATEGORY_BIT.business,
        view_count: 1,
        last_seen_at: sevenHoursAgo,
      },
      nowMs,
      lastEarnedIso: sevenHoursAgo,
    });
    expect(savedRun.res.errorResponse).toBeUndefined();
    expect(savedRun.rpcCalls.some((c) => c.name === "match_viewer_saved_audiences")).toBe(true);
    expect(savedRun.rpcCalls.some((c) => c.name === "claim_ad_earning_atomic")).toBe(true);

    // 2. Cold viewer at 7h is rejected with 429 RETARGET_COOLDOWN (base user_frequency_cap=2 -> 12h spacing)
    const coldRun = await runScenario({
      retargetSpec: hybridSpec,
      matchRow: null,
      nowMs,
      lastEarnedIso: sevenHoursAgo,
    });
    expect(coldRun.res.errorResponse?.status).toBe(429);
    expect(coldRun.rpcCalls.some((c) => c.name === "claim_ad_earning_atomic")).toBe(false);

    // 3. Excluded viewer (clicked CTA) at 7h is NOT promoted to savedFrequencyCap=4 -> 429
    const excludedRun = await runScenario({
      retargetSpec: hybridSpec,
      matchRow: {
        advertiser_id: ADV_UUID,
        flags: AUDIENCE_FLAG.VIEWED | AUDIENCE_FLAG.CLICKED_CTA,
        cta_mask: CTA_CHANNEL_BIT.whatsapp,
        category_mask: AD_CATEGORY_BIT.business,
        view_count: 1,
        last_seen_at: sevenHoursAgo,
      },
      nowMs,
      lastEarnedIso: sevenHoursAgo,
    });
    expect(excludedRun.res.errorResponse?.status).toBe(429);
    expect(excludedRun.rpcCalls.some((c) => c.name === "claim_ad_earning_atomic")).toBe(false);

    // 4. Non-retarget ad performs zero saved-audience lookup RPCs
    const normalRun = await runScenario({
      retargetSpec: null,
      matchRow: null,
      nowMs,
      lastEarnedIso: new Date(nowMs - 13 * 3600_000).toISOString(),
    });
    expect(normalRun.res.errorResponse).toBeUndefined();
    expect(normalRun.rpcCalls.some((c) => c.name === "match_viewer_saved_audiences")).toBe(false);
  });

  it("claimFallback keeps higher user_frequency_cap, boosts dailyUserCap for saved viewers, and honors custom targetCount", async () => {
    const src = readRepo("lib/earn/claimFallback.ts");
    expect(src).toContain("loadSavedAudienceEnrolledCounts");
    expect(src).toContain("Math.max(userFreqCap, savedDecision.effectiveCapOverride)");
    expect(src).toContain("savedCapBoosted");
    expect(src).toContain("existingViews === 0 && !savedViewerMatched && userFreqCap > 1");
  });

  it("wires bounded non-fatal delete_advertiser_audience_for_user GDPR erasure across Web and Edge", async () => {
    // 1. Web helper loops until hasMore=false
    let calls = 0;
    const loopRpc = vi.fn(async () => {
      calls += 1;
      return {
        data: { deletedViewer: 5000, deletedAdvertiser: calls === 2 ? 12 : 0, hasMore: calls < 2 },
        error: null,
      };
    });
    const { deleteSavedAudienceForUserBounded } = await import("@/lib/ads/savedAudienceServer");
    const drained = await deleteSavedAudienceForUserBounded(VIEWER_UUID, { rpc: loopRpc });
    expect(drained).toEqual({ deletedViewer: 10000, deletedAdvertiser: 12, hasMore: false, available: true });
    expect(loopRpc).toHaveBeenCalledTimes(2);
    expect(loopRpc).toHaveBeenCalledWith("delete_advertiser_audience_for_user", {
      p_user_id: VIEWER_UUID,
      p_batch_limit: 5000,
    });

    // 2. Web helper stops at max batch cap (5) when hasMore stays true
    const cappedRpc = vi.fn(async () => ({
      data: { deletedViewer: 5000, deletedAdvertiser: 0, hasMore: true },
      error: null,
    }));
    const capped = await deleteSavedAudienceForUserBounded(VIEWER_UUID, { rpc: cappedRpc });
    expect(capped.hasMore).toBe(true);
    expect(cappedRpc).toHaveBeenCalledTimes(5);

    // 3. Web helper degrades gracefully when migration is not applied yet
    const missingRpc = vi.fn(async () => ({
      data: null,
      error: { code: "42883", message: "function public.delete_advertiser_audience_for_user does not exist" },
    }));
    const missing = await deleteSavedAudienceForUserBounded(VIEWER_UUID, { rpc: missingRpc });
    expect(missing).toEqual({ deletedViewer: 0, deletedAdvertiser: 0, hasMore: false, available: false });

    // 4. Web helper skips invalid UUIDs
    const skipRpc = vi.fn();
    expect((await deleteSavedAudienceForUserBounded("not-a-uuid", { rpc: skipRpc })).available).toBe(false);
    expect(skipRpc).not.toHaveBeenCalled();

    // 5. Edge helper parity
    const edgePath = "../../supabase/functions/_shared/savedAudience.ts";
    const edgeMod = (await import(/* @vite-ignore */ edgePath)) as {
      deleteSavedAudienceForUserBoundedEdge: (
        id: string,
        db: { rpc: typeof loopRpc }
      ) => Promise<{ deletedViewer: number; deletedAdvertiser: number; hasMore: boolean; available: boolean }>;
    };
    let eCalls = 0;
    const edgeRpc = vi.fn(async () => {
      eCalls += 1;
      return { data: { deletedViewer: 3, deletedAdvertiser: 1, hasMore: eCalls < 2 }, error: null };
    });
    const edgeRes = await edgeMod.deleteSavedAudienceForUserBoundedEdge(VIEWER_UUID, { rpc: edgeRpc });
    expect(edgeRes).toEqual({ deletedViewer: 6, deletedAdvertiser: 2, hasMore: false, available: true });

    // 6. All three deactivation/deletion flows invoke the helper safely when RPC hasn't finished cleanup
    for (const file of [
      "app/api/profile/deactivate/route.ts",
      "lib/admin/adminUserSecurityActions.ts",
    ]) {
      const src = readRepo(file);
      expect(src).toContain("deleteSavedAudienceForUserBounded");
      expect(src).toContain("saved_audience_cleaned");
      expect(src).toContain("has_more_saved_audience");
    }
    const edgeDeactSrc = readRepo("supabase/functions/user-action/deactivation.ts");
    expect(edgeDeactSrc).toContain("deleteSavedAudienceForUserBoundedEdge");
    expect(edgeDeactSrc).toContain("saved_audience_cleaned");
    expect(edgeDeactSrc).toContain("has_more_saved_audience");
  });

  it("keeps SavedAudienceSection concise with theme-safe RTL CSS", () => {
    const tsx = readRepo("components/Ad/SavedAudienceSection.tsx");
    const css = readRepo("components/Ad/SavedAudienceSection.module.css");
    expect(tsx).not.toContain("Reaches viewers with no CTA click yet.");
    expect(tsx).toContain("Also reach new targets");
    expect(tsx).toContain("Agree to auto-broaden for offline or removed accounts");
    expect(tsx).toContain("styles.controlsPanel");
    expect(tsx).toContain("styles.checkList");
    expect(css).toContain("var(--card-bg)");
    expect(css).toContain("var(--card-border)");
    expect(css).toContain("var(--foreground)");
    expect(css).toContain("var(--text-muted)");
    expect(css).toContain("var(--primary)");
    expect(css).toContain("text-align: start;");
    expect(css).toContain("flex-shrink: 0;");
    expect(css).toContain("max-width: 100%;");
  });

  it("claimFallback enforces savedFrequencyCap boost, never lowers higher base cap, and enforces custom targetCount & cold caps behaviorally", async () => {
    const runFallback = async (opts: {
      userFreqCap: number;
      campaignDays: number;
      retargetSpec: Record<string, unknown>;
      existingViews: number;
      earnedCount: number;
      lastEarnedIso: string;
      matchRow: Record<string, unknown> | null;
      enrolledCount?: number;
      nowMs: number;
    }) => {
      vi.resetModules();
      const adId = "00000000-0000-4000-8000-0000000000aa";
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "match_viewer_saved_audiences") {
          return { data: opts.matchRow ? [opts.matchRow] : [], error: null };
        }
        if (name === "get_saved_audience_enrolled_counts") {
          return { data: [{ ad_id: adId, enrolled_count: opts.enrolledCount ?? 0 }], error: null };
        }
        if (name === "write_double_entry_ledger_pair") {
          return { data: { success: true }, error: null };
        }
        return { data: null, error: null };
      });
      const makeChain = (table: string) => {
        const state: Record<string, unknown> = { table };
        const chain: Record<string, unknown> = {};
        const self = () => chain;
        chain.select = self;
        chain.eq = (k: string, v: unknown) => {
          state[k] = v;
          return chain;
        };
        chain.is = self;
        chain.gte = self;
        chain.in = self;
        chain.or = self;
        chain.order = self;
        chain.limit = self;
        chain.update = () => chain;
        chain.insert = () => ({ select: () => ({ maybeSingle: async () => ({ data: { id: "pay-1" }, error: null }) }), then: (cb: (r: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(cb) });
        chain.delete = self;
        chain.maybeSingle = async () => {
          if (table === "deactivated_users") return { data: null, error: null };
          if (table === "users") {
            return {
              data: {
                id: VIEWER_UUID,
                email: "viewer@example.com",
                balance: 50,
                monetization_clicks: 600,
                monetized: "true",
                has_cancelled_monetization: false,
                suspended_until: null,
                atw_tier: "ATW1",
                attention_worth_score: 1,
                is_affiliate: false,
                is_career: false,
                mutuals: [],
              },
              error: null,
            };
          }
          if (table === "addsactive") {
            return {
              data: {
                id: adId,
                user_id: ADV_UUID,
                user_email: "adv@example.com",
                cost_per_impression: 20,
                user_frequency_cap: opts.userFreqCap,
                impressions: 1000,
                impression_count: 10,
                completed_at: null,
                is_paused: false,
                is_admin_post: false,
                mutual_targets: [],
                campaign_days: opts.campaignDays,
                created_at: new Date(opts.nowMs - 3600_000).toISOString(),
                approved_at: new Date(opts.nowMs - 3600_000).toISOString(),
                ad_type: "business",
                is_bidded: false,
                poll_options: null,
                retarget_spec: opts.retargetSpec,
              },
              error: null,
            };
          }
          if (table === "ad_impressions") {
            return {
              data:
                opts.existingViews > 0
                  ? {
                      id: "imp-1",
                      view_count: opts.existingViews,
                      today_view_count: opts.existingViews,
                      last_viewed_at: opts.lastEarnedIso,
                      earned_count: opts.earnedCount,
                      today_earned_count: opts.earnedCount,
                      last_earned_at: opts.lastEarnedIso,
                      total_earned: opts.earnedCount * 10,
                    }
                  : null,
              error: null,
            };
          }
          if (table === "ad_cohort_counters") return { data: null, error: null };
          return { data: { id: "row-1" }, error: null };
        };
        return chain;
      };
      const mockDb = { rpc: rpcMock, from: vi.fn((t: string) => makeChain(t)) };
      vi.doMock("@/lib/authHelper", () => ({
        isAdminEmail: () => false,
        getAuthenticatedEmail: vi.fn(async () => "viewer@example.com"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), sadd: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn(async () => VIEWER_UUID),
      }));
      vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
      }));
      vi.doMock("@/lib/ads/retargetCohort", () => ({
        loadReservedSlotsByAdIds: vi.fn(async () => ({ [adId]: 990 })),
        evaluateFreshCohortEnrollment: vi.fn(() => ({ allowed: false, reservedSlots: 990, unreservedSlots: 0 })),
      }));

      const { runEarnClaimFallback } = await import("@/lib/earn/claimFallback");
      const res = await runEarnClaimFallback({
        adId,
        emailKey: "viewer@example.com",
        adIdToUnlock: null,
        rawCpi: 20,
        bonusSeconds: 0,
        now: opts.nowMs,
        evictExhaustedAdCaches: vi.fn(async () => {}),
      });
      return { res, rpcMock };
    };

    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const sevenHoursAgo = new Date(nowMs - 7 * 3600_000).toISOString();
    const matchedRow = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 1,
      last_seen_at: sevenHoursAgo,
    };

    // 1. Boosted saved viewer passes 7h spacing on 1-day campaign (base cap 2 -> 12h, saved cap 4 -> 6h)
    const boosted = await runFallback({
      userFreqCap: 2,
      campaignDays: 1,
      retargetSpec: {
        mode: "all_plus_new",
        includeMask: AUDIENCE_FLAG.VIEWED,
        excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
        savedFrequencyCap: 4,
        includeNew: true,
        advertiserId: ADV_UUID,
      },
      existingViews: 1,
      earnedCount: 1,
      lastEarnedIso: sevenHoursAgo,
      matchRow: matchedRow,
      nowMs,
    });
    expect(boosted.res.errorResponse).toBeUndefined();
    expect(boosted.res.atomicCap).toBe(4);

    // 2. savedFrequencyCap (1) < user_frequency_cap (3) MUST NOT lower cap to 1
    const lowerCap = await runFallback({
      userFreqCap: 3,
      campaignDays: 1,
      retargetSpec: {
        mode: "all_plus_new",
        includeMask: AUDIENCE_FLAG.VIEWED,
        savedFrequencyCap: 1,
        includeNew: true,
        advertiserId: ADV_UUID,
      },
      existingViews: 1,
      earnedCount: 1,
      lastEarnedIso: new Date(nowMs - 9 * 3600_000).toISOString(),
      matchRow: matchedRow,
      nowMs,
    });
    expect(lowerCap.res.errorResponse).toBeUndefined();
    expect(lowerCap.res.atomicCap).toBe(3);

    // 3. Cold viewer on hybrid campaign stays capped at base cap (429 RETARGET_COOLDOWN at 7h)
    const cold = await runFallback({
      userFreqCap: 2,
      campaignDays: 1,
      retargetSpec: {
        mode: "all_plus_new",
        includeMask: AUDIENCE_FLAG.VIEWED,
        savedFrequencyCap: 4,
        includeNew: true,
        advertiserId: ADV_UUID,
      },
      existingViews: 1,
      earnedCount: 1,
      lastEarnedIso: sevenHoursAgo,
      matchRow: null,
      nowMs,
    });
    expect(cold.res.errorResponse?.status).toBe(429);

    // 4. Custom targetCount full treats fresh matched viewer as cold -> hits SLOTS_RESERVED (409)
    const fullCustom = await runFallback({
      userFreqCap: 2,
      campaignDays: 1,
      retargetSpec: {
        mode: "custom",
        targetCount: 5,
        includeMask: AUDIENCE_FLAG.VIEWED,
        savedFrequencyCap: 4,
        includeNew: true,
        advertiserId: ADV_UUID,
      },
      existingViews: 0,
      earnedCount: 0,
      lastEarnedIso: sevenHoursAgo,
      matchRow: matchedRow,
      enrolledCount: 5,
      nowMs,
    });
    expect(fullCustom.res.errorResponse?.status).toBe(409);
    expect(fullCustom.rpcMock).toHaveBeenCalledWith("get_saved_audience_enrolled_counts", expect.any(Object));
  });

  it("keeps retarget_spec parity across Web/Edge seen, Edge earn, publicAdResolver cache, and dormancy cleanup", () => {
    const publicResolver = readRepo("lib/ads/publicAdResolver.ts");
    const pubPrimary = publicResolver.slice(
      publicResolver.indexOf("const PUBLIC_AD_SELECT_FIELDS ="),
      publicResolver.indexOf("const PUBLIC_AD_SELECT_FIELDS_FALLBACK =")
    );
    expect(pubPrimary).toContain("retarget_spec");
    expect(pubPrimary).toContain("saved_audience_enrolled");

    const webSeen = readRepo("app/api/seen/route.ts");
    expect(webSeen).toContain("loadSavedAudienceEnrolledCounts");
    expect(webSeen).toContain("Math.max(effectiveUserCap, savedDecision.effectiveCapOverride)");
    expect(webSeen).toContain("savedSeenCapBoosted");
    expect(webSeen).toContain("adMetaForCap.user_id");

    const edgeEarnSeen = readRepo("supabase/functions/earn-payout/engagementActions.ts");
    expect(edgeEarnSeen).toContain("const savedViewerId =");
    expect(edgeEarnSeen).toContain("typeof userBefore.id === \"string\"");
    expect(edgeEarnSeen).toContain("get_saved_audience_enrolled_counts");
    expect(edgeEarnSeen).toContain("savedSeenCapBoosted");

    const edgeCampaignSeen = readRepo("supabase/functions/campaigns-action/engagementSeenClick.ts");
    expect(edgeCampaignSeen).toContain("retarget_spec");
    expect(edgeCampaignSeen).toContain("match_viewer_saved_audiences");
    expect(edgeCampaignSeen).toContain("get_saved_audience_enrolled_counts");
    expect(edgeCampaignSeen).toContain("savedSeenCapBoosted");

    const edgeClaim = readRepo("supabase/functions/earn-payout/claimProcessor.ts");
    expect(edgeClaim).toContain("match_viewer_saved_audiences");
    expect(edgeClaim).toContain("Math.max(edgeEffectiveUserCap, atomicCapPost) > 1");
    expect(edgeClaim).toContain("Math.max(edgeEffectiveUserCap, fbCap) > 1");

    const edgeClaimFb = readRepo("supabase/functions/earn-payout/claimFallback.ts");
    expect(edgeClaimFb).toContain("match_viewer_saved_audiences");
    expect(edgeClaimFb).toContain("get_saved_audience_enrolled_counts");
    expect(edgeClaimFb).toContain("savedCapBoosted");
    expect(edgeClaimFb).toContain("existingViews === 0 && !savedViewerMatched && effCap > 1");

    const cronCleanup = readRepo("lib/cron/databaseCleanupTasks.ts");
    expect(cronCleanup).toContain("deleteSavedAudienceForUserBounded");
    expect(cronCleanup).toContain("saved_audience_cleaned");
    expect(cronCleanup).toContain("has_more_saved_audience");
  });
});

function loadEdgeModuleForTest(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>> = {}
): Record<string, unknown> {
  const absPath = path.join(ROOT, relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/bufferShards.ts") {
      return { resolveBufferShardKeyEdge: (base: string) => base };
    }
    if (specifier === "../_shared/geoDistribution.ts") {
      return {
        extractViewerGeoFromHeadersEdge: () => ({ country: "NG", region: null }),
        scheduleGeoDeltaEdge: () => {},
        recordAdGeoFallbackEdge: async () => {},
        compensateGeoPipelineEdge: () => {},
        reconcileGeoTailEdge: () => {},
        buildGeoPipelineCommandsEdge: () => [],
      };
    }
    if (specifier === "../_shared/replayGuardDb.ts") {
      return {
        dbCheckReplayGuardKeys: async () => ({ ok: false }),
        dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
        dbReleaseReplayGuard: async () => true,
        dbSetReplayGuardKey: async () => false,
        dbAcquireNamedLock: async () => ({ ok: false, unavailable: true }),
        dbReleaseNamedLock: async () => false,
      };
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const mod = { exports: {} as Record<string, unknown> };
  const denoStub = (globalThis as Record<string, unknown>).Deno;
  const fn = new Function("exports", "require", "module", "Deno", transpiled);
  fn(mod.exports, customRequire, mod, denoStub);
  return mod.exports;
}

async function withDenoEnvStub<T>(fn: () => Promise<T>): Promise<T> {
  const origDeno = (globalThis as Record<string, unknown>).Deno;
  (globalThis as Record<string, unknown>).Deno = {
    env: {
      get: (key: string) => {
        if (key === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
        if (key === "UPSTASH_REDIS_REST_TOKEN") return "fake-upstash-token";
        if (key === "EARN_TOKEN_SECRET") return "test-secret-saved-aud";
        if (key === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };
  try {
    return await fn();
  } finally {
    if (origDeno === undefined) {
      delete (globalThis as Record<string, unknown>).Deno;
    } else {
      (globalThis as Record<string, unknown>).Deno = origDeno;
    }
  }
}

function makeEdgeSupabaseStub(params: {
  tables: Record<string, { data: unknown; error?: unknown }>;
  rpcImpl: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
}) {
  const rpc = vi.fn(params.rpcImpl);
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    chain.select = self;
    chain.eq = self;
    chain.is = self;
    chain.in = self;
    chain.or = self;
    chain.gte = self;
    chain.order = self;
    chain.limit = self;
    chain.update = () => chain;
    chain.delete = self;
    chain.insert = () => ({
      select: () => ({ maybeSingle: async () => ({ data: { id: "row-1" }, error: null }) }),
      then: (cb: (r: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(cb),
    });
    chain.maybeSingle = async () => params.tables[table] ?? { data: null, error: null };
    return chain;
  });
  return { rpc, from };
}

describe("Hybrid self-seeding prevention (first_seen_at < ad.created_at) & Edge/Web savedFrequencyCap behavioral parity", () => {
  const AD_ID = "00000000-0000-4000-8000-0000000000bb";
  const NOW_MS = Date.parse("2026-12-28T12:00:00Z");
  const AD_CREATED_ISO = "2026-12-28T08:00:00Z";
  const BEFORE_AD_ISO = "2026-12-27T12:00:00Z";
  const AFTER_AD_ISO = "2026-12-28T09:00:00Z";
  const SEVEN_HOURS_AGO = new Date(NOW_MS - 7 * 3600_000).toISOString();

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("blocks self-seeded cold viewers (first_seen_at >= ad.created_at) across Web/Edge helpers, matchViewerSavedAudiences, and feed ranking", async () => {
    const hybridSpec = {
      mode: "all_plus_new" as const,
      includeMask: AUDIENCE_FLAG.VIEWED,
      anyMask: 0,
      excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
      ctaMask: 0,
      categoryMask: 0,
      recencyDays: null,
      minViews: 1,
      targetCount: null,
      savedFrequencyCap: 4,
      includeNew: true,
      advertiserId: ADV_UUID,
    };

    const preExistingRow = {
      advertiserId: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      ctaMask: 0,
      categoryMask: AD_CATEGORY_BIT.business,
      viewCount: 1,
      lastSeenAt: AFTER_AD_ISO,
      firstSeenAt: BEFORE_AD_ISO,
    };
    const selfSeededRow = { ...preExistingRow, firstSeenAt: AFTER_AD_ISO };
    const equalBoundaryRow = { ...preExistingRow, firstSeenAt: AD_CREATED_ISO };
    const preMigrationRow = { ...preExistingRow, firstSeenAt: undefined };
    const nullFirstSeenRow = { ...preExistingRow, firstSeenAt: null };

    // Shared Web helper
    expect(matchesSavedAudienceRow(hybridSpec, preExistingRow, NOW_MS, AD_CREATED_ISO)).toBe(true);
    expect(matchesSavedAudienceRow(hybridSpec, selfSeededRow, NOW_MS, AD_CREATED_ISO)).toBe(false);
    expect(matchesSavedAudienceRow(hybridSpec, equalBoundaryRow, NOW_MS, AD_CREATED_ISO)).toBe(false);
    expect(matchesSavedAudienceRow(hybridSpec, preMigrationRow, NOW_MS, AD_CREATED_ISO)).toBe(true);
    expect(matchesSavedAudienceRow(hybridSpec, nullFirstSeenRow, NOW_MS, AD_CREATED_ISO)).toBe(false);

    // Self-seeded cold viewer cannot steal savedFrequencyCap on view #2 in hybrid campaign
    expect(
      evaluateSavedAudienceDelivery({
        rawSpec: hybridSpec,
        viewerMatch: selfSeededRow,
        alreadyEnrolledViews: 1,
        savedEnrolledCount: 0,
        broadeningStage: 0,
        nowMs: NOW_MS,
        adCreatedAt: AD_CREATED_ISO,
      })
    ).toEqual({
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    });

    // Edge shared helper parity
    const edgeSharedPath = "../../supabase/functions/_shared/savedAudience.ts";
    const edgeShared = (await import(/* @vite-ignore */ edgeSharedPath)) as {
      matchesSavedAudienceRowEdge: typeof matchesSavedAudienceRow;
      evaluateSavedAudienceDeliveryEdge: typeof evaluateSavedAudienceDelivery;
    };
    expect(edgeShared.matchesSavedAudienceRowEdge(hybridSpec, preExistingRow, NOW_MS, AD_CREATED_ISO)).toBe(true);
    expect(edgeShared.matchesSavedAudienceRowEdge(hybridSpec, selfSeededRow, NOW_MS, AD_CREATED_ISO)).toBe(false);
    expect(edgeShared.matchesSavedAudienceRowEdge(hybridSpec, preMigrationRow, NOW_MS, AD_CREATED_ISO)).toBe(true);
    expect(
      edgeShared.evaluateSavedAudienceDeliveryEdge({
        rawSpec: { ...hybridSpec, mode: "all", includeNew: false },
        viewerMatch: selfSeededRow,
        alreadyEnrolledViews: 1,
        savedEnrolledCount: 0,
        broadeningStage: 0,
        nowMs: NOW_MS,
        adCreatedAt: AD_CREATED_ISO,
      }).eligible
    ).toBe(false);

    // matchViewerSavedAudiences distinguishes absent column (undefined) vs null vs ISO string
    const { matchViewerSavedAudiences } = await import("@/lib/ads/savedAudienceServer");
    const mappedWithCol = await matchViewerSavedAudiences(VIEWER_UUID, [ADV_UUID], {
      rpc: async () => ({
        data: [
          {
            advertiser_id: ADV_UUID,
            flags: 1,
            cta_mask: 0,
            category_mask: 4,
            view_count: 1,
            last_seen_at: AFTER_AD_ISO,
            first_seen_at: AFTER_AD_ISO,
          },
        ],
        error: null,
      }),
    });
    expect(mappedWithCol.get(ADV_UUID)?.firstSeenAt).toBe(AFTER_AD_ISO);

    const mappedPreMig = await matchViewerSavedAudiences(VIEWER_UUID, [ADV_UUID], {
      rpc: async () => ({
        data: [
          {
            advertiser_id: ADV_UUID,
            flags: 1,
            cta_mask: 0,
            category_mask: 4,
            view_count: 1,
            last_seen_at: AFTER_AD_ISO,
          },
        ],
        error: null,
      }),
    });
    expect(mappedPreMig.get(ADV_UUID)?.firstSeenAt).toBeUndefined();

    // Feed ranking keeps self-seeded viewer at base user_frequency_cap=1 (blocks view #2)
    const ad = {
      id: "ad-hyb-1",
      user_email: "adv@example.com",
      ad_type: "business",
      country: "Nigeria",
      targeting_all: true,
      impressions: 1000,
      impression_count: 10,
      user_frequency_cap: 1,
      campaign_days: 5,
      created_at: AD_CREATED_ISO,
      approved_at: AD_CREATED_ISO,
      cost_per_impression: 10,
      retarget_spec: hybridSpec,
    };
    const selfSeededFeed = buildOrderedCandidateFeed({
      rawAds: [ad],
      viewerProfile: { country: "Nigeria" },
      emailKey: "cold@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map([
        ["ad-hyb-1", { view_count: 1, today_view_count: 0, last_viewed_at: BEFORE_AD_ISO }],
      ]),
      todayPacingMap: {},
      todayDate: "2026-12-28",
      nowMs: NOW_MS,
      savedAudienceMatches: new Map([[ADV_UUID, selfSeededRow]]),
    });
    expect(selfSeededFeed.orderedCandidateAds).toEqual([]);
  });

  it("Edge earn-payout/engagementActions.ts handleSeenAction handles warm Redis hit, boosts 8h multiplier, never lowers cap, and blocks self-seeding", async () => {
    const runEdgeEarnSeen = async (opts: {
      cachedViews: string;
      userFreqCap: number;
      savedFrequencyCap: number;
      matchRow: Record<string, unknown> | null;
      matchErr?: unknown;
      mode?: "all_plus_new" | "custom";
      targetCount?: number;
      enrolledCount?: number;
    }) => {
      const seenWinLimits: number[] = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        for (const c of cmds) {
          if (c[0] === "EVAL" && String(c[3]).startsWith("ad:8h_win:")) {
            seenWinLimits.push(Number(c[4]));
          }
        }
        return cmds.map((c) => {
          if (c[0] === "GET" && String(c[1]).startsWith("user:cooldown:")) return { result: null };
          if (c[0] === "SET" && String(c[1]).startsWith("lock:")) return { result: "OK" };
          if (c[0] === "HGET") return { result: opts.cachedViews };
          if (c[0] === "EXISTS") return { result: 0 };
          if (c[0] === "EVAL" && String(c[3]).startsWith("ad:8h_win:")) return { result: [1, 1, 28800] };
          return { result: "OK" };
        });
      });

      const mod = await withDenoEnvStub(async () =>
        loadEdgeModuleForTest("supabase/functions/earn-payout/engagementActions.ts", {
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: () => ({ tier: "ATW1", effectiveClicks: 600, holdingCap: 30000, isUnlimited: false }),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: (msg: string, status: number, extra?: Record<string, unknown>) =>
              new Response(JSON.stringify({ error: msg, ...extra }), { status }),
            jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
          },
          "../_shared/rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: pipe,
          },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: vi.fn(),
            resolveUserIdByEmailEdge: vi.fn(async () => null),
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: opts.userFreqCap,
              maxPossibleUserCap: opts.userFreqCap,
              dailyUserCap: opts.userFreqCap,
              broadeningStage: 0,
            }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: async () => ({ ok: true, lockedInRedis: false }),
            archiveExhaustedAd: async () => {},
            extractFeedTokenParams: (b: Record<string, unknown>) => ({ token: b.token || "", servedAtRaw: b.servedAt }),
            getEarnSigningCandidateSecrets: () => ["s"],
            getEarnSigningSecret: () => "s",
            hashEdgeToken: async () => "h1",
            releaseEdgeMutualLock: async () => {},
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: async () => "ok",
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false }),
            releaseEdgeAdBudgetSlot: async () => {},
          },
        })
      );

      const sb = makeEdgeSupabaseStub({
        tables: {
          addsactive: {
            data: {
              id: AD_ID,
              user_id: ADV_UUID,
              user_email: "adv@example.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              cost_per_impression: 20,
              impressions: 1000,
              impression_count: 10,
              mutual_targets: [],
              user_frequency_cap: opts.userFreqCap,
              campaign_days: 1,
              created_at: AD_CREATED_ISO,
              retarget_spec: {
                mode: opts.mode ?? "all_plus_new",
                includeMask: AUDIENCE_FLAG.VIEWED,
                savedFrequencyCap: opts.savedFrequencyCap,
                includeNew: true,
                ...(opts.mode === "custom" ? { targetCount: opts.targetCount ?? 1 } : {}),
                advertiserId: ADV_UUID,
              },
            },
          },
          users: {
            data: {
              id: VIEWER_UUID,
              monetization_clicks: 600,
              monetized: "true",
              ad_account_status: "active",
              is_blocked: false,
            },
          },
        },
        rpcImpl: async (name) => {
          if (name === "match_viewer_saved_audiences") {
            return opts.matchErr
              ? { data: null, error: opts.matchErr }
              : { data: opts.matchRow ? [opts.matchRow] : [], error: null };
          }
          if (name === "get_saved_audience_enrolled_counts") {
            return { data: [{ ad_id: AD_ID, enrolled_count: opts.enrolledCount ?? 0 }], error: null };
          }
          if (name === "increment_user_click_progress") {
            return { data: [{ new_click_count: 601, prev_clicks: 600, monetized: true }], error: null };
          }
          return { data: { success: true }, error: null };
        },
      });

      const handleSeenAction = mod.handleSeenAction as (
        s: unknown,
        adId: string,
        email: string,
        reqEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const res = await withDenoEnvStub(() =>
        handleSeenAction(sb, AD_ID, "viewer@example.com", "viewer@example.com", {
          token: "tok",
          servedAt: String(Date.now() - 5000),
        })
      );
      return { json: await res.json(), status: res.status, seenWinLimits, rpc: sb.rpc };
    };

    const validMatch = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 2,
      last_seen_at: BEFORE_AD_ISO,
      first_seen_at: BEFORE_AD_ISO,
    };

    // Warm Redis hit (cachedViews = "2") still matches saved viewer -> allows view #3 & boosts 8h limit to 4*2 = 8
    const boosted = await runEdgeEarnSeen({
      cachedViews: "2",
      userFreqCap: 2,
      savedFrequencyCap: 4,
      matchRow: validMatch,
    });
    expect(boosted.status).toBe(200);
    expect(boosted.json.frequencyCapped).toBeUndefined();
    expect(boosted.rpc).toHaveBeenCalledWith("match_viewer_saved_audiences", {
      p_viewer_id: VIEWER_UUID,
      p_advertiser_ids: [ADV_UUID],
    });
    expect(boosted.seenWinLimits).toEqual([8]);

    // savedFrequencyCap (1) < user_frequency_cap (3) MUST NOT lower cap
    const neverLower = await runEdgeEarnSeen({
      cachedViews: "2",
      userFreqCap: 3,
      savedFrequencyCap: 1,
      matchRow: validMatch,
    });
    expect(neverLower.status).toBe(200);
    expect(neverLower.json.frequencyCapped).toBeUndefined();
    expect(neverLower.seenWinLimits).toEqual([6]);

    // Self-seeded cold viewer (first_seen_at >= ad.created_at) blocked at base cap 2
    const selfSeeded = await runEdgeEarnSeen({
      cachedViews: "2",
      userFreqCap: 2,
      savedFrequencyCap: 4,
      matchRow: { ...validMatch, first_seen_at: AFTER_AD_ISO },
    });
    expect(selfSeeded.json.frequencyCapped).toBe(true);
    expect(selfSeeded.json.cap).toBe(2);

    // Pre-migration row without first_seen_at remains safe
    const preMigRow = { ...validMatch };
    delete (preMigRow as Record<string, unknown>).first_seen_at;
    const preMig = await runEdgeEarnSeen({
      cachedViews: "2",
      userFreqCap: 2,
      savedFrequencyCap: 4,
      matchRow: preMigRow,
    });
    expect(preMig.json.frequencyCapped).toBeUndefined();
    expect(preMig.seenWinLimits).toEqual([8]);
  });

  it("Edge campaigns-action/engagementSeenClick.ts handleRecordSeen boosts savedFrequencyCap + 8h multiplier, never lowers cap, and falls back pre-migration", async () => {
    const runCampaignSeen = async (opts: {
      cachedViews: string;
      userFreqCap: number;
      savedFrequencyCap: number;
      matchRow: Record<string, unknown> | null;
      matchErr?: unknown;
    }) => {
      const seenMultipliers: number[] = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((c) => {
          if (c[0] === "GET" && String(c[1]).startsWith("user:cooldown:")) return { result: null };
          if (c[0] === "SET" && String(c[1]).startsWith("lock:")) return { result: "OK" };
          if (c[0] === "HGET") return { result: opts.cachedViews };
          if (c[0] === "EXISTS") return { result: 0 };
          return { result: "OK" };
        })
      );

      const mod = await withDenoEnvStub(async () =>
        loadEdgeModuleForTest("supabase/functions/campaigns-action/engagementSeenClick.ts", {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": {
            errorResponse: (msg: string, status: number, extra?: Record<string, unknown>) =>
              new Response(JSON.stringify({ error: msg, ...extra }), { status }),
            jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true }),
            isUpstashQuotaCircuitOpen: () => false,
            releaseEdgeLocalRateLimit: () => {},
            upstashPipeline: pipe,
          },
          "../_shared/telemetryReplay.ts": { buildEdgeTelemetryReplayKeys: async () => ({ primary: "p" }) },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: vi.fn(),
            resolveUserIdByEmailEdge: vi.fn(async () => null),
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: opts.userFreqCap,
              maxPossibleUserCap: opts.userFreqCap,
              dailyUserCap: opts.userFreqCap,
              broadeningStage: 0,
            }),
          },
          "../_shared/eightHourWindowCap.ts": {
            resolveDailyRetargetMultiplierEdge: () => opts.userFreqCap,
            consumeEightHourWindowQuotaEdge: async (args: { dailyRetargetMultiplier: number }) => {
              seenMultipliers.push(args.dailyRetargetMultiplier);
              return { allowed: true, unavailable: false, limit: args.dailyRetargetMultiplier * 2, count: 1, resetInSeconds: 3600 };
            },
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: async () => 3,
            evictExhaustedAdCachesEdge: async () => {},
            finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
            handleRecordHighlightImpression: async () => new Response("ok"),
            releaseCampaignBudgetSlotEdge: async () => {},
            reserveCampaignBudgetSlotEdge: async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }),
            tryBufferEdgeUserClickProgress: async () => new Response(JSON.stringify({ success: true, buffered: true }), { status: 200 }),
            tryBurnSeenFeedProgressWithStatus: async () => "ok",
            verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: NOW_MS, tokenScope: "feed" }),
          },
        })
      );

      const sb = makeEdgeSupabaseStub({
        tables: {
          addsactive: {
            data: {
              id: AD_ID,
              user_id: ADV_UUID,
              user_email: "adv@example.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              cost_per_impression: 20,
              impressions: 1000,
              impression_count: 10,
              mutual_targets: [],
              user_frequency_cap: opts.userFreqCap,
              campaign_days: 1,
              created_at: AD_CREATED_ISO,
              retarget_spec: {
                mode: "all_plus_new",
                includeMask: AUDIENCE_FLAG.VIEWED,
                savedFrequencyCap: opts.savedFrequencyCap,
                includeNew: true,
                advertiserId: ADV_UUID,
              },
            },
          },
          users: {
            data: {
              id: VIEWER_UUID,
              monetization_clicks: 600,
              monetized: "true",
              ad_account_status: "active",
              is_blocked: false,
            },
          },
        },
        rpcImpl: async (name) => {
          if (name === "match_viewer_saved_audiences") {
            return opts.matchErr
              ? { data: null, error: opts.matchErr }
              : { data: opts.matchRow ? [opts.matchRow] : [], error: null };
          }
          return { data: null, error: null };
        },
      });

      const handleRecordSeen = mod.handleRecordSeen as (
        s: unknown,
        email: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const res = await withDenoEnvStub(() =>
        handleRecordSeen(sb, "viewer@example.com", { adId: AD_ID, token: "tok", servedAt: String(NOW_MS - 5000) })
      );
      return { json: await res.json(), status: res.status, seenMultipliers };
    };

    const validMatch = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 2,
      last_seen_at: BEFORE_AD_ISO,
      first_seen_at: BEFORE_AD_ISO,
    };

    // Matched saved viewer gets savedFrequencyCap=4 and 8h multiplier=4
    const boosted = await runCampaignSeen({
      cachedViews: "2",
      userFreqCap: 2,
      savedFrequencyCap: 4,
      matchRow: validMatch,
    });
    expect(boosted.status).toBe(200);
    expect(boosted.json.frequencyCapped).toBeUndefined();
    expect(boosted.seenMultipliers).toEqual([4]);

    // Never lowers base cap (3 > 1)
    const neverLower = await runCampaignSeen({
      cachedViews: "2",
      userFreqCap: 3,
      savedFrequencyCap: 1,
      matchRow: validMatch,
    });
    expect(neverLower.json.frequencyCapped).toBeUndefined();
    expect(neverLower.seenMultipliers).toEqual([3]);

    // Pre-migration missing RPC degrades safely to base cap 2 (no crash)
    const preMig = await runCampaignSeen({
      cachedViews: "2",
      userFreqCap: 2,
      savedFrequencyCap: 4,
      matchRow: null,
      matchErr: { code: "42883", message: "function match_viewer_saved_audiences does not exist" },
    });
    expect(preMig.status).toBe(200);
    expect(preMig.json.frequencyCapped).toBe(true);
    expect(preMig.json.cap).toBe(2);

    // Self-seeded viewer blocked by first_seen_at >= ad.created_at
    const selfSeeded = await runCampaignSeen({
      cachedViews: "2",
      userFreqCap: 2,
      savedFrequencyCap: 4,
      matchRow: { ...validMatch, first_seen_at: AFTER_AD_ISO },
    });
    expect(selfSeeded.json.frequencyCapped).toBe(true);
    expect(selfSeeded.json.cap).toBe(2);
  });

  it("Edge earn-payout/claimProcessor.ts enforces savedFrequencyCap cooldown, blocks self-seeding, and guards owner mismatch", async () => {
    const runEdgeClaim = async (opts: {
      adUserId?: string;
      retargetAdvId?: string;
      userFreqCap: number;
      savedFrequencyCap: number;
      lastEarnedIso: string;
      matchRow: Record<string, unknown> | null;
    }) => {
      const pipe = vi.fn(async () => [{ result: null }, { result: [] }, { result: "0" }]);
      const mod = await withDenoEnvStub(async () =>
        loadEdgeModuleForTest("supabase/functions/earn-payout/claimProcessor.ts", {
          "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ isBotSuspect: false }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            isAdminEmail: () => false,
            jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }) },
          "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => ({ persisted: true }) },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => VIEWER_UUID },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: opts.userFreqCap,
              dailyUserCap: opts.userFreqCap,
              minSpacingMs: Math.max(2 * 3600_000, Math.floor(86_400_000 / opts.userFreqCap)),
              broadeningStage: 0,
            }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "lo" }),
            archiveExhaustedAd: async () => {},
            buildEdgeTelemetryReplayKeys: async () => ({ primary: "p", coarse: "c", extraKeys: [] }),
            checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "th1", progressAlreadyCounted: false }),
            commitEdgeEarnTokens: async () => {},
            extractFeedTokenParams: () => ({ token: "tok", servedAtRaw: String(Date.now() - 25_000) }),
            releaseEdgeEarnClaimLockAndPace: async () => {},
            verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
          },
          "./claimGuards.ts": {
            checkPollVoteSatisfiedEdge: async () => true,
            clearEdgePerAdPohRetry: async () => {},
            enrichRpcEarningPaymentMetadata: async () => {},
            incrementEdgePerAdPohRetry: async () => 1,
            MAX_POH_RETRIES: 3,
            POH_CHALLENGE_TYPES: ["tap"],
            releaseEdgeAdBudgetSlot: async () => {},
            reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false, skipAdCounter: true }),
          },
          "./claimFallback.ts": {
            executeDirectDbEarnFallback: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          },
        })
      );

      const sb = makeEdgeSupabaseStub({
        tables: {
          addsactive: {
            data: {
              id: AD_ID,
              user_id: opts.adUserId ?? ADV_UUID,
              user_email: "adv@example.com",
              cost_per_impression: 20,
              impressions: 1000,
              impression_count: 10,
              completed_at: null,
              is_paused: false,
              is_admin_post: false,
              mutual_targets: [],
              user_frequency_cap: opts.userFreqCap,
              campaign_days: 1,
              created_at: AD_CREATED_ISO,
              retarget_spec: {
                mode: "all_plus_new",
                includeMask: AUDIENCE_FLAG.VIEWED,
                savedFrequencyCap: opts.savedFrequencyCap,
                includeNew: true,
                advertiserId: opts.retargetAdvId ?? ADV_UUID,
              },
            },
          },
          users: {
            data: {
              id: VIEWER_UUID,
              email: "viewer@example.com",
              balance: 100,
              monetization_clicks: 600,
              monetized: "true",
              has_cancelled_monetization: false,
              mutuals: [],
            },
          },
          ad_impressions: {
            data: {
              view_count: 1,
              earned_count: 1,
              last_earned_at: opts.lastEarnedIso,
              total_earned: 10,
            },
          },
        },
        rpcImpl: async (name) => {
          if (name === "match_viewer_saved_audiences") {
            return { data: opts.matchRow ? [opts.matchRow] : [], error: null };
          }
          if (name === "claim_ad_earning_atomic") {
            return {
              data: {
                success: true,
                new_balance: 110,
                net_credited: 10,
                new_clicks: 601,
                views_used: 2,
                max_views: 4,
                is_monetized: true,
                affiliate_credited: true,
                agent_commission_applied: true,
                agent_commission_amount: 0,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      });

      const handleEarnClaim = mod.handleEarnClaim as (
        s: unknown,
        adId: string,
        email: string,
        reqEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const res = await withDenoEnvStub(() =>
        handleEarnClaim(sb, AD_ID, "viewer@example.com", "viewer@example.com", {
          telemetry: [{ x: 1, y: 1, t: 1 }],
        })
      );
      return { status: res.status, json: await res.json(), rpc: sb.rpc };
    };

    const validMatch = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 1,
      last_seen_at: BEFORE_AD_ISO,
      first_seen_at: BEFORE_AD_ISO,
    };
    const sevenHoursAgoLive = new Date(Date.now() - 7 * 3600_000).toISOString();

    // Matched saved viewer passes 7h spacing under savedFrequencyCap=4 (6h spacing)
    const ok = await runEdgeClaim({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: validMatch,
    });
    expect(ok.status).toBe(200);
    expect(ok.rpc).toHaveBeenCalledWith("claim_ad_earning_atomic", expect.any(Object));

    // Self-seeded cold viewer (first_seen_at >= ad.created_at) hits 429 RETARGET_COOLDOWN at 7h
    const selfSeeded = await runEdgeClaim({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: { ...validMatch, first_seen_at: AFTER_AD_ISO },
    });
    expect(selfSeeded.status).toBe(429);
    expect(selfSeeded.json.code).toBe("RETARGET_COOLDOWN");

    // Owner-match guard ignores spoofed advertiserId -> never calls match RPC & hits 429
    const spoofed = await runEdgeClaim({
      adUserId: ADV_UUID,
      retargetAdvId: SPOOF_UUID,
      userFreqCap: 2,
      savedFrequencyCap: 4,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: validMatch,
    });
    expect(spoofed.status).toBe(429);
    expect(spoofed.rpc).not.toHaveBeenCalledWith("match_viewer_saved_audiences", expect.any(Object));

    // savedFrequencyCap (1) < user_frequency_cap (3) never lowers cap (9h passes 8h spacing)
    const neverLower = await runEdgeClaim({
      userFreqCap: 3,
      savedFrequencyCap: 1,
      lastEarnedIso: new Date(Date.now() - 9 * 3600_000).toISOString(),
      matchRow: validMatch,
    });
    expect(neverLower.status).toBe(200);
    expect(neverLower.rpc).not.toHaveBeenCalledWith("match_viewer_saved_audiences", expect.any(Object));
  });

  it("Edge earn-payout/claimFallback.ts enforces savedFrequencyCap, cooldown spacing, custom targetCount, owner guard, and self-seeding block", async () => {
    const runEdgeFallback = async (opts: {
      adUserId?: string;
      retargetAdvId?: string;
      userFreqCap: number;
      savedFrequencyCap: number;
      existingViews: number;
      earnedCount: number;
      lastEarnedIso: string;
      matchRow: Record<string, unknown> | null;
      mode?: "all_plus_new" | "custom";
      targetCount?: number;
      enrolledCount?: number;
    }) => {
      const mod = await withDenoEnvStub(async () =>
        loadEdgeModuleForTest("supabase/functions/earn-payout/claimFallback.ts", {
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
            jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
          },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: vi.fn(),
            resolveUserIdByEmailEdge: async () => VIEWER_UUID,
          },
          "./tokenAndArchive.ts": { archiveExhaustedAd: async () => {} },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: opts.userFreqCap,
              dailyUserCap: opts.userFreqCap,
              minSpacingMs: Math.max(2 * 3600_000, Math.floor(86_400_000 / opts.userFreqCap)),
              broadeningStage: 0,
              isUnpaidPlatform: false,
            }),
          },
          "../_shared/retargetCohort.ts": {
            loadReservedSlotsByAdIdsEdge: async () => ({ [AD_ID]: 990 }),
            evaluateFreshCohortEnrollmentEdge: () => ({ allowed: false, reservedSlots: 990, unreservedSlots: 0 }),
          },
        })
      );

      const sb = makeEdgeSupabaseStub({
        tables: {
          users: {
            data: {
              id: VIEWER_UUID,
              email: "viewer@example.com",
              balance: 50,
              monetization_clicks: 600,
              monetized: "true",
              has_cancelled_monetization: false,
              atw_tier: "ATW1",
              attention_worth_score: 1,
              mutuals: [],
            },
          },
          ad_impressions: {
            data:
              opts.existingViews > 0
                ? {
                    id: "imp-1",
                    view_count: opts.existingViews,
                    today_view_count: opts.existingViews,
                    last_viewed_at: opts.lastEarnedIso,
                    earned_count: opts.earnedCount,
                    today_earned_count: opts.earnedCount,
                    last_earned_at: opts.lastEarnedIso,
                    total_earned: opts.earnedCount * 10,
                  }
                : null,
          },
          addsactive: { data: { id: AD_ID }, error: null },
        },
        rpcImpl: async (name) => {
          if (name === "match_viewer_saved_audiences") {
            return { data: opts.matchRow ? [opts.matchRow] : [], error: null };
          }
          if (name === "get_saved_audience_enrolled_counts") {
            return { data: [{ ad_id: AD_ID, enrolled_count: opts.enrolledCount ?? 0 }], error: null };
          }
          return { data: { success: true }, error: null };
        },
      });

      const executeDirectDbEarnFallback = mod.executeDirectDbEarnFallback as (
        p: Record<string, unknown>
      ) => Promise<Response>;
      const res = await withDenoEnvStub(() =>
        executeDirectDbEarnFallback({
          supabase: sb,
          adId: AD_ID,
          cleanEmail: "viewer@example.com",
          adRow: {
            id: AD_ID,
            user_id: opts.adUserId ?? ADV_UUID,
            user_email: "adv@example.com",
            cost_per_impression: 20,
            user_frequency_cap: opts.userFreqCap,
            campaign_days: 1,
            created_at: AD_CREATED_ISO,
            retarget_spec: {
              mode: opts.mode ?? "all_plus_new",
              includeMask: AUDIENCE_FLAG.VIEWED,
              savedFrequencyCap: opts.savedFrequencyCap,
              includeNew: true,
              ...(opts.mode === "custom" ? { targetCount: opts.targetCount ?? 5 } : {}),
              advertiserId: opts.retargetAdvId ?? ADV_UUID,
            },
          },
          currentImpCount: 10,
          targetImpressions: 1000,
          rawCpi: 20,
          earnedRate: 10,
          onRecordPayment: async () => ({
            reference: "ref-1",
            metadata: {},
            brandName: "Brand",
            categoryLabel: "Business",
            sourceLabel: "Ad View",
          }),
        })
      );
      return { status: res.status, json: await res.json(), rpc: sb.rpc };
    };

    const validMatch = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 1,
      last_seen_at: BEFORE_AD_ISO,
      first_seen_at: BEFORE_AD_ISO,
    };
    const sevenHoursAgoLive = new Date(Date.now() - 7 * 3600_000).toISOString();

    // Boosted saved viewer passes 7h spacing & returns cap=4
    const boosted = await runEdgeFallback({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      existingViews: 1,
      earnedCount: 1,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: validMatch,
    });
    expect(boosted.status).toBe(200);
    expect(boosted.json.cap).toBe(4);

    // Custom targetCount full treats fresh matched viewer as cold -> 409 SLOTS_RESERVED
    const customFull = await runEdgeFallback({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      mode: "custom",
      targetCount: 5,
      enrolledCount: 5,
      existingViews: 0,
      earnedCount: 0,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: validMatch,
    });
    expect(customFull.status).toBe(409);
    expect(customFull.json.code).toBe("SLOTS_RESERVED");

    // Owner-match guard ignores spoofed advertiserId -> 409 SLOTS_RESERVED
    const spoofed = await runEdgeFallback({
      adUserId: ADV_UUID,
      retargetAdvId: SPOOF_UUID,
      userFreqCap: 2,
      savedFrequencyCap: 4,
      existingViews: 0,
      earnedCount: 0,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: validMatch,
    });
    expect(spoofed.status).toBe(409);
    expect(spoofed.rpc).not.toHaveBeenCalledWith("match_viewer_saved_audiences", expect.any(Object));

    // Self-seeded cold viewer (first_seen_at >= ad.created_at) hits 429 RETARGET_COOLDOWN at 7h
    const selfSeeded = await runEdgeFallback({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      existingViews: 1,
      earnedCount: 1,
      lastEarnedIso: sevenHoursAgoLive,
      matchRow: { ...validMatch, first_seen_at: AFTER_AD_ISO },
    });
    expect(selfSeeded.status).toBe(429);
    expect(selfSeeded.json.code).toBe("RETARGET_COOLDOWN");

    // savedFrequencyCap (1) < user_frequency_cap (3) never lowers cap
    const neverLower = await runEdgeFallback({
      userFreqCap: 3,
      savedFrequencyCap: 1,
      existingViews: 1,
      earnedCount: 1,
      lastEarnedIso: new Date(Date.now() - 9 * 3600_000).toISOString(),
      matchRow: validMatch,
    });
    expect(neverLower.status).toBe(200);
    expect(neverLower.json.cap).toBe(3);
  });

  it("Web app/api/seen/route.ts enforces savedFrequencyCap, never lowers cap, honors custom targetCount, and blocks hybrid self-seeding", async () => {
    const runWebSeen = async (opts: {
      adUserId?: string;
      retargetAdvId?: string;
      userFreqCap: number;
      savedFrequencyCap: number;
      currentViews: number;
      matchRow: Record<string, unknown> | null;
      mode?: "all_plus_new" | "custom";
      targetCount?: number;
      enrolledCount?: number;
    }) => {
      vi.resetModules();
      const secret = "web-seen-test-secret";
      const servedAt = String(Date.now() - 5000);
      const token = crypto
        .createHmac("sha256", secret)
        .update(`${AD_ID}:viewer@example.com:${servedAt}`)
        .digest("hex");
      const seenMultipliers: number[] = [];

      const rpcMock = vi.fn(async (name: string) => {
        if (name === "match_viewer_saved_audiences") {
          return { data: opts.matchRow ? [opts.matchRow] : [], error: null };
        }
        if (name === "get_saved_audience_enrolled_counts") {
          return { data: [{ ad_id: AD_ID, enrolled_count: opts.enrolledCount ?? 0 }], error: null };
        }
        return { data: null, error: null };
      });
      const mockDb = {
        rpc: rpcMock,
        from: vi.fn((table: string) => {
          const chain: Record<string, unknown> = {};
          const self = () => chain;
          chain.select = self;
          chain.eq = self;
          chain.maybeSingle = async () => {
            if (table === "addsactive") {
              return {
                data: {
                  user_id: opts.adUserId ?? ADV_UUID,
                  is_admin_post: false,
                  cost_per_impression: 20,
                  impressions: 1000,
                  impression_count: 10,
                  mutual_targets: [],
                  user_frequency_cap: opts.userFreqCap,
                  user_email: "adv@example.com",
                  campaign_days: 1,
                  created_at: AD_CREATED_ISO,
                  approved_at: AD_CREATED_ISO,
                  retarget_spec: {
                    mode: opts.mode ?? "all_plus_new",
                    includeMask: AUDIENCE_FLAG.VIEWED,
                    savedFrequencyCap: opts.savedFrequencyCap,
                    includeNew: true,
                    ...(opts.mode === "custom" ? { targetCount: opts.targetCount ?? 1 } : {}),
                    advertiserId: opts.retargetAdvId ?? ADV_UUID,
                  },
                },
                error: null,
              };
            }
            if (table === "ad_impressions") {
              return { data: { view_count: opts.currentViews }, error: null };
            }
            return { data: null, error: null };
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@example.com"),
        isAdminEmail: () => false,
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => VIEWER_UUID),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          hget: vi.fn(async () => null),
          hset: vi.fn(async () => 1),
          hsetnx: vi.fn(async () => 1),
          sadd: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
        },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/deviceType", () => ({
        resolveClickHouseCountry: () => "NG",
        resolveClickHouseDeviceType: () => "web",
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/targetingEngine", () => ({
        getEarnTokenCandidateSecrets: () => [secret],
        verifyHmacSignature: () => true,
        computeCampaignBroadeningPlan: () => ({
          effectiveUserCap: opts.userFreqCap,
          maxPossibleUserCap: opts.userFreqCap,
          dailyUserCap: opts.userFreqCap,
          broadeningStage: 0,
          isPlatformPost: false,
        }),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: vi.fn(async () => 11),
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: true })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 601,
          isMonetized: true,
          atwTier: "ATW1",
          attentionWorthScore: 1,
          isExempt: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
          milestoneNotified: false,
        })),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({ recordLiveTimeseriesTick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/ads/eightHourWindowCap", async (importOriginal) => {
        const actual = (await importOriginal()) as Record<string, unknown>;
        return {
          ...actual,
          resolveDailyRetargetMultiplier: () => opts.userFreqCap,
          consumeEightHourWindowQuota: vi.fn(async (args: { dailyRetargetMultiplier: number }) => {
            seenMultipliers.push(args.dailyRetargetMultiplier);
            return { allowed: true, unavailable: false, limit: args.dailyRetargetMultiplier * 2, count: 1, resetInSeconds: 3600 };
          }),
        };
      });

      try {
        const route = await import("@/app/api/seen/route");
        const req = new NextRequest("http://localhost/api/seen", {
          method: "POST",
          body: JSON.stringify({ adId: AD_ID, token, servedAt }),
        });
        const res = await route.POST(req);
        return { status: res.status, json: await res.json(), seenMultipliers, rpcMock };
      } finally {
        vi.doUnmock("@/lib/ads/eightHourWindowCap");
        vi.doUnmock("@/lib/targetingEngine");
      }
    };

    const validMatch = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 2,
      last_seen_at: SEVEN_HOURS_AGO,
      first_seen_at: BEFORE_AD_ISO,
    };

    // Matched saved viewer passes view #3 (savedFrequencyCap=4 > user_frequency_cap=2) & boosts 8h multiplier to 4
    const boosted = await runWebSeen({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      currentViews: 2,
      matchRow: validMatch,
    });
    expect(boosted.status).toBe(200);
    expect(boosted.json.frequencyCapped).toBeUndefined();
    expect(boosted.seenMultipliers).toEqual([4]);

    // savedFrequencyCap (1) < user_frequency_cap (3) never lowers cap
    const neverLower = await runWebSeen({
      userFreqCap: 3,
      savedFrequencyCap: 1,
      currentViews: 2,
      matchRow: validMatch,
    });
    expect(neverLower.status).toBe(200);
    expect(neverLower.json.frequencyCapped).toBeUndefined();
    expect(neverLower.seenMultipliers).toEqual([3]);

    // Hybrid self-seeding blocked: first_seen_at >= ad.created_at keeps viewer at base cap 2 -> frequencyCapped=true
    const selfSeeded = await runWebSeen({
      userFreqCap: 2,
      savedFrequencyCap: 4,
      currentViews: 2,
      matchRow: { ...validMatch, first_seen_at: AFTER_AD_ISO },
    });
    expect(selfSeeded.status).toBe(200);
    expect(selfSeeded.json.frequencyCapped).toBe(true);
    expect(selfSeeded.json.cap).toBe(2);

    // Custom targetCount full treats fresh viewer (currentViews=0) as cold (does not boost 8h multiplier)
    const customFull = await runWebSeen({
      mode: "custom",
      targetCount: 1,
      enrolledCount: 1,
      userFreqCap: 2,
      savedFrequencyCap: 4,
      currentViews: 0,
      matchRow: validMatch,
    });
    expect(customFull.status).toBe(200);
    expect(customFull.seenMultipliers).toEqual([2]);
    expect(customFull.rpcMock).toHaveBeenCalledWith("get_saved_audience_enrolled_counts", { p_ad_ids: [AD_ID] });

    // Owner-match guard ignores spoofed advertiserId
    const spoofed = await runWebSeen({
      adUserId: ADV_UUID,
      retargetAdvId: SPOOF_UUID,
      userFreqCap: 2,
      savedFrequencyCap: 4,
      currentViews: 2,
      matchRow: validMatch,
    });
    expect(spoofed.status).toBe(200);
    expect(spoofed.json.frequencyCapped).toBe(true);
    expect(spoofed.rpcMock).not.toHaveBeenCalledWith("match_viewer_saved_audiences", expect.any(Object));
  });
});

describe("Review round regression guards (thenable RPC, owner-match fallback, custom cap, 365d, 0->1 trigger, grace null)", () => {
  const AD_ID = "00000000-0000-4000-8000-0000000000cc";
  const AD_CREATED_ISO = "2026-12-28T08:00:00Z";
  const BEFORE_AD_ISO = "2026-12-27T12:00:00Z";
  const NOW_MS = Date.parse("2026-12-28T12:00:00Z");

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("upgrades existing advertiser_audience rows from historical timestamps and handles 0->1 custom enrollment trigger", () => {
    const sql = readRepo("supabase/migrations/20261229000000_saved_audience_history.sql");
    expect(sql).toContain("LEAST(last_seen_at, last_engaged_at)");
    expect(sql).toContain("ALTER COLUMN first_seen_at SET NOT NULL");
    expect(sql).not.toMatch(/ALTER\s+TABLE\s+IF\s+EXISTS\s+public\.advertiser_audience\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+first_seen_at/i);

    const impTrg = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_impression()"),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_cta_click()")
    );
    expect(impTrg).toContain("TG_OP = 'UPDATE' AND COALESCE(OLD.view_count, 0) = 0");
  });

  it("never grants saved-viewer grace when viewerMatch is null (unflushed cold viewer after Stage 1->0 extension)", async () => {
    const savedOnlySpec = {
      mode: "all",
      includeMask: AUDIENCE_FLAG.VIEWED,
      excludeMask: 0,
      savedFrequencyCap: 5,
      includeNew: false,
      advertiserId: ADV_UUID,
    };
    const webRes = evaluateSavedAudienceDelivery({
      rawSpec: savedOnlySpec,
      viewerMatch: null,
      alreadyEnrolledViews: 1,
      savedEnrolledCount: 0,
      broadeningStage: 0,
      nowMs: NOW_MS,
      adCreatedAt: AD_CREATED_ISO,
    });
    expect(webRes.isSavedViewer).toBe(false);
    expect(webRes.eligible).toBe(false);
    expect(webRes.effectiveCapOverride).toBeNull();

    const edgeSharedPath = "../../supabase/functions/_shared/savedAudience.ts";
    const edgeShared = (await import(/* @vite-ignore */ edgeSharedPath)) as {
      evaluateSavedAudienceDeliveryEdge: typeof evaluateSavedAudienceDelivery;
    };
    const edgeRes = edgeShared.evaluateSavedAudienceDeliveryEdge({
      rawSpec: savedOnlySpec,
      viewerMatch: null,
      alreadyEnrolledViews: 1,
      savedEnrolledCount: 0,
      broadeningStage: 0,
      nowMs: NOW_MS,
      adCreatedAt: AD_CREATED_ISO,
    });
    expect(edgeRes.isSavedViewer).toBe(false);
    expect(edgeRes.eligible).toBe(false);
    expect(edgeRes.effectiveCapOverride).toBeNull();
  });

  it("Edge engagementActions, engagementSeenClick, and claimFallback survive Postgrest-like thenable rpc() without .catch and enforce email owner fallback", async () => {
    const makeThenableRpc = (
      impl: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>
    ) =>
      vi.fn((name: string, args: Record<string, unknown>) => ({
        then(onFulfilled: (v: { data: unknown; error: unknown }) => unknown, onRejected?: (e: unknown) => unknown) {
          return impl(name, args).then(onFulfilled, onRejected);
        },
      }));

    const validMatch = {
      advertiser_id: ADV_UUID,
      flags: AUDIENCE_FLAG.VIEWED,
      cta_mask: 0,
      category_mask: AD_CATEGORY_BIT.business,
      view_count: 1,
      last_seen_at: BEFORE_AD_ISO,
      first_seen_at: BEFORE_AD_ISO,
    };

    // 1. Edge earn-payout/engagementActions.ts on mode="custom" with thenable-only rpc()
    const earnSeenWinLimits: number[] = [];
    const earnSeenMod = await withDenoEnvStub(async () =>
      loadEdgeModuleForTest("supabase/functions/earn-payout/engagementActions.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", effectiveClicks: 600, holdingCap: 30000, isUnlimited: false }),
        },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: (msg: string, status: number, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": {
          isUpstashQuotaCircuitOpen: () => false,
          upstashPipeline: async (cmds: Array<Array<string | number>>) => {
            for (const c of cmds) {
              if (c[0] === "EVAL" && String(c[3]).startsWith("ad:8h_win:")) {
                earnSeenWinLimits.push(Number(c[4]));
              }
            }
            return cmds.map((c) => {
              if (c[0] === "GET") return { result: null };
              if (c[0] === "SET") return { result: "OK" };
              if (c[0] === "HGET") return { result: "0" };
              if (c[0] === "EXISTS") return { result: 0 };
              if (c[0] === "EVAL") return { result: [1, 1, 28800] };
              return { result: "OK" };
            });
          },
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: vi.fn(async (_s: unknown, email: string) =>
            email === "adv@example.com" ? ADV_UUID : VIEWER_UUID
          ),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 2,
            maxPossibleUserCap: 2,
            dailyUserCap: 2,
            broadeningStage: 0,
          }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: async () => ({ ok: true, lockedInRedis: false }),
          archiveExhaustedAd: async () => {},
          extractFeedTokenParams: (b: Record<string, unknown>) => ({ token: b.token || "", servedAtRaw: b.servedAt }),
          getEarnSigningCandidateSecrets: () => ["s"],
          getEarnSigningSecret: () => "s",
          hashEdgeToken: async () => "h1",
          releaseEdgeMutualLock: async () => {},
          signHmacToken: async () => "sig",
          tryBurnEdgeFeedProgressWithStatus: async () => "ok",
          verifyFeedTokenMandatory: async () => null,
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false }),
          releaseEdgeAdBudgetSlot: async () => {},
        },
      })
    );
    const makeCustomSb = (enrolledCount: number, adUserId?: string, retargetAdvId = ADV_UUID) => {
      const rpc = makeThenableRpc(async (name) => {
        if (name === "match_viewer_saved_audiences") return { data: [validMatch], error: null };
        if (name === "get_saved_audience_enrolled_counts") {
          return { data: [{ ad_id: AD_ID, enrolled_count: enrolledCount }], error: null };
        }
        if (name === "increment_user_click_progress") {
          return { data: [{ new_click_count: 601, prev_clicks: 600, monetized: true }], error: null };
        }
        return { data: { success: true }, error: null };
      });
      const base = makeEdgeSupabaseStub({
        tables: {
          addsactive: {
            data: {
              id: AD_ID,
              ...(adUserId ? { user_id: adUserId } : {}),
              user_email: "adv@example.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              cost_per_impression: 20,
              impressions: 1000,
              impression_count: 10,
              mutual_targets: [],
              user_frequency_cap: 2,
              campaign_days: 1,
              created_at: AD_CREATED_ISO,
              retarget_spec: {
                mode: "custom",
                targetCount: 2,
                includeMask: AUDIENCE_FLAG.VIEWED,
                savedFrequencyCap: 4,
                includeNew: true,
                advertiserId: retargetAdvId,
              },
            },
          },
          users: {
            data: {
              id: VIEWER_UUID,
              monetization_clicks: 600,
              monetized: "true",
              ad_account_status: "active",
              is_blocked: false,
            },
          },
        },
        rpcImpl: async () => ({ data: null, error: null }),
      });
      return { from: base.from, rpc };
    };

    const sbCustomOk = makeCustomSb(0, undefined, ADV_UUID);
    const earnSeenOk = await withDenoEnvStub(() =>
      (earnSeenMod.handleSeenAction as (s: unknown, a: string, e: string, r: string, b: Record<string, unknown>) => Promise<Response>)(
        sbCustomOk,
        AD_ID,
        "viewer@example.com",
        "viewer@example.com",
        { token: "tok", servedAt: String(Date.now() - 5000) }
      )
    );
    expect(earnSeenOk.status).toBe(200);
    // Without Promise.resolve(...).catch(), thenable rpc() threw TypeError and left limit at 4 instead of 8!
    expect(earnSeenWinLimits).toEqual([8]);

    // 2. Edge campaigns-action/engagementSeenClick.ts: thenable rpc() + owner mismatch with absent user_id
    const seenMultipliers: number[] = [];
    const campSeenMod = await withDenoEnvStub(async () =>
      loadEdgeModuleForTest("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status: number, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          isUpstashQuotaCircuitOpen: () => false,
          releaseEdgeLocalRateLimit: () => {},
          upstashPipeline: async (cmds: Array<Array<string | number>>) =>
            cmds.map((c) => {
              if (c[0] === "GET") return { result: null };
              if (c[0] === "SET") return { result: "OK" };
              if (c[0] === "HGET") return { result: "0" };
              if (c[0] === "EXISTS") return { result: 0 };
              return { result: "OK" };
            }),
        },
        "../_shared/telemetryReplay.ts": { buildEdgeTelemetryReplayKeys: async () => ({ primary: "p" }) },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: vi.fn(async (_s: unknown, email: string) =>
            email === "adv@example.com" ? ADV_UUID : VIEWER_UUID
          ),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 2,
            maxPossibleUserCap: 2,
            dailyUserCap: 2,
            broadeningStage: 0,
          }),
        },
        "../_shared/eightHourWindowCap.ts": {
          resolveDailyRetargetMultiplierEdge: () => 2,
          consumeEightHourWindowQuotaEdge: async (args: { dailyRetargetMultiplier: number }) => {
            seenMultipliers.push(args.dailyRetargetMultiplier);
            return { allowed: true, unavailable: false, limit: args.dailyRetargetMultiplier * 2, count: 1, resetInSeconds: 3600 };
          },
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 1,
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          handleRecordHighlightImpression: async () => new Response("ok"),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }),
          tryBufferEdgeUserClickProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
          verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: NOW_MS, tokenScope: "feed" }),
        },
      })
    );
    await withDenoEnvStub(() =>
      (campSeenMod.handleRecordSeen as (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
        makeCustomSb(0, undefined, ADV_UUID),
        "viewer@example.com",
        { adId: AD_ID, token: "tok", servedAt: String(NOW_MS - 5000) }
      )
    );
    await withDenoEnvStub(() =>
      (campSeenMod.handleRecordSeen as (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
        makeCustomSb(0, undefined, SPOOF_UUID),
        "viewer@example.com",
        { adId: AD_ID, token: "tok", servedAt: String(NOW_MS - 5000) }
      )
    );
    expect(seenMultipliers).toEqual([4, 2]);

    // 3. Edge earn-payout/claimFallback.ts with thenable-only rpc() on mode="custom"
    const fbMod = await withDenoEnvStub(async () =>
      loadEdgeModuleForTest("supabase/functions/earn-payout/claimFallback.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
          jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: async (_s: unknown, email: string) =>
            email === "adv@example.com" ? ADV_UUID : VIEWER_UUID,
        },
        "./tokenAndArchive.ts": { archiveExhaustedAd: async () => {} },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 2,
            dailyUserCap: 2,
            minSpacingMs: 43_200_000,
            broadeningStage: 0,
            isUnpaidPlatform: false,
          }),
        },
        "../_shared/retargetCohort.ts": {
          loadReservedSlotsByAdIdsEdge: async () => ({ [AD_ID]: 990 }),
          evaluateFreshCohortEnrollmentEdge: () => ({ allowed: false, reservedSlots: 990, unreservedSlots: 0 }),
        },
      })
    );
    const fbRes = await withDenoEnvStub(() =>
      (fbMod.executeDirectDbEarnFallback as (p: Record<string, unknown>) => Promise<Response>)({
        supabase: makeCustomSb(0, undefined, ADV_UUID),
        adId: AD_ID,
        cleanEmail: "viewer@example.com",
        adRow: {
          id: AD_ID,
          user_email: "adv@example.com",
          cost_per_impression: 20,
          user_frequency_cap: 2,
          campaign_days: 1,
          created_at: AD_CREATED_ISO,
          retarget_spec: {
            mode: "custom",
            targetCount: 2,
            includeMask: AUDIENCE_FLAG.VIEWED,
            savedFrequencyCap: 4,
            includeNew: true,
            advertiserId: ADV_UUID,
          },
        },
        currentImpCount: 10,
        targetImpressions: 1000,
        rawCpi: 20,
        earnedRate: 10,
        onRecordPayment: async () => ({ reference: "ref-1", metadata: {}, brandName: "B", categoryLabel: "B", sourceLabel: "Ad View" }),
      })
    );
    expect(fbRes.status).toBe(200);
    expect((await fbRes.json()).cap).toBe(4);
  });

  it("Edge earn-payout/claimProcessor.ts enforces custom targetCount, owner email fallback, and 365d campaign_days", async () => {
    const runEdgeClaim = async (opts: {
      retargetSpec: Record<string, unknown>;
      enrolledCount: number;
      existingViews: number;
      lastEarnedHoursAgo: number;
      campaignDays?: number;
      userFreqCap?: number;
    }) => {
      const mod = await withDenoEnvStub(async () =>
        loadEdgeModuleForTest("supabase/functions/earn-payout/claimProcessor.ts", {
          "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ isBotSuspect: false }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            isAdminEmail: () => false,
            jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }) },
          "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => ({ persisted: true }) },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: async () => [{ result: null }, { result: [] }, { result: "0" }] },
          "../_shared/userIdResolver.ts": {
            resolveUserIdByEmailEdge: async (_s: unknown, email: string) =>
              email === "adv@example.com" ? ADV_UUID : VIEWER_UUID,
          },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: opts.userFreqCap ?? 2,
              dailyUserCap: 1,
              minSpacingMs: 86_400_000,
              broadeningStage: 0,
            }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "lo" }),
            archiveExhaustedAd: async () => {},
            buildEdgeTelemetryReplayKeys: async () => ({ primary: "p", coarse: "c", extraKeys: [] }),
            checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "th1", progressAlreadyCounted: false }),
            commitEdgeEarnTokens: async () => {},
            extractFeedTokenParams: () => ({ token: "tok", servedAtRaw: String(Date.now() - 25_000) }),
            releaseEdgeEarnClaimLockAndPace: async () => {},
            verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
          },
          "./claimGuards.ts": {
            checkPollVoteSatisfiedEdge: async () => true,
            clearEdgePerAdPohRetry: async () => {},
            enrichRpcEarningPaymentMetadata: async () => {},
            incrementEdgePerAdPohRetry: async () => 1,
            MAX_POH_RETRIES: 3,
            POH_CHALLENGE_TYPES: ["tap"],
            releaseEdgeAdBudgetSlot: async () => {},
            reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false, skipAdCounter: true }),
          },
          "./claimFallback.ts": {
            executeDirectDbEarnFallback: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          },
        })
      );
      const sb = makeEdgeSupabaseStub({
        tables: {
          addsactive: {
            data: {
              id: AD_ID,
              user_email: "adv@example.com", // intentionally omit user_id (like Redis ad:detail cache)
              cost_per_impression: 20,
              impressions: 1000,
              impression_count: 10,
              completed_at: null,
              is_paused: false,
              is_admin_post: false,
              mutual_targets: [],
              user_frequency_cap: opts.userFreqCap ?? 2,
              campaign_days: opts.campaignDays ?? 1,
              created_at: AD_CREATED_ISO,
              retarget_spec: opts.retargetSpec,
            },
          },
          users: {
            data: {
              id: VIEWER_UUID,
              email: "viewer@example.com",
              balance: 100,
              monetization_clicks: 600,
              monetized: "true",
              has_cancelled_monetization: false,
              mutuals: [],
            },
          },
          ad_impressions: {
            data: {
              view_count: opts.existingViews,
              earned_count: Math.max(1, opts.existingViews),
              last_earned_at: new Date(Date.now() - opts.lastEarnedHoursAgo * 3600_000).toISOString(),
              total_earned: 10,
            },
          },
        },
        rpcImpl: async (name) => {
          if (name === "match_viewer_saved_audiences") {
            return {
              data: [
                {
                  advertiser_id: ADV_UUID,
                  flags: AUDIENCE_FLAG.VIEWED,
                  cta_mask: 0,
                  category_mask: AD_CATEGORY_BIT.business,
                  view_count: 1,
                  last_seen_at: BEFORE_AD_ISO,
                  first_seen_at: BEFORE_AD_ISO,
                },
              ],
              error: null,
            };
          }
          if (name === "get_saved_audience_enrolled_counts") {
            return { data: [{ ad_id: AD_ID, enrolled_count: opts.enrolledCount }], error: null };
          }
          if (name === "claim_ad_earning_atomic") {
            return {
              data: {
                success: true,
                new_balance: 110,
                net_credited: 10,
                new_clicks: 601,
                views_used: 2,
                max_views: 4,
                is_monetized: true,
                affiliate_credited: true,
                agent_commission_applied: true,
                agent_commission_amount: 0,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      });
      const res = await withDenoEnvStub(() =>
        (mod.handleEarnClaim as (s: unknown, a: string, e: string, r: string, b: Record<string, unknown>) => Promise<Response>)(
          sb,
          AD_ID,
          "viewer@example.com",
          "viewer@example.com",
          { telemetry: [{ x: 1, y: 1, t: 1 }] }
        )
      );
      return { status: res.status, rpc: sb.rpc };
    };

    const customSpec = {
      mode: "custom",
      targetCount: 1,
      includeMask: AUDIENCE_FLAG.VIEWED,
      savedFrequencyCap: 4,
      includeNew: true,
      advertiserId: ADV_UUID,
    };

    // Custom cohort full + fresh viewer (view_count=0) MUST NOT get boosted spacing
    const fullFresh = await runEdgeClaim({
      retargetSpec: customSpec,
      enrolledCount: 1,
      existingViews: 0,
      lastEarnedHoursAgo: 7,
    });
    expect(fullFresh.status).toBe(429);

    // Custom cohort full + already-enrolled viewer (view_count=1) KEEPS boosted spacing
    const fullEnrolled = await runEdgeClaim({
      retargetSpec: customSpec,
      enrolledCount: 1,
      existingViews: 1,
      lastEarnedHoursAgo: 7,
    });
    expect(fullEnrolled.status).toBe(200);

    // Absent user_id still rejects spoofed advertiserId via email owner lookup
    const spoofed = await runEdgeClaim({
      retargetSpec: { ...customSpec, mode: "all_plus_new", advertiserId: SPOOF_UUID },
      enrolledCount: 0,
      existingViews: 1,
      lastEarnedHoursAgo: 7,
    });
    expect(spoofed.status).toBe(429);
    expect(spoofed.rpc).not.toHaveBeenCalledWith("match_viewer_saved_audiences", expect.any(Object));

    // 120-day extended campaign with savedFrequencyCap=120 -> dailyCap=ceil(120/120)=1 (24h spacing -> 429 at 13h)
    const extended120 = await runEdgeClaim({
      retargetSpec: {
        mode: "all_plus_new",
        includeMask: AUDIENCE_FLAG.VIEWED,
        savedFrequencyCap: 120,
        includeNew: true,
        advertiserId: ADV_UUID,
      },
      enrolledCount: 0,
      existingViews: 1,
      lastEarnedHoursAgo: 13,
      campaignDays: 120,
      userFreqCap: 100,
    });
    expect(extended120.status).toBe(429);
  });

  it("Web claimProcessor enforces custom targetCount, owner email fallback when user_id absent, and 365d campaign_days", async () => {
    const runWebClaim = async (opts: {
      retargetSpec: Record<string, unknown>;
      enrolledCount: number;
      existingViews: number;
      lastEarnedHoursAgo: number;
      campaignDays?: number;
      userFreqCap?: number;
    }) => {
      vi.resetModules();
      const nowMs = Date.parse("2026-12-28T12:00:00Z");
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "match_viewer_saved_audiences") {
          return {
            data: [
              {
                advertiser_id: ADV_UUID,
                flags: AUDIENCE_FLAG.VIEWED,
                cta_mask: 0,
                category_mask: AD_CATEGORY_BIT.business,
                view_count: 1,
                last_seen_at: BEFORE_AD_ISO,
                first_seen_at: BEFORE_AD_ISO,
              },
            ],
            error: null,
          };
        }
        if (name === "get_saved_audience_enrolled_counts") {
          return { data: [{ ad_id: AD_ID, enrolled_count: opts.enrolledCount }], error: null };
        }
        if (name === "claim_ad_earning_atomic") {
          return {
            data: {
              success: true,
              balance: 110,
              clicks: 601,
              net_credited: 10,
              gross_credited: 10,
              raw_cpi: 20,
              views_used: 2,
              max_views: 4,
              daily_user_cap: 4,
              is_monetized: true,
              affiliate_credited: true,
              agent_commission_applied: true,
              agent_commission_amount: 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const mockDb = {
        rpc: rpcMock,
        from: vi.fn((table: string) => {
          const chain: Record<string, unknown> = {};
          chain.select = () => chain;
          chain.eq = () => chain;
          chain.maybeSingle = async () =>
            table === "ad_impressions"
              ? {
                  data: {
                    view_count: opts.existingViews,
                    earned_count: Math.max(1, opts.existingViews),
                    last_earned_at: new Date(nowMs - opts.lastEarnedHoursAgo * 3600_000).toISOString(),
                    total_earned: 10,
                  },
                  error: null,
                }
              : { data: null, error: null };
          return chain;
        }),
      };
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), sadd: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async (email: string) =>
          email === "adv@example.com" ? ADV_UUID : VIEWER_UUID
        ),
        primeUserIdCache: vi.fn(),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
      vi.doMock("@/lib/earn/redisSync", () => ({
        syncPostEarnCaches: vi.fn(async () => {}),
        publishEarnSideEffects: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/earn/claimPostProcess", async (importOriginal) => {
        const actual = (await importOriginal()) as Record<string, unknown>;
        return {
          ...actual,
          checkPreEarnMonetizationGate: vi.fn(async () => ({
            cachedProfPre: { id: VIEWER_UUID, monetized: true, monetization_clicks: 600, mutuals: [] },
          })),
          recordEarningLedgerSealWeb: vi.fn(async () => {}),
          syncClaimLedgerRow: vi.fn(async () => {}),
          notifyAtomicEarnMilestones: vi.fn(async () => null),
        };
      });
      const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
      const out = await processEarnClaim({
        request: new NextRequest("http://localhost/api/earn", { method: "POST" }),
        adId: AD_ID,
        emailKey: "viewer@example.com",
        rawCpi: 20,
        bonusSeconds: 0,
        attentionSharePercent: 49.2,
        now: nowMs,
        logToTerminal: () => {},
        cachedProf: { id: VIEWER_UUID, monetized: true, monetization_clicks: 600, mutuals: [] },
        adDetail: {
          id: AD_ID,
          user_email: "adv@example.com", // intentionally omit user_id
          cost_per_impression: 20,
          impressions: 1000,
          impression_count: 10,
          user_frequency_cap: opts.userFreqCap ?? 2,
          campaign_days: opts.campaignDays ?? 1,
          created_at: AD_CREATED_ISO,
          approved_at: AD_CREATED_ISO,
          retarget_spec: opts.retargetSpec,
        },
      });
      return { out, rpcMock };
    };

    const customSpec = {
      mode: "custom",
      targetCount: 1,
      includeMask: AUDIENCE_FLAG.VIEWED,
      savedFrequencyCap: 4,
      includeNew: true,
      advertiserId: ADV_UUID,
    };

    expect((await runWebClaim({ retargetSpec: customSpec, enrolledCount: 1, existingViews: 0, lastEarnedHoursAgo: 7 })).out.errorResponse?.status).toBe(429);
    expect((await runWebClaim({ retargetSpec: customSpec, enrolledCount: 1, existingViews: 1, lastEarnedHoursAgo: 7 })).out.errorResponse).toBeUndefined();
    const spoofed = await runWebClaim({
      retargetSpec: { ...customSpec, mode: "all_plus_new", advertiserId: SPOOF_UUID },
      enrolledCount: 0,
      existingViews: 1,
      lastEarnedHoursAgo: 7,
    });
    expect(spoofed.out.errorResponse?.status).toBe(429);
    expect(spoofed.rpcMock).not.toHaveBeenCalledWith("match_viewer_saved_audiences", expect.any(Object));
    // 120-day extended campaign with savedFrequencyCap=120 -> dailyCap=1 -> 429 at 13h
    expect(
      (
        await runWebClaim({
          retargetSpec: {
            mode: "all_plus_new",
            includeMask: AUDIENCE_FLAG.VIEWED,
            savedFrequencyCap: 120,
            includeNew: true,
            advertiserId: ADV_UUID,
          },
          enrolledCount: 0,
          existingViews: 1,
          lastEarnedHoursAgo: 13,
          campaignDays: 120,
          userFreqCap: 100,
        })
      ).out.errorResponse?.status
    ).toBe(429);
  });

  it("respects autoBroaden=false across Web and Edge delivery evaluation while defaulting to true", async () => {
    const edgePath = "../../supabase/functions/_shared/savedAudience.ts";
    const edgeMod = await import(/* @vite-ignore */ edgePath);
    const baseSpec = {
      mode: "all" as const,
      includeMask: AUDIENCE_FLAG.VIEWED,
      excludeMask: 0,
      ctaMask: 0,
      categoryMask: 0,
      recencyDays: null,
      minViews: 1,
      targetCount: null,
      includeNew: false,
      savedFrequencyCap: 2,
      advertiserId: ADV_UUID,
    };

    const webDefault = evaluateSavedAudienceDelivery({
      rawSpec: baseSpec,
      viewerMatch: null,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 0,
      broadeningStage: 1,
    });
    const edgeDefault = edgeMod.evaluateSavedAudienceDeliveryEdge({
      rawSpec: baseSpec,
      viewerMatch: null,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 0,
      broadeningStage: 1,
    });
    expect(webDefault.eligible).toBe(true);
    expect(edgeDefault.eligible).toBe(true);

    const optOutSpec = { ...baseSpec, autoBroaden: false };
    const webOptOut = evaluateSavedAudienceDelivery({
      rawSpec: optOutSpec,
      viewerMatch: null,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 0,
      broadeningStage: 2,
    });
    const edgeOptOut = edgeMod.evaluateSavedAudienceDeliveryEdge({
      rawSpec: optOutSpec,
      viewerMatch: null,
      alreadyEnrolledViews: 0,
      savedEnrolledCount: 0,
      broadeningStage: 2,
    });
    expect(webOptOut.eligible).toBe(false);
    expect(edgeOptOut.eligible).toBe(false);
  });

  it("requires autoBroaden agreement on Web/Edge write routes, UI polish, zero-RTT caches, and SQL hardening", async () => {
    const { isAutoBroadenDeclined } = await import("@/lib/ads/savedAudience");
    const edgePath = "../../supabase/functions/_shared/savedAudience.ts";
    const edgeMod = await import(/* @vite-ignore */ edgePath);

    for (const mode of ["all", "all_plus_new", "custom"] as const) {
      expect(isAutoBroadenDeclined({ mode, autoBroaden: false })).toBe(true);
      expect(isAutoBroadenDeclined({ mode, auto_broaden: false })).toBe(true);
      expect(isAutoBroadenDeclined({ mode, autoBroaden: true })).toBe(false);
      expect(isAutoBroadenDeclined({ mode })).toBe(false);
      expect(edgeMod.isAutoBroadenDeclinedEdge({ mode, autoBroaden: false })).toBe(true);
      expect(edgeMod.isAutoBroadenDeclinedEdge({ mode, auto_broaden: false })).toBe(true);
      expect(edgeMod.isAutoBroadenDeclinedEdge({ mode, autoBroaden: true })).toBe(false);
      expect(edgeMod.isAutoBroadenDeclinedEdge({ mode })).toBe(false);
    }
    expect(isAutoBroadenDeclined({ mode: "off", autoBroaden: false })).toBe(false);
    expect(edgeMod.isAutoBroadenDeclinedEdge({ mode: "off", autoBroaden: false })).toBe(false);

    // Mandatory consent on all Web & Edge campaign write routes + Step 1 & submit UI
    for (const file of [
      "app/api/adsubmit/route.ts",
      "app/api/campaigns/create/route.ts",
      "app/api/campaigns/submit/route.ts",
      "lib/admin/adminCampaignEditAndDirect.ts",
      "components/Ad/useAdSubmission.ts",
    ]) {
      expect(readRepo(file)).toContain("isAutoBroadenDeclined");
    }
    expect(readRepo("supabase/functions/campaigns-action/manageAds.ts")).toContain("isAutoBroadenDeclinedEdge");
    expect(readRepo("components/Ad/page.tsx")).toContain("isAutoBroadenDeclined(formSelections.retargetSpec)");

    // UI polish: borderless checkbox rows, gap between box and text, consistent font size, required note
    const tsx = readRepo("components/Ad/SavedAudienceSection.tsx");
    const css = readRepo("components/Ad/SavedAudienceSection.module.css");
    expect(tsx).toContain("Required to use Saved Audience.");
    expect(css).toContain("border: none;");
    expect(css).toContain("gap: 12px;");
    expect(css).not.toContain(".checkRow:hover {\n  border-color: var(--primary);");
    expect(css).not.toContain("0.6875rem");
    expect(css).not.toContain("0.78rem");
    expect(css).toContain("font-size: 0.8125rem;");

    // Zero-RTT Redis + L1 caching parity on Web & Edge
    const webSrv = readRepo("lib/ads/savedAudienceServer.ts");
    const edgeShared = readRepo("supabase/functions/_shared/savedAudience.ts");
    const edgeHandler = readRepo("supabase/functions/campaigns-action/savedAudience.ts");
    const edgeFeed = readRepo("supabase/functions/campaigns-action/feedAds.ts");
    expect(webSrv).toContain("retarget:active_advs:v1");
    expect(webSrv).toContain("aud:match:v1:");
    expect(webSrv).toContain("aud:enrolled:v1:");
    expect(edgeShared).toContain("retarget:active_advs:v1");
    expect(edgeShared).toContain("aud:summary:v1:");
    expect(edgeShared).toContain("aud:cnt:v1:");
    expect(edgeShared).toContain("aud:match:v1:");
    expect(edgeShared).toContain("aud:enrolled:v1:");
    expect(edgeHandler).toContain("getSavedAudienceSummaryCachedEdge");
    expect(edgeHandler).toContain("getSavedAudienceFilteredCountCachedEdge");
    expect(edgeFeed).toContain("getActiveRetargetAdvertiserIdsEdge");

    // SQL scale & autoBroaden=false enforcement
    const sqlHist = readRepo("supabase/migrations/20261229000000_saved_audience_history.sql");
    expect(sqlHist).toContain("WITH scanned AS MATERIALIZED");
    expect(sqlHist).toContain("Lock-free fast path");
    for (const mig of [
      "supabase/migrations/20261229000200_saved_audience_claim_cap_and_gdpr.sql",
      "supabase/migrations/20261229000300_ad_delivery_control_and_new_signups.sql",
    ]) {
      const s = readRepo(mig);
      expect(s).toContain("v_retarget_auto_broaden");
      expect(s).toContain("'RETARGET_ONLY'");
    }
  });
});
