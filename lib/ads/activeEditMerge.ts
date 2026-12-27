// lib/ads/activeEditMerge.ts
// Shared counter-preserving merge helpers for active ad/highlight edits (`editing_id`)
// and missing-RPC detection for atomic boost RPC fallbacks.

export const ACTIVE_AD_MAX_COUNTER_FIELDS = [
  "impression_count",
  "mutual_impression_count",
  "mutual_adds_count",
  "daily_impression_count",
  "fraud_intercepted_count",
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_share",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
  "bookmark_count",
  "pitch_request_count",
  "pending_pitch_count",
  "inquiry_bought_count",
  "inquiry_talking_count",
  "inquiry_not_yet_count",
] as const;

export const ACTIVE_AD_PRESERVED_SELECT_COLS = [
  "id",
  "user_email",
  "created_at",
  "last_reset_date",
  "is_rollover",
  "broadening_stage",
  "rollover_started_at",
  "rollover_notified_at",
  "rollover_balance",
  "boosted_amount",
  "is_boosted",
  "boosted_at",
  "poll_question",
  "poll_options",
  "poll_vote_counts",
  "poll_total_votes",
  ...ACTIVE_AD_MAX_COUNTER_FIELDS,
].join(", ");

export const ACTIVE_HIGHLIGHT_PRESERVED_SELECT_COLS = [
  "id",
  "user_email",
  "created_at",
  "impression_count",
  "boosted_amount",
  "is_boosted",
  "boosted_at",
].join(", ");

/**
 * Merges live counters, rollover state, `created_at`, boost state, and matching poll votes
 * from an existing `addsactive` row into an approved/edited payload so `editing_id` merges
 * never zero out live metrics or duplicate rows.
 */
export function mergeActiveAdEditCounters(
  incomingAd: Record<string, any>,
  existingActiveAd: Record<string, any>,
  options: { targetId: string; isFreeAdmin?: boolean; ownerUserId?: string | null }
): Record<string, any> {
  const merged: Record<string, any> = {
    ...incomingAd,
    id: options.targetId,
  };

  for (const field of ACTIVE_AD_MAX_COUNTER_FIELDS) {
    const incomingVal = Number(incomingAd[field] || 0);
    const activeVal = Number(existingActiveAd[field] || 0);
    if (
      Object.prototype.hasOwnProperty.call(existingActiveAd, field) ||
      Object.prototype.hasOwnProperty.call(incomingAd, field)
    ) {
      merged[field] = Math.max(
        Number.isFinite(incomingVal) ? incomingVal : 0,
        Number.isFinite(activeVal) ? activeVal : 0
      );
    }
  }

  // `daily_impression_count` must honor the newer `last_reset_date` so midnight resets
  // on the live `addsactive` row are never overwritten by a stale draft's yesterday count.
  const activeResetDate = existingActiveAd.last_reset_date
    ? String(existingActiveAd.last_reset_date).slice(0, 10)
    : "";
  const incomingResetDate = incomingAd.last_reset_date
    ? String(incomingAd.last_reset_date).slice(0, 10)
    : "";
  if (
    Object.prototype.hasOwnProperty.call(existingActiveAd, "daily_impression_count") &&
    activeResetDate &&
    (!incomingResetDate || activeResetDate > incomingResetDate)
  ) {
    const activeDaily = Number(existingActiveAd.daily_impression_count || 0);
    merged.daily_impression_count = Number.isFinite(activeDaily) ? Math.max(0, activeDaily) : 0;
  } else if (
    Object.prototype.hasOwnProperty.call(incomingAd, "daily_impression_count") &&
    incomingResetDate &&
    activeResetDate &&
    incomingResetDate > activeResetDate
  ) {
    const incomingDaily = Number(incomingAd.daily_impression_count || 0);
    merged.daily_impression_count = Number.isFinite(incomingDaily) ? Math.max(0, incomingDaily) : 0;
  }

  // `pending_pitch_count` is a live gauge that decrements when pitches are resolved;
  // trust `existingActiveAd` instead of Math.max so resolved pitches are not resurrected.
  if (
    Object.prototype.hasOwnProperty.call(existingActiveAd, "pending_pitch_count") &&
    existingActiveAd.pending_pitch_count !== undefined &&
    existingActiveAd.pending_pitch_count !== null
  ) {
    const livePending = Number(existingActiveAd.pending_pitch_count || 0);
    merged.pending_pitch_count = Number.isFinite(livePending) ? Math.max(0, livePending) : 0;
  }

  // Preserve original live creation timestamp and daily reset tracking
  if (existingActiveAd.created_at) {
    merged.created_at = existingActiveAd.created_at;
  }
  if (existingActiveAd.last_reset_date !== undefined && existingActiveAd.last_reset_date !== null) {
    merged.last_reset_date = existingActiveAd.last_reset_date;
  }

  // Preserve live rollover state
  if (existingActiveAd.is_rollover !== undefined) {
    merged.is_rollover = Boolean(existingActiveAd.is_rollover);
  }
  if (existingActiveAd.broadening_stage !== undefined && existingActiveAd.broadening_stage !== null) {
    merged.broadening_stage = Math.max(
      Number(incomingAd.broadening_stage || 0),
      Number(existingActiveAd.broadening_stage || 0)
    );
  }
  if (existingActiveAd.rollover_started_at !== undefined && existingActiveAd.rollover_started_at !== null) {
    merged.rollover_started_at = existingActiveAd.rollover_started_at;
  }
  if (existingActiveAd.rollover_notified_at !== undefined && existingActiveAd.rollover_notified_at !== null) {
    merged.rollover_notified_at = existingActiveAd.rollover_notified_at;
  }
  if (existingActiveAd.rollover_balance !== undefined && existingActiveAd.rollover_balance !== null) {
    merged.rollover_balance = Math.max(
      Number(incomingAd.rollover_balance || 0),
      Number(existingActiveAd.rollover_balance || 0)
    );
  }

  // Preserve poll votes when poll question and options match the live row
  const samePollAsActive =
    String(existingActiveAd.poll_question || "").trim() ===
      String(incomingAd.poll_question || "").trim() &&
    JSON.stringify(Array.isArray(existingActiveAd.poll_options) ? existingActiveAd.poll_options : []) ===
      JSON.stringify(Array.isArray(incomingAd.poll_options) ? incomingAd.poll_options : []);
  if (
    samePollAsActive &&
    Number(existingActiveAd.poll_total_votes || 0) >= Number(incomingAd.poll_total_votes || 0)
  ) {
    merged.poll_vote_counts = existingActiveAd.poll_vote_counts ?? incomingAd.poll_vote_counts;
    merged.poll_total_votes = Math.max(
      Number(incomingAd.poll_total_votes || 0),
      Number(existingActiveAd.poll_total_votes || 0)
    );
  }

  // Preserve boost state unless free admin post explicitly zeroes spend
  if (options.isFreeAdmin) {
    merged.boosted_amount = 0;
    merged.total_cost = 0;
  } else {
    merged.boosted_amount = Math.max(
      Number(incomingAd.boosted_amount || 0),
      Number(existingActiveAd.boosted_amount || 0)
    );
    merged.is_boosted = Boolean(
      incomingAd.is_boosted ||
        existingActiveAd.is_boosted ||
        Number(existingActiveAd.boosted_amount || 0) > 0
    );
    if (existingActiveAd.boosted_at && !incomingAd.boosted_at) {
      merged.boosted_at = existingActiveAd.boosted_at;
    }
  }

  if (options.ownerUserId) {
    merged.user_id = options.ownerUserId;
  }

  return merged;
}

