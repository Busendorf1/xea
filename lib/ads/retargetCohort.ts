/**
 * Retarget Cohort Lock-In (Slot Reservation) helpers.
 *
 * Goal: When a paid campaign targets `effectiveUserCap = K > 1` views per user,
 * once a viewer sees the ad once (`view_count >= 1`), their remaining
 * `(K - view_count)` impressions are reserved from the campaign's remaining
 * budget so fresh users cannot drain those slots while the enrolled user is in
 * spacing cooldown.
 *
 * Cohort sizing:
 *   - Fresh users (`view_count === 0`) may enroll only when `unreserved >= K`
 *     (guaranteeing `floor(impressions / K)` full completions).
 *   - Tail remainder (`impressions % K`): when `reservedSlots === 0` and
 *     `unreserved > 0` (or `impressionsTarget < K`), allow fresh users to claim
 *     the leftover slot(s) so final impressions are never stranded.
 *
 * Deadlock prevention (stale release during Broadening / Rollover):
 *   - Stage 0 (normal active campaign): ALL enrolled users (`0 < view_count < K`)
 *     keep their reservations active, even while in spacing cooldown.
 *   - Stage 1 (broadening: >=80% elapsed & <80% delivered): release reservations
 *     from users whose `last_viewed_at` is older than `max(minSpacingMs * 2, 24h)`.
 *   - Stage 2 (rollover: >=100% elapsed with remaining budget): release stale
 *     reservations older than `max(minSpacingMs, 6h)` AND allow fresh users to
 *     take any remaining unreserved slot (`unreserved > 0`) so campaigns always finish.
 */

export interface FreshCohortCheckInput {
  impressionsTarget: number;
  impressionCount: number;
  effectiveUserCap: number;
  broadeningStage: number;
  reservedSlots: number;
  isPlatformPost?: boolean;
}

export interface FreshCohortCheckResult {
  allowed: boolean;
  remainingBudget: number;
  reservedSlots: number;
  unreservedSlots: number;
  reason?: "OK" | "PLATFORM_OR_SINGLE_VIEW" | "CAMPAIGN_EXHAUSTED" | "TAIL_REMAINDER" | "ROLLOVER_OPEN" | "SLOTS_RESERVED";
}

export const DAY_MS = 86_400_000;
export const SIX_HOURS_MS = 6 * 3_600_000;

/**
 * Returns the stale-reservation cutoff timestamp (ms) for a campaign, or `null`
 * in Stage 0 where all enrolled viewers retain their reservations even during cooldown.
 */
export function getStaleReservationCutoffMs(
  broadeningStage: number,
  minSpacingMs: number,
  nowMs: number = Date.now()
): number | null {
  if (broadeningStage >= 2) {
    return nowMs - Math.max(SIX_HOURS_MS, Math.max(0, Number(minSpacingMs) || 0));
  }
  if (broadeningStage === 1) {
    return nowMs - Math.max(DAY_MS, Math.max(0, Number(minSpacingMs) || 0) * 2);
  }
  return null;
}

/**
 * Computes active reserved slots from raw `ad_impressions` rows for a single campaign.
 */
export function computeReservedSlotsFromRows(
  rows: ReadonlyArray<{ view_count?: number | null; last_viewed_at?: string | null }>,
  effectiveUserCap: number,
  broadeningStage: number,
  minSpacingMs: number,
  nowMs: number = Date.now()
): number {
  const cap = Math.floor(Number(effectiveUserCap) || 1);
  if (cap <= 1 || !Array.isArray(rows) || rows.length === 0) return 0;

  const cutoffMs = getStaleReservationCutoffMs(broadeningStage, minSpacingMs, nowMs);
  let reserved = 0;

  for (const row of rows) {
    const views = Math.max(0, Math.floor(Number(row?.view_count || 0)));
    if (views <= 0 || views >= cap) continue;

    if (cutoffMs !== null && row?.last_viewed_at) {
      const lastMs = new Date(String(row.last_viewed_at)).getTime();
      if (Number.isFinite(lastMs) && lastMs < cutoffMs) {
        continue;
      }
    }

    reserved += cap - views;
  }

  return reserved;
}

