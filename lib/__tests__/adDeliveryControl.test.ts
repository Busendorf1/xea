import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_AD_EXTENSION_STEP_DAYS,
  MAX_AD_TOTAL_EXTENSION_DAYS,
  NEW_SIGNUP_WINDOW_DAYS,
  hasSufficientNewSignupSupply,
  isNewSignupViewer,
  validateDeliveryControlInput,
} from "../ads/deliveryControl";
import { computeCampaignBroadeningPlan } from "../targeting/broadeningPlan";
import { buildOrderedCandidateFeed } from "../feed/feedRankerAndInterleaver";
import { evaluateFreshCohortEnrollment } from "../ads/retargetCohort";
import { getCampaignDaysInfo } from "../../components/MyAds/adUtils";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

describe("Ad Delivery Control (Extend Days, New Sign-ups First, Smart Broadening & Retarget Cohort)", () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enforces max 3 days per extension, max 30 days cumulative, and valid expired-campaign runway", () => {
    const baseAd = {
      id: "ad-ext-1",
      user_email: "adv@paayh.com",
      campaign_days: 5,
      created_at: new Date(now - 3 * DAY_MS).toISOString(),
      approved_at: new Date(now - 3 * DAY_MS).toISOString(),
      impressions: 1000,
      impression_count: 200,
      cost_per_impression: 25,
      extension_days_used: 0,
      allow_new_signups: false,
      allow_smart_broadening: true,
      is_rollover: false,
      broadening_stage: 0,
    };

    // > 3 days at a time rejected
    const overStep = validateDeliveryControlInput({ extendDays: 4 }, baseAd, now);
    expect(overStep.ok).toBe(false);
    if (!overStep.ok) expect(overStep.code).toBe("INVALID_EXTENSION_STEP");

    // Fractional / negative rejected
    expect(validateDeliveryControlInput({ extendDays: 1.5 }, baseAd, now).ok).toBe(false);
    expect(validateDeliveryControlInput({ extendDays: -1 }, baseAd, now).ok).toBe(false);

    // No-op rejected
    const noop = validateDeliveryControlInput({ extendDays: 0 }, baseAd, now);
    expect(noop.ok).toBe(false);
    if (!noop.ok) expect(noop.code).toBe("NO_CHANGES");

    // Cumulative 30-day cap enforced
    const at28 = { ...baseAd, extension_days_used: 28 };
    const over30 = validateDeliveryControlInput({ extendDays: 3 }, at28, now);
    expect(over30.ok).toBe(false);
    if (!over30.ok) expect(over30.code).toBe("EXTENSION_LIMIT_REACHED");

    const fit2 = validateDeliveryControlInput({ extendDays: 2 }, at28, now);
    expect(fit2.ok).toBe(true);
    if (fit2.ok) {
      expect(fit2.appliedExtendDays).toBe(2);
      expect(fit2.nextExtensionDaysUsed).toBe(30);
      expect(fit2.remainingExtensionDays).toBe(0);
    }

    // Apply All clamps extension to remaining days (here 2d instead of 3d) and enables both toggles
    const applyAllAt28 = validateDeliveryControlInput({ applyAll: true }, at28, now);
    expect(applyAllAt28.ok).toBe(true);
    if (applyAllAt28.ok) {
      expect(applyAllAt28.appliedExtendDays).toBe(2);
      expect(applyAllAt28.nextAllowNewSignups).toBe(true);
      expect(applyAllAt28.nextAllowSmartBroadening).toBe(true);
    }

    // Expired rollover ad extended by +3d gets fresh 3-day runway from NOW and resets rollover when < 80% elapsed
    const expiredAd = {
      ...baseAd,
      campaign_days: 5,
      created_at: new Date(now - 9 * DAY_MS).toISOString(),
      approved_at: new Date(now - 9 * DAY_MS).toISOString(),
      is_rollover: true,
      broadening_stage: 2,
    };
    const extendedExpired = validateDeliveryControlInput({ extendDays: 3 }, expiredAd, now);
    expect(extendedExpired.ok).toBe(true);
    if (extendedExpired.ok) {
      const nextEndMs = new Date(extendedExpired.nextScheduledEndAt).getTime();
      expect(nextEndMs).toBe(now + 3 * DAY_MS);
      expect(extendedExpired.nextCampaignDays).toBe(12);
      expect(extendedExpired.nextIsRollover).toBe(false);
      expect(extendedExpired.nextBroadeningStage).toBe(0);
      expect(extendedExpired.resetRollover).toBe(true);
    }

    // Extending a 20-day rollover campaign at day 22 by +3d lands at 22/25 = 0.88 (Stage 1, NOT Stage 2!)
    const longExpiredAd = {
      ...baseAd,
      campaign_days: 20,
      created_at: new Date(now - 22 * DAY_MS).toISOString(),
      approved_at: new Date(now - 22 * DAY_MS).toISOString(),
      impressions: 1000,
      impression_count: 300,
      is_rollover: true,
      broadening_stage: 2,
      allow_smart_broadening: true,
    };
    const extendedToStage1 = validateDeliveryControlInput({ extendDays: 3 }, longExpiredAd, now);
    expect(extendedToStage1.ok).toBe(true);
    if (extendedToStage1.ok) {
      expect(extendedToStage1.durationRatioAfter).toBeCloseTo(22 / 25, 4);
      expect(extendedToStage1.nextIsRollover).toBe(false);
      expect(extendedToStage1.nextBroadeningStage).toBe(1);
      expect(extendedToStage1.resetRollover).toBe(true);
    }

    // Same 0.88 window with >=80% delivered resets straight to Stage 0
    const highDeliveryExtended = validateDeliveryControlInput(
      { extendDays: 3 },
      { ...longExpiredAd, impression_count: 850 },
      now
    );
    expect(highDeliveryExtended.ok).toBe(true);
    if (highDeliveryExtended.ok) {
      expect(highDeliveryExtended.nextIsRollover).toBe(false);
      expect(highDeliveryExtended.nextBroadeningStage).toBe(0);
      expect(highDeliveryExtended.resetRollover).toBe(true);
    }

    // At 30/30 used, toggle-only Apply All still succeeds
    const at30 = { ...baseAd, extension_days_used: MAX_AD_TOTAL_EXTENSION_DAYS };
    const toggleOnlyAll = validateDeliveryControlInput({ applyAll: true }, at30, now);
    expect(toggleOnlyAll.ok).toBe(true);
    if (toggleOnlyAll.ok) {
      expect(toggleOnlyAll.appliedExtendDays).toBe(0);
      expect(toggleOnlyAll.nextAllowNewSignups).toBe(true);
      expect(toggleOnlyAll.nextAllowSmartBroadening).toBe(true);
    }

    // Platform & completed ads rejected
    expect(validateDeliveryControlInput({ applyAll: true }, { ...baseAd, is_admin_post: true, cost_per_impression: 0 }, now).ok).toBe(false);
    expect(validateDeliveryControlInput({ applyAll: true }, { ...baseAd, completed_at: new Date(now).toISOString() }, now).ok).toBe(false);
  });

  it("holds Stage 0 for Extend-Days-only ads before 100%, preserves default policy, and rolls over at 100%", () => {
    const adAt85 = {
      id: "ad-stage1-control",
      campaign_days: 10,
      created_at: new Date(now - 8.5 * DAY_MS).toISOString(),
      approved_at: new Date(now - 8.5 * DAY_MS).toISOString(),
      impressions: 1000,
      impression_count: 300,
      cost_per_impression: 25,
      user_frequency_cap: 2,
    };

    // No action taken -> default current broadening policy (Stage 1, zero cap expansion)
    const defPlan = computeCampaignBroadeningPlan(adAt85, now);
    expect(defPlan.broadeningStage).toBe(1);
    expect(defPlan.effectiveUserCap).toBe(2);
    expect(defPlan.holdStrictTargeting).toBe(false);

    // Explicit Extend-Days-only (both toggles off) -> holds strict Stage 0 between 80%-100%
    const strictPlan = computeCampaignBroadeningPlan(
      {
        ...adAt85,
        allow_new_signups: false,
        allow_smart_broadening: false,
        broadening_control_updated_at: new Date(now - HOUR_MS).toISOString(),
      },
      now
    );
    expect(strictPlan.broadeningStage).toBe(0);
    expect(strictPlan.holdStrictTargeting).toBe(true);

    // At >=100% elapsed with remaining impressions and no further extension -> Stage 2 rollover runs
    const expiredStrict = computeCampaignBroadeningPlan(
      {
        ...adAt85,
        created_at: new Date(now - 10.5 * DAY_MS).toISOString(),
        approved_at: new Date(now - 10.5 * DAY_MS).toISOString(),
        allow_new_signups: false,
        allow_smart_broadening: false,
        broadening_control_updated_at: new Date(now - 2 * DAY_MS).toISOString(),
      },
      now
    );
    expect(expiredStrict.broadeningStage).toBe(2);
    expect(expiredStrict.isRollover).toBe(true);
  });

  it("prioritizes niche new sign-ups, falls straight to smart broadening when none/few/exhausted, and enforces retarget cohort lock-in + 80% offline release", () => {
    const todayDate = new Date(now).toISOString().slice(0, 10);
    const newSignupCreated = new Date(now - 2 * DAY_MS).toISOString();
    const oldUserCreated = new Date(now - (NEW_SIGNUP_WINDOW_DAYS + 30) * DAY_MS).toISOString();

    expect(isNewSignupViewer(newSignupCreated, now)).toBe(true);
    expect(isNewSignupViewer(oldUserCreated, now)).toBe(false);
    expect(hasSufficientNewSignupSupply({ availableNewSignups: 0, remainingImpressions: 100, effectiveUserCap: 2 })).toBe(false);
    expect(hasSufficientNewSignupSupply({ availableNewSignups: null, remainingImpressions: 100, effectiveUserCap: 2 })).toBe(false);
    expect(hasSufficientNewSignupSupply({ availableNewSignups: 20, remainingImpressions: 100, effectiveUserCap: 2 })).toBe(true);

    // Ad at 85% elapsed (Stage 1) with allow_new_signups=true, allow_smart_broadening=false
    const newSignupFirstAd = {
      id: "ad-new-signup-first",
      user_email: "adv@example.com",
      country: "Nigeria",
      state: ["Lagos"],
      interest: ["FinTech"],
      impressions: 100,
      impression_count: 30,
      cost_per_impression: 25,
      user_frequency_cap: 1,
      campaign_days: 10,
      created_at: new Date(now - 8.5 * DAY_MS).toISOString(),
      approved_at: new Date(now - 8.5 * DAY_MS).toISOString(),
      allow_new_signups: true,
      allow_smart_broadening: false,
      broadening_control_updated_at: new Date(now - HOUR_MS).toISOString(),
    };

    const regularBroadenedAd = {
      id: "ad-regular-fresh",
      user_email: "adv2@example.com",
      country: "Nigeria",
      targeting_all: true,
      impressions: 100,
      impression_count: 10,
      cost_per_impression: 200,
      bid_price: 200,
      is_bidded: true,
      user_frequency_cap: 1,
      campaign_days: 10,
      created_at: new Date(now - 2 * DAY_MS).toISOString(),
    };

    // 1. Niche new sign-up viewer sees ad-new-signup-first FIRST (ahead of high-bid regular fresh ad!)
    const forNewNiche = buildOrderedCandidateFeed({
      rawAds: [regularBroadenedAd, newSignupFirstAd],
      viewerProfile: {
        email: "newuser@example.com",
        created_at: newSignupCreated,
        country: "Nigeria",
        state: "Lagos",
        interest: ["FinTech"],
      },
      emailKey: "newuser@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
      recentNewSignupCount: 50,
    });
    expect(forNewNiche.orderedCandidateAds.map((a) => a.id)).toEqual([
      "ad-new-signup-first",
      "ad-regular-fresh",
    ]);

    // 2. Old out-of-niche viewer does NOT see ad-new-signup-first while new sign-up supply is ready
    const forOldWhileSupplyReady = buildOrderedCandidateFeed({
      rawAds: [regularBroadenedAd, newSignupFirstAd],
      viewerProfile: {
        email: "olduser@example.com",
        created_at: oldUserCreated,
        country: "Nigeria",
        state: "Kano",
        interest: ["Sports"],
      },
      emailKey: "olduser@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
      recentNewSignupCount: 50,
    });
    expect(forOldWhileSupplyReady.orderedCandidateAds.map((a) => a.id)).toEqual(["ad-regular-fresh"]);

    // 3. When new sign-ups are 0 / exhausted, old out-of-niche viewer goes straight to smart broadening!
    const forOldWhenExhausted = buildOrderedCandidateFeed({
      rawAds: [regularBroadenedAd, newSignupFirstAd],
      viewerProfile: {
        email: "olduser@example.com",
        created_at: oldUserCreated,
        country: "Nigeria",
        state: "Kano",
        interest: ["Sports"],
      },
      emailKey: "olduser@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
      recentNewSignupCount: 0,
    });
    expect(forOldWhenExhausted.orderedCandidateAds.map((a) => a.id)).toContain("ad-new-signup-first");

    // 3b. Per-ad niche exhaustion overrides country-wide supply:
    // Country has plenty of signups (50), BUT this narrow-niche ad has 0 eligible/unexhausted niche signups!
    const forOldWhenNicheExhausted = buildOrderedCandidateFeed({
      rawAds: [regularBroadenedAd, newSignupFirstAd],
      viewerProfile: {
        email: "olduser@example.com",
        created_at: oldUserCreated,
        country: "Nigeria",
        state: "Kano",
        interest: ["Sports"],
      },
      emailKey: "olduser@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
      recentNewSignupCount: 50,
      recentNewSignupCountByAdId: { "ad-new-signup-first": 0 },
    });
    expect(forOldWhenNicheExhausted.orderedCandidateAds.map((a) => a.id)).toContain(
      "ad-new-signup-first"
    );

    // 4. Retarget cohort lock-in for new sign-ups:
    // Cohort full (remaining 6, reserved 6, K=3): blocked in Stage 0 AND even in Stage 1 until offline slots release!
    expect(
      evaluateFreshCohortEnrollment({
        impressionsTarget: 9,
        impressionCount: 3,
        effectiveUserCap: 3,
        broadeningStage: 0,
        reservedSlots: 6,
      }).allowed
    ).toBe(false);
    // At 80% end date (Stage 1), offline user's 2 slots released (reserved drops from 6 -> 3, unreserved = 3 >= K=3) -> new user CAN enroll!
    expect(
      evaluateFreshCohortEnrollment({
        impressionsTarget: 9,
        impressionCount: 3,
        effectiveUserCap: 3,
        broadeningStage: 1,
        reservedSlots: 3,
      }).allowed
    ).toBe(true);
    // Once that new user fills the slot (reserved back to 5, unreserved = 1 < K=3) -> NO new user sees it again!
    expect(
      evaluateFreshCohortEnrollment({
        impressionsTarget: 9,
        impressionCount: 4,
        effectiveUserCap: 3,
        broadeningStage: 1,
        reservedSlots: 4,
      }).allowed
    ).toBe(false);
  });

  it("POST /api/campaigns/delivery-control validates auth, ownership, step/30d caps, and invokes atomic RPC", async () => {
    let authEmail: string | null = null;
    const rpcSpy = vi.fn();
    const delSpy = vi.fn(async () => 1);
    const incrSpy = vi.fn(async () => 1);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => authEmail),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: vi.fn() },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: delSpy, incr: incrSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
      evictAdFromRedisCategoryPools: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/api/campaigns/delivery-control/route");

    // 401 when unauthenticated
    const r401 = await POST(
      new NextRequest("http://localhost/api/campaigns/delivery-control", {
        method: "POST",
        body: JSON.stringify({ adId: "11111111-1111-1111-1111-111111111111", applyAll: true }),
      })
    );
    expect(r401.status).toBe(401);

    // 400 when extendDays > 3
    authEmail = "owner@paayh.com";
    const rStep = await POST(
      new NextRequest("http://localhost/api/campaigns/delivery-control", {
        method: "POST",
        body: JSON.stringify({ adId: "11111111-1111-1111-1111-111111111111", extendDays: MAX_AD_EXTENSION_STEP_DAYS + 1 }),
      })
    );
    expect(rStep.status).toBe(400);
    expect(rpcSpy).not.toHaveBeenCalled();

    // 403 when RPC rejects non-owner
    rpcSpy.mockResolvedValueOnce({
      data: { success: false, code: "FORBIDDEN", error: "You do not own this campaign." },
      error: null,
    });
    const r403 = await POST(
      new NextRequest("http://localhost/api/campaigns/delivery-control", {
        method: "POST",
        body: JSON.stringify({ adId: "11111111-1111-1111-1111-111111111111", extendDays: 2 }),
      })
    );
    expect(r403.status).toBe(403);

    // 200 on Apply All
    rpcSpy.mockResolvedValueOnce({
      data: {
        success: true,
        ad_id: "11111111-1111-1111-1111-111111111111",
        user_email: "owner@paayh.com",
        ad_type: "business",
        country: "Nigeria",
        campaign_days: 8,
        scheduled_end_at: new Date(now + 3 * DAY_MS).toISOString(),
        extension_days_used: 3,
        remaining_extension_days: 27,
        applied_extend_days: 3,
        allow_new_signups: true,
        allow_smart_broadening: true,
        broadening_control_updated_at: new Date(now).toISOString(),
        is_rollover: false,
        broadening_stage: 0,
        reset_rollover: true,
      },
      error: null,
    });
    const rOk = await POST(
      new NextRequest("http://localhost/api/campaigns/delivery-control", {
        method: "POST",
        body: JSON.stringify({ adId: "11111111-1111-1111-1111-111111111111", applyAll: true }),
      })
    );
    expect(rOk.status).toBe(200);
    const jsonOk = await rOk.json();
    expect(jsonOk.success).toBe(true);
    expect(jsonOk.applied_extend_days).toBe(3);
    expect(jsonOk.allow_new_signups).toBe(true);
    expect(jsonOk.allow_smart_broadening).toBe(true);
    expect(delSpy).toHaveBeenCalled();
    expect(incrSpy).toHaveBeenCalled();
  });

  it("getCampaignDaysInfo honors extended scheduled_end_at and migration file contains required atomic SQL guards", () => {
    const daysInfo = getCampaignDaysInfo(
      {
        id: "ad-days",
        ad_content: "Test",
        created_at: new Date(now - 6 * DAY_MS).toISOString(),
        campaign_days: 5,
        scheduled_end_at: new Date(now + 3 * DAY_MS).toISOString(),
        impressions: 1000,
        impression_count: 100,
        completed_at: null,
      },
      now
    );
    expect(daysInfo.isRollover).toBe(false);
    expect(daysInfo.remaining).toBe(3);

    // Backend is_rollover + rollover_started_at immediately displays Rollover (+12d)
    const rolloverInfo = getCampaignDaysInfo(
      {
        id: "ad-rollover-12d",
        ad_content: "Rollover test",
        created_at: new Date(now - 20 * DAY_MS).toISOString(),
        approved_at: new Date(now - 19 * DAY_MS).toISOString(),
        campaign_days: 7,
        is_rollover: true,
        rollover_started_at: new Date(now - 12 * DAY_MS + 60_000).toISOString(),
        cost_per_impression: 25,
        impressions: 1000,
        impression_count: 250,
        completed_at: null,
      },
      now
    );
    expect(rolloverInfo.isRollover).toBe(true);
    expect(rolloverInfo.rolloverDays).toBe(12);

    // Unpaid platform posts never enter Rollover Mode in UI
    const platformInfo = getCampaignDaysInfo(
      {
        id: "ad-platform",
        ad_content: "Platform announcement",
        created_at: new Date(now - 10 * DAY_MS).toISOString(),
        campaign_days: 3,
        is_admin_post: true,
        cost_per_impression: 0,
        impressions: 0,
        impression_count: 0,
        completed_at: null,
      },
      now
    );
    expect(platformInfo.isRollover).toBe(false);
    expect(platformInfo.rolloverDays).toBe(0);

    // Uses approved_at over created_at so delayed approvals don't show Rollover early
    const approvedInfo = getCampaignDaysInfo(
      {
        id: "ad-delayed-approval",
        ad_content: "Delayed approval",
        created_at: new Date(now - 10 * DAY_MS).toISOString(),
        approved_at: new Date(now - 2 * DAY_MS).toISOString(),
        campaign_days: 5,
        cost_per_impression: 25,
        impressions: 1000,
        impression_count: 100,
        completed_at: null,
      },
      now
    );
    expect(approvedInfo.isRollover).toBe(false);
    expect(approvedInfo.remaining).toBe(3);

    const migrationPath = path.join(
      process.cwd(),
      "supabase/migrations/20261229000300_ad_delivery_control_and_new_signups.sql"
    );
    expect(fs.existsSync(migrationPath)).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          process.cwd(),
          "supabase/migrations/20261228150000_ad_delivery_control_and_new_signups.sql"
        )
      )
    ).toBe(false);
    const migration = fs.readFileSync(migrationPath, "utf8");
    expect(migration).toContain("extension_days_used");
    expect(migration).toContain("allow_new_signups");
    expect(migration).toContain("allow_smart_broadening");
    expect(migration).toContain("broadening_control_updated_at");
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.apply_ad_delivery_control");
    expect(migration).toContain("'NO_CHANGES'");
    expect(migration).toContain("v_next_stage := 1;");
    expect(migration).toContain("FOR UPDATE;");
    expect(migration).toContain("LEAST(365, COALESCE(a.campaign_days, 1))");
    expect(migration).toContain("COALESCE(acc.broadening_stage, 0) = s.eff_stage");
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.count_recent_new_signups");
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.count_eligible_new_signups_for_ad");
    expect(migration).toContain("REVOKE ALL ON FUNCTION public.apply_ad_delivery_control");
    expect(migration).toContain("REVOKE ALL ON FUNCTION public.count_eligible_new_signups_for_ad");
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(");
    expect(migration).toContain("v_hold_strict_targeting := (");
    expect(migration).toContain("v_broadening_ctrl_updated_at IS NOT NULL");
    expect(migration).toContain("AND NOT v_allow_smart_broadening");
    expect(migration).toContain("AND NOT v_allow_new_signups");
    expect(migration).toContain("AND v_dur_ratio < 1.0");
    expect(migration).toContain("IF v_hold_strict_targeting AND v_broadening_stage = 1 THEN");
    expect(migration).toContain("v_broadening_stage := 0;");
    expect(migration).toContain("OR (v_hold_strict_targeting AND v_cc_stage <> v_broadening_stage)");
    expect(migration).toContain("WHEN v_hold_strict_targeting THEN v_broadening_stage");
    expect(migration).toContain("AND COALESCE(broadening_stage, 0) > v_next_stage;");
    expect(migration).toContain("REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;");
    // Verify saved-audience claim caps, cohort counter isolation & Step 4 completed_ads grace window preserved verbatim
    const claim03 = migration.slice(
      migration.indexOf("CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(")
    );
    expect(claim03).toContain("v_safe_days := GREATEST(1, LEAST(365, COALESCE(v_campaign_days, 1)));");
    expect(claim03).not.toContain("LEAST(90, COALESCE(v_campaign_days, 1))");
    expect(claim03).toContain("public.paayh_saved_audience_row_matches(");
    expect(claim03).toContain("AS $$");
    expect(claim03).toContain("$$;");
    expect(claim03).toContain("v_aud_first_seen_at");
    expect(claim03).toContain("paayh_saved_audience_row_matches(jsonb,smallint,smallint,smallint,integer,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone)");
    expect(claim03).toContain("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
    expect(claim03).toContain("LEAST(5000000, GREATEST(v_effective_cap, GREATEST(1, COALESCE(v_user_freq_cap, 1)), v_saved_freq_cap))");
    expect(claim03).toContain("effective_cap = v_cohort_cap");
    expect(claim03).toContain("v_from_completed_ads := TRUE;");
    expect(claim03).toContain("v_is_final_seen_completion :=");
    expect(claim03).toContain("INTERVAL '10 minutes'");
    expect(claim03).toContain("COALESCE((to_jsonb(ca)->>'allow_new_signups')::boolean, FALSE)");
    expect(claim03).toContain("COALESCE((to_jsonb(ca)->>'allow_smart_broadening')::boolean, TRUE)");
    expect(claim03).toContain("public.safe_parse_timestamptz(to_jsonb(ca)->>'broadening_control_updated_at')");
    expect(claim03).not.toContain("pg_advisory_xact_lock");
    expect(claim03).not.toMatch(/INSERT\s+INTO\s+public\.notifications/i);
    expect(migration).toContain("NOTIFY pgrst, 'reload schema';");

    // Verify MyAdCardFooter uses existing i18n helper for Extend / Broaden
    const footerSrc = fs.readFileSync(
      path.join(process.cwd(), "components/MyAds/MyAdCardFooter.tsx"),
      "utf8"
    );
    expect(footerSrc).toContain('t("myads.extendBroaden", "Extend / Broaden")');

    // Verify Edge manageDeliveryControl uses canonical cache invalidation helper (not stale campaigns:user: key)
    const edgeCtrl = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/manageDeliveryControl.ts"),
      "utf8"
    );
    expect(edgeCtrl).toContain("invalidateUserCampaignsCacheEdge");
    expect(edgeCtrl).toContain("evictAdFromRedisCategoryPoolsEdge");
    expect(edgeCtrl).not.toContain("campaigns:user:");
    expect(edgeCtrl).toContain("MIGRATION_PENDING");
  });

  it("POST /api/campaigns/delivery-control fails closed with 503 pre-migration instead of faking saved toggles", async () => {
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    let calls = 0;
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: null,
          error: { code: "42883", message: "function apply_ad_delivery_control does not exist" },
        })),
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                calls += 1;
                if (calls === 1) {
                  return {
                    data: null,
                    error: { code: "42703", message: "column extension_days_used does not exist" },
                  };
                }
                return {
                  data: {
                    id: "11111111-1111-1111-1111-111111111111",
                    user_email: "owner@paayh.com",
                    impressions: 1000,
                    impression_count: 100,
                    cost_per_impression: 25,
                    campaign_days: 5,
                  },
                  error: null,
                };
              },
            }),
          }),
        })),
      },
    }));

    const { POST } = await import("../../app/api/campaigns/delivery-control/route");
    const r503 = await POST(
      new NextRequest("http://localhost/api/campaigns/delivery-control", {
        method: "POST",
        body: JSON.stringify({
          adId: "11111111-1111-1111-1111-111111111111",
          extendDays: 3,
          allowNewSignups: true,
        }),
      })
    );
    expect(r503.status).toBe(503);
    const body = await r503.json();
    expect(body.code).toBe("MIGRATION_PENDING");
  });
});