/**
 * Merges live counters, `created_at`, and boost state from an existing `newsactive`
 * row into an approved/edited highlight payload.
 */
export function mergeActiveHighlightEditCounters(
  incomingHl: Record<string, any>,
  existingActiveHl: Record<string, any>,
  options: { targetId: string; isFreeAdmin?: boolean }
): Record<string, any> {
  const merged: Record<string, any> = {
    ...incomingHl,
    id: options.targetId,
    impression_count: Math.max(
      Number(incomingHl.impression_count || 0),
      Number(existingActiveHl.impression_count || 0)
    ),
  };

  if (existingActiveHl.created_at) {
    merged.created_at = existingActiveHl.created_at;
  }

  if (options.isFreeAdmin) {
    merged.is_admin_post = true;
    merged.total_cost = 0;
    merged.boosted_amount = 0;
    merged.bid_price = 0;
    merged.is_bidded = false;
  } else {
    merged.boosted_amount = Math.max(
      Number(incomingHl.boosted_amount || 0),
      Number(existingActiveHl.boosted_amount || 0)
    );
    merged.is_boosted = Boolean(
      incomingHl.is_boosted ||
        existingActiveHl.is_boosted ||
        Number(existingActiveHl.boosted_amount || 0) > 0
    );
    if (existingActiveHl.boosted_at && !incomingHl.boosted_at) {
      merged.boosted_at = existingActiveHl.boosted_at;
    }
  }

  return merged;
}

export function isMissingColumnSelectError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "").trim().toUpperCase();
  if (code === "42703" || code === "PGRST204") return true;
  if (code) return false;
  const msg = String(anyErr.message || "").toLowerCase();
  return msg.includes("does not exist") || msg.includes("could not find the");
}

/**
 * Strict missing-RPC check matching `payoutSettlementService.ts`.
 * Returns true ONLY for PostgreSQL `42883` / PostgREST `PGRST202` (or codeless
 * "could not find the function" / "<rpcName> does not exist"), never swallowing
 * timeouts, lock conflicts, constraint errors, or auth failures.
 */
export function isMissingRpcFunctionError(err: unknown, rpcName: string): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "").trim();
  if (code === "42883" || code === "PGRST202") return true;
  if (code) return false;
  const msg = String(anyErr.message || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    (msg.includes(rpcName.toLowerCase()) && msg.includes("does not exist"))
  );
}
