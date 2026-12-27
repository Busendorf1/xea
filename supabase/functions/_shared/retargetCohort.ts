/**
 * Deno/Edge mirror of `lib/ads/retargetCohort.ts`.
 * Enforces Retarget Cohort Lock-In (slot reservation) so enrolled users
 * (`0 < view_count < effectiveUserCap`) complete all `K` impressions before
 * fresh users can consume remaining budget.
 */

export interface FreshCohortCheckInputEdge {
  impressionsTarget: number;
  impressionCount: number;
  effectiveUserCap: number;
  broadeningStage: number;
  reservedSlots: number;
  isPlatformPost?: boolean;
}

export interface FreshCohortCheckResultEdge {
  allowed: boolean;
  remainingBudget: number;
  reservedSlots: number;
  unreservedSlots: number;
  reason: string;
}

const DAY_MS = 86_400_000;
const SIX_HOURS_MS = 6 * 3_600_000;

export function getStaleReservationCutoffMsEdge(
  broadeningStage: number,
  minSpacingMs: number,
  nowMs = Date.now(),
): number | null {
  if (broadeningStage >= 2) {
    return nowMs - Math.max(SIX_HOURS_MS, Math.max(0, Number(minSpacingMs) || 0));
  }
  if (broadeningStage === 1) {
    return nowMs - Math.max(DAY_MS, Math.max(0, Number(minSpacingMs) || 0) * 2);
  }
  return null;
}

export function computeReservedSlotsFromRowsEdge(
  rows: ReadonlyArray<{ view_count?: number | null; last_viewed_at?: string | null }>,
  effectiveUserCap: number,
  broadeningStage: number,
  minSpacingMs: number,
  nowMs = Date.now(),
): number {
  const cap = Math.floor(Number(effectiveUserCap) || 1);
  if (cap <= 1 || !Array.isArray(rows) || rows.length === 0) return 0;

  const cutoffMs = getStaleReservationCutoffMsEdge(broadeningStage, minSpacingMs, nowMs);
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

export function evaluateFreshCohortEnrollmentEdge(
  input: FreshCohortCheckInputEdge,
): FreshCohortCheckResultEdge {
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

  if (unreservedSlots >= cap) {
    return {
      allowed: true,
      remainingBudget,
      reservedSlots: clampedReserved,
      unreservedSlots,
      reason: "OK",
    };
  }

  if (stage >= 2 && unreservedSlots > 0) {
    return {
      allowed: true,
      remainingBudget,
      reservedSlots: clampedReserved,
      unreservedSlots,
      reason: "ROLLOVER_OPEN",
    };
  }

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

function buildFailClosedReservedMap(adIds: string[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (const id of adIds) {
    map[id] = Number.MAX_SAFE_INTEGER;
  }
  return map;
}

export async function loadReservedSlotsByAdIdsEdge(
  adIds: string[],
  // deno-lint-ignore no-explicit-any
  supabase: any,
): Promise<Record<string, number>> {
  const uniqueIds = Array.from(new Set((adIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return {};
  }
  if (!supabase || typeof supabase.rpc !== "function") {
    return buildFailClosedReservedMap(uniqueIds);
  }

  try {
    const map: Record<string, number> = {};
    const CHUNK_SIZE = 400;
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      const { data, error } = await supabase.rpc("get_ads_reserved_slots", {
        p_ad_ids: chunk,
      });
      if (error || !Array.isArray(data)) {
        return buildFailClosedReservedMap(uniqueIds);
      }
      for (const row of data) {
        const id = String(row?.ad_id || "").trim();
        const reserved = Math.max(0, Math.floor(Number(row?.reserved_slots || 0)));
        if (id) map[id] = reserved;
      }
    }
    return map;
  } catch {
    return buildFailClosedReservedMap(uniqueIds);
  }
}
