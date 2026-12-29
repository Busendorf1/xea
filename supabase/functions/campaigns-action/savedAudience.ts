import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import {
  clearSavedAudienceEdge,
  emptySavedAudienceSummaryEdge,
  getSavedAudienceFilteredCountCachedEdge,
  getSavedAudienceSummaryCachedEdge,
} from "../_shared/savedAudience.ts";

/**
 * Mobile Edge handler: O(1) privacy-safe saved-audience summary counts only.
 * Cached in L1 (15s) + Upstash Redis (60s). Zero emails, viewer IDs, names, or handles returned.
 */
export async function handleSavedAudienceSummaryEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const advertiserId = await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
  if (!advertiserId) {
    return jsonResponse({ success: true, available: false, summary: emptySavedAudienceSummaryEdge() });
  }

  const { summary, available } = await getSavedAudienceSummaryCachedEdge(supabase, advertiserId);
  return jsonResponse({
    success: true,
    available,
    summary,
  });
}

/**
 * Mobile Edge handler: privacy-safe matching count for multi-variable saved-audience filters.
 * Uses L1 (15s) + Upstash Redis (60s) + O(1) summary fast-path.
 * Never trusts client-supplied advertiserId (always derived from verified JWT).
 */
export async function handleSavedAudienceCountEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const advertiserId = await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
  if (!advertiserId) {
    return jsonResponse({ success: true, available: false, count: 0, isEstimate: false, capped: false });
  }

  const res = await getSavedAudienceFilteredCountCachedEdge(
    supabase,
    advertiserId,
    body?.filter ?? body,
  );
  if (res.error) {
    return errorResponse("Unable to count saved audience.", 500);
  }
  return jsonResponse({
    success: true,
    available: res.available,
    count: res.count,
    isEstimate: res.isEstimate,
    capped: res.capped,
  });
}

/**
 * Mobile Edge handler: O(1) instant Clear Saved Audience for a fresh start.
 * Strictly derived from verified JWT email (never trusts client-supplied advertiserId).
 */
export async function handleClearSavedAudienceEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const advertiserId = await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
  if (!advertiserId) {
    return errorResponse("Unable to resolve advertiser account.", 404);
  }

  const res = await clearSavedAudienceEdge(supabase, advertiserId);
  if (!res.success) {
    if (res.code === "MIGRATION_PENDING") {
      return errorResponse("Clear audience update has not been applied yet.", 503, {
        code: "MIGRATION_PENDING",
      });
    }
    return errorResponse("Unable to clear saved audience right now. Please try again.", 500);
  }

  return jsonResponse({
    success: true,
    clearedAt: res.clearedAt ?? null,
    audienceVersion: res.audienceVersion ?? 2,
    summary: res.summary ?? emptySavedAudienceSummaryEdge(),
    message: "Saved audience cleared. It will reappear after you complete a new ad.",
  });
}