/**
 * Evaluates whether a fresh user (`view_count === 0`) is allowed to enroll in
 * a campaign without stealing impressions reserved for enrolled retarget viewers.
 */
export function evaluateFreshCohortEnrollment(
  input: FreshCohortCheckInput
): FreshCohortCheckResult {
  const target = Math.max(0, Math.floor(Number(input.impressionsTarget) || 0));
  const delivered = Math.max(0, Math.floor(Number(input.impressionCount) || 0));
  const cap = Math.max(1, Math.floor(Number(input.effectiveUserCap) || 1));
  const stage = Math.max(0, Math.floor(Number(input.broadeningStage) || 0));
  const reserved = Math.max(0, Math.floor(Number(input.reservedSlots) || 0));

  if (input.isPlatformPost || target <= 0 || cap <= 1) {
    const remainingBudget = target > 0 ? Math.max(0, target - delivered) : Number.MAX_SAFE_INTEGER;
    return {
      allowed: input.isPlatformPost || target <= 0 || remainingBudget > 0,
      remainingBudget,
      reservedSlots: 0,
      unreservedSlots: remainingBudget,
      reason: "PLATFORM_OR_SINGLE_VIEW",
    };
  }

  const remainingBudget = Math.max(0, target - delivered);
  const clampedReserved = Math.min(remainingBudget, reserved);
  const unreservedSlots = Math.max(0, remainingBudget - clampedReserved);

  if (remainingBudget <= 0) {
    return {
      allowed: false,
      remainingBudget: 0,
      reservedSlots: clampedReserved,
      unreservedSlots: 0,
      reason: "CAMPAIGN_EXHAUSTED",
    };
  }

  // Enough unreserved budget for a brand new user to complete ALL `cap` views
  if (unreservedSlots >= cap) {
    return {
      allowed: true,
      remainingBudget,
      reservedSlots: clampedReserved,
      unreservedSlots,
      reason: "OK",
    };
  }

  // Rollover (Stage 2): allow fresh users to claim any unreserved remaining slot so campaign finishes
  if (stage >= 2 && unreservedSlots > 0) {
    return {
      allowed: true,
      remainingBudget,
      reservedSlots: clampedReserved,
      unreservedSlots,
      reason: "ROLLOVER_OPEN",
    };
  }

  // Tail remainder (`impressions % cap`) or target smaller than `cap`:
  // When no active enrolled users hold reservations, allow fresh users to finish leftover slots.
  if ((target < cap || clampedReserved === 0) && unreservedSlots > 0) {
    return {
      allowed: true,
      remainingBudget,
      reservedSlots: clampedReserved,
      unreservedSlots,
      reason: "TAIL_REMAINDER",
    };
  }

  return {
    allowed: false,
    remainingBudget,
    reservedSlots: clampedReserved,
    unreservedSlots,
    reason: "SLOTS_RESERVED",
  };
}

/**
 * Batch-loads active `reserved_slots` for candidate campaigns with `effectiveUserCap > 1`.
 * Uses the single indexed SQL RPC `get_ads_reserved_slots` and falls back gracefully to
 * an empty map if the RPC is unavailable in mocks or pre-migration environments.
 */
export async function loadReservedSlotsByAdIds(
  adIds: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any
): Promise<Record<string, number>> {
  const uniqueIds = Array.from(new Set((adIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  if (uniqueIds.length === 0 || !dbClient || typeof dbClient.rpc !== "function") {
    return {};
  }

  try {
    const { data, error } = await dbClient.rpc("get_ads_reserved_slots", {
      p_ad_ids: uniqueIds.slice(0, 400),
    });
    if (error || !Array.isArray(data)) {
      return {};
    }
    const map: Record<string, number> = {};
    for (const row of data) {
      const id = String(row?.ad_id || "").trim();
      const reserved = Math.max(0, Math.floor(Number(row?.reserved_slots || 0)));
      if (id) {
        map[id] = reserved;
      }
    }
    return map;
  } catch {
    return {};
  }
}
