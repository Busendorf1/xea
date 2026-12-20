import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  computeReservedSlotsFromRows,
  evaluateFreshCohortEnrollment,
  getStaleReservationCutoffMs,
} from "../ads/retargetCohort";
import { buildOrderedCandidateFeed } from "../feed/feedRankerAndInterleaver";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

describe("Retarget Cohort Lock-In (Slot Reservation)", () => {
  it("reserves remaining slots for enrolled users and enforces floor(I / K) cohort sizing with clean tail remainder", () => {
    const I = 10;
    const K = 3;

    // 0 enrolled: fresh A allowed (unreserved 10 >= 3)
    expect(
      evaluateFreshCohortEnrollment({
        impressionsTarget: I,
        impressionCount: 0,
        effectiveUserCap: K,
        broadeningStage: 0,
        reservedSlots: 0,
      }).allowed
    ).toBe(true);

    // 3 enrolled users (A, B, C each viewed 1/3): delivered = 3, remaining = 7, reserved = 6, unreserved = 1 < 3
    const blocked = evaluateFreshCohortEnrollment({
      impressionsTarget: I,
      impressionCount: 3,
      effectiveUserCap: K,
      broadeningStage: 0,
      reservedSlots: 6,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("SLOTS_RESERVED");
    expect(blocked.remainingBudget).toBe(7);
    expect(blocked.reservedSlots).toBe(6);
    expect(blocked.unreservedSlots).toBe(1);

    // Even while A, B, C complete view 2/3 (delivered = 6, remaining = 4, reserved = 3, unreserved = 1 < 3): still blocked!
    const stillBlocked = evaluateFreshCohortEnrollment({
      impressionsTarget: I,
      impressionCount: 6,
      effectiveUserCap: K,
      broadeningStage: 0,
      reservedSlots: 3,
    });
    expect(stillBlocked.allowed).toBe(false);
    expect(stillBlocked.reason).toBe("SLOTS_RESERVED");

    // Once A, B, C finish all 3/3 (delivered = 9, remaining = 1, reserved = 0, unreserved = 1):
    // tail remainder (10 % 3 = 1) is NOT stranded — fresh user D may claim it!
    const tail = evaluateFreshCohortEnrollment({
      impressionsTarget: I,
      impressionCount: 9,
      effectiveUserCap: K,
      broadeningStage: 0,
      reservedSlots: 0,
    });
    expect(tail.allowed).toBe(true);
    expect(tail.reason).toBe("TAIL_REMAINDER");
    expect(tail.unreservedSlots).toBe(1);
  });

  it("allows single-view campaigns (K <= 1) and platform posts unconditionally while budget remains", () => {
    const single = evaluateFreshCohortEnrollment({
      impressionsTarget: 5,
      impressionCount: 4,
      effectiveUserCap: 1,
      broadeningStage: 0,
      reservedSlots: 99,
    });
    expect(single.allowed).toBe(true);
    expect(single.reason).toBe("PLATFORM_OR_SINGLE_VIEW");

    const platform = evaluateFreshCohortEnrollment({
      impressionsTarget: 0,
      impressionCount: 0,
      effectiveUserCap: 10,
      broadeningStage: 0,
      reservedSlots: 0,
      isPlatformPost: true,
    });
    expect(platform.allowed).toBe(true);

    const exhausted = evaluateFreshCohortEnrollment({
      impressionsTarget: 5,
      impressionCount: 5,
      effectiveUserCap: 3,
      broadeningStage: 0,
      reservedSlots: 0,
    });
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.reason).toBe("CAMPAIGN_EXHAUSTED");
  });

  it("keeps reservations active during Stage 0 cooldown and releases stale ones in Stage 1 / Stage 2 rollover", () => {
    const nowMs = Date.now();
    const minSpacingMs = 8 * HOUR_MS; // 3x/day

    const rows = [
      // Completed user (3/3) -> 0 reserved
      { view_count: 3, last_viewed_at: new Date(nowMs - 1 * HOUR_MS).toISOString() },
      // Active enrolled user in cooldown (1/3, viewed 2h ago) -> reserves 2
      { view_count: 1, last_viewed_at: new Date(nowMs - 2 * HOUR_MS).toISOString() },
      // Ghosted user (1/3, viewed 30h ago) -> reserves 2 in Stage 0, released in Stage 1 & Stage 2!
      { view_count: 1, last_viewed_at: new Date(nowMs - 30 * HOUR_MS).toISOString() },
      // Moderately stale user (2/3, viewed 10h ago) -> reserves 1 in Stage 0 & 1, released in Stage 2!
      { view_count: 2, last_viewed_at: new Date(nowMs - 10 * HOUR_MS).toISOString() },
    ];

    expect(getStaleReservationCutoffMs(0, minSpacingMs, nowMs)).toBeNull();
    // Stage 0: all incomplete enrolled users keep reservations (2 + 2 + 1 = 5)
    expect(computeReservedSlotsFromRows(rows, 3, 0, minSpacingMs, nowMs)).toBe(5);
    // Stage 1: cutoff = max(24h, 16h) = 24h -> 30h ghost released (2 + 1 = 3)
    expect(computeReservedSlotsFromRows(rows, 3, 1, minSpacingMs, nowMs)).toBe(3);
    // Stage 2 (Rollover): cutoff = max(6h, 8h) = 8h -> 30h & 10h ghosts released (only 2h active user = 2)
    expect(computeReservedSlotsFromRows(rows, 3, 2, minSpacingMs, nowMs)).toBe(2);

    // Stage 2 rollover allows fresh users to claim unreserved budget even when unreserved < K
    const rolloverOpen = evaluateFreshCohortEnrollment({
      impressionsTarget: 10,
      impressionCount: 6,
      effectiveUserCap: 3,
      broadeningStage: 2,
      reservedSlots: 2, // remaining 4, unreserved 2 < 3
    });
    expect(rolloverOpen.allowed).toBe(true);
    expect(rolloverOpen.reason).toBe("ROLLOVER_OPEN");
  });

  it("prioritizes due retargeted ads strictly ahead of fresh ads and blocks fresh users on reserved campaigns", () => {
    const nowMs = Date.now();
    const todayDate = new Date(nowMs).toISOString().slice(0, 10);

    const rawAds = [
      // Fresh ad with HUGE bid (should still come AFTER due retargeted ad!)
      {
        id: "fresh-high-bid",
        user_email: "adv-fresh@example.com",
        country: "Nigeria",
        targeting_all: true,
        impressions: 100,
        impression_count: 10,
        cost_per_impression: 500,
        bid_price: 500,
        is_bidded: true,
        user_frequency_cap: 1,
        campaign_days: 1,
        created_at: new Date(nowMs - 2 * HOUR_MS).toISOString(),
      },
      // Fresh ad whose remaining slots are reserved for enrolled viewers -> MUST be excluded!
      {
        id: "fresh-reserved-blocked",
        user_email: "adv-reserved@example.com",
        country: "Nigeria",
        targeting_all: true,
        impressions: 10,
        impression_count: 3,
        cost_per_impression: 400,
        bid_price: 400,
        is_bidded: true,
        user_frequency_cap: 3,
        campaign_days: 1,
        created_at: new Date(nowMs - 2 * HOUR_MS).toISOString(),
      },
      // Enrolled retargeted ad due for view 2/3 (even though budget is tight, enrolled user is NOT blocked!)
      {
        id: "retarget-due-enrolled",
        user_email: "adv-ret@example.com",
        country: "Nigeria",
        targeting_all: true,
        impressions: 10,
        impression_count: 6,
        cost_per_impression: 76,
        user_frequency_cap: 3,
        campaign_days: 1,
        created_at: new Date(nowMs - 10 * HOUR_MS).toISOString(),
      },
    ];

    const impMap = new Map([
      [
        "retarget-due-enrolled",
        {
          view_count: 1,
          today_view_count: 1,
          last_viewed_at: new Date(nowMs - 9 * HOUR_MS).toISOString(), // > 8h spacing
        },
      ],
    ]);

    const { orderedCandidateAds } = buildOrderedCandidateFeed({
      rawAds,
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: impMap,
      todayPacingMap: {},
      todayDate,
      nowMs,
      reservedSlotsByAdId: {
        "fresh-reserved-blocked": 6, // remaining 7, reserved 6, unreserved 1 < 3 -> blocked!
        "retarget-due-enrolled": 3, // remaining 4, reserved 3, BUT viewer IS enrolled -> allowed!
      },
    });

    const ids = orderedCandidateAds.map((a) => a.id);
    expect(ids).toEqual(["retarget-due-enrolled", "fresh-high-bid"]);
    expect(ids).not.toContain("fresh-reserved-blocked");
  });

  it("SQL migration 20261220010000 and Edge modules enforce full cohort lock-in parity", () => {
    const migrationSql = fs.readFileSync(
      path.resolve(__dirname, "../../supabase/migrations/20261220010000_retarget_lock_in_reservations.sql"),
      "utf8"
    );
    expect(migrationSql).toContain("idx_ad_impressions_ad_active_retarget");
    expect(migrationSql).toContain("CREATE OR REPLACE FUNCTION public.get_ads_reserved_slots");
    expect(migrationSql).toContain("pg_advisory_xact_lock(hashtext('ad_cohort:' || p_ad_id::TEXT)::BIGINT)");
    expect(migrationSql).toContain("'code', 'SLOTS_RESERVED'");
    expect(migrationSql).toContain("CASE WHEN m.cur_views > 0 THEN 500.0 ELSE 0.0 END");
    expect(migrationSql).toContain("CASE WHEN f.is_retarget_priority THEN 0 ELSE 1 END ASC");

    const edgeFeed = fs
      .readFileSync(
        path.resolve(__dirname, "../../supabase/functions/campaigns-action/feedAds.ts"),
        "utf8"
      )
      .replace(/\r\n/g, "\n");
    expect(edgeFeed).toContain("loadReservedSlotsByAdIdsEdge");
    expect(edgeFeed).toContain("evaluateFreshCohortEnrollmentEdge");
    expect(edgeFeed).toContain("...spacedRetargeted,\n    ...spacedFresh,");

    const edgeClaim = fs.readFileSync(
      path.resolve(__dirname, "../../supabase/functions/earn-payout/claimProcessor.ts"),
      "utf8"
    );
    expect(edgeClaim).toContain('code === "SLOTS_RESERVED"');

    const edgeFallback = fs.readFileSync(
      path.resolve(__dirname, "../../supabase/functions/earn-payout/claimFallback.ts"),
      "utf8"
    );
    expect(edgeFallback).toContain('code: "SLOTS_RESERVED"');
  });
});
