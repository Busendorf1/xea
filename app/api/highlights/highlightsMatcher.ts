import { safeParseArray } from "@/lib/utils/parsers";
import { sortHighlightsByBidAndRecency } from "@/lib/highlights/highlightLifecycle";

export interface MatchHighlightsParams {
  rawHighlights: any[];
  interests: string[];
  resolvedCountry: string;
  resolvedState: string;
  resolvedCity: string;
  limit: number | null;
}

const HIGHLIGHT_COUNTRY_ALIAS_MAP = new Map<string, string>([
  ["united states", "us"],
  ["us", "us"],
  ["usa", "us"],
  ["united states of america", "us"],
  ["nigeria", "ng"],
  ["ng", "ng"],
  ["nga", "ng"],
  ["united kingdom", "uk"],
  ["uk", "uk"],
  ["gb", "uk"],
  ["great britain", "uk"],
  ["england", "uk"],
  ["united arab emirates", "uae"],
  ["uae", "uae"],
  ["ae", "uae"],
  ["south africa", "za"],
  ["za", "za"],
  ["canada", "ca"],
  ["ca", "ca"],
  ["ghana", "gh"],
  ["gh", "gh"],
  ["kenya", "ke"],
  ["ke", "ke"],
]);

function normalizeHighlightCountryAlias(raw: string): string {
  const lower = raw.toLowerCase().trim();
  return HIGHLIGHT_COUNTRY_ALIAS_MAP.get(lower) || lower;
}

/**
 * Matches active highlights against viewer targeting (with progressive nearest-match fallback),
 * ranks bidded highlights first, and formats the shared cacheable highlight payload.
 */
export function matchAndFormatSharedHighlights(params: MatchHighlightsParams): any[] {
  const { rawHighlights, interests, resolvedCountry, resolvedState, resolvedCity, limit } = params;

  // Normalize viewer targeting tokens for accurate case-insensitive interest + LocationSelector matching
  const normalizedViewerInterests = new Set(interests.map((i) => i.toLowerCase().trim()).filter(Boolean));
  const normCountry = resolvedCountry.toLowerCase().trim();
  const normState = resolvedState.toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim();
  const normCity = resolvedCity.toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim();

  // Find max bid_price for each interest group to identify highest bidders
  const maxBidsByInterest: Record<string, number> = {};
  (rawHighlights || []).forEach((h: any) => {
    const bid = parseFloat(h.bid_price || 0);
    if ((h.is_bidded || bid > 0) && h.interest) {
      const categories = safeParseArray(h.interest);
      for (const rawCat of categories) {
        const cat = String(rawCat).toLowerCase().trim();
        if (cat && (!maxBidsByInterest[cat] || bid > maxBidsByInterest[cat])) {
          maxBidsByInterest[cat] = bid;
        }
      }
    }
  });

  // Filter highlights strictly based on expiration rules, with Progressive Nearest-Match fallback so 0% of active highlights are stranded
  const nowMs = Date.now();
  const strictHighlights: any[] = [];
  const fallbackHighlights: Array<{ hl: any; affinityScore: number }> = [];

  for (const h of rawHighlights || []) {
    if (h.is_paused) continue;
    const createdAtMs = new Date(h.created_at).getTime();
    const scheduledMs = h.scheduled_start_at ? new Date(h.scheduled_start_at).getTime() : NaN;
    if (!isNaN(scheduledMs) && scheduledMs > nowMs) {
      // Highlight is scheduled for a future start time; do not serve yet
      continue;
    }

    const startMs = !isNaN(scheduledMs) && scheduledMs > 0 ? Math.max(createdAtMs, scheduledMs) : createdAtMs;
    const explicitEndMs = h.expires_at
      ? new Date(h.expires_at).getTime()
      : h.scheduled_end_at
      ? new Date(h.scheduled_end_at).getTime()
      : NaN;
    const fallbackDurationHours = Math.max(1, Math.min(90, Number(h.campaign_days || 1))) * 24;
    const endMs =
      !isNaN(explicitEndMs) && explicitEndMs > startMs
        ? explicitEndMs
        : startMs + fallbackDurationHours * 3600_000;

    const diffHours = Math.max(0, (nowMs - startMs) / (1000 * 60 * 60));
    const totalDurationHours = Math.max(1, (endMs - startMs) / (1000 * 60 * 60));
    const durationRatio = diffHours / totalDurationHours;

    const isNotExpired = nowMs <= endMs;
    if (!isNotExpired) continue;

    const stage = Math.max(
      Number(h.broadening_stage || 0),
      durationRatio >= 0.8 ? 2 : durationRatio >= 0.5 ? 1 : 0
    );
    const isBroadened50Pct = stage >= 1;
    const isBroadened80Pct = stage >= 2;

    let interestMatched = true;
    if (normalizedViewerInterests.size > 0 && h.interest) {
      const hlInterests = safeParseArray(h.interest)
        .map((i) => String(i).toLowerCase().trim())
        .filter((tok) => tok && tok !== "all" && tok !== "general");
      if (hlInterests.length > 0 && !hlInterests.some((tok) => normalizedViewerInterests.has(tok))) {
        interestMatched = false;
      }
    }

    let countryMatched = true;
    const hlCountry = h.country ? String(h.country).toLowerCase().trim() : "";
    if (hlCountry && hlCountry !== "all" && hlCountry !== "global" && normCountry) {
      if (normalizeHighlightCountryAlias(hlCountry) !== normalizeHighlightCountryAlias(normCountry)) {
        countryMatched = false;
      }
    }

    let stateMatched = true;
    const hlState = h.state
      ? String(h.state).toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim()
      : "";
    const hlProvince = h.province
      ? String(h.province).toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim()
      : "";

    if (hlState && hlState !== "all" && (normState || normCity)) {
      const stHit =
        (normState && (normState.includes(hlState) || hlState.includes(normState))) ||
        (normCity && (normCity.includes(hlState) || hlState.includes(normCity)));
      if (!stHit) stateMatched = false;
    }

    if (stateMatched && hlProvince && hlProvince !== "all" && (normState || normCity)) {
      const provTokens = hlProvince.split(/[;,]/).map((s: string) => s.trim()).filter(Boolean);
      const provHit = provTokens.some(
        (tok: string) =>
          (normCity && (normCity.includes(tok) || tok.includes(normCity))) ||
          (normState && (normState.includes(tok) || tok.includes(normState)))
      );
      if (!provHit) stateMatched = false;
    }

    // Gradual target broadening: >=50% duration relaxes state/interest within country;
    // >=80% duration distributes broadly across unsaturated users so feed highlights fulfill their 24h window.
    if (
      Boolean(h.is_admin_post) ||
      (interestMatched && countryMatched && stateMatched) ||
      (isBroadened50Pct && countryMatched) ||
      isBroadened80Pct
    ) {
      strictHighlights.push({ ...h, broadening_stage: stage });
    } else {
      let affinityScore = 0;
      if (countryMatched) affinityScore += 40;
      if (stateMatched) affinityScore += 25;
      if (interestMatched) affinityScore += 20;
      if (isBroadened80Pct) affinityScore += 15;
      if (h.is_bidded) affinityScore += Math.min(50, parseFloat(h.bid_price || 0) / 100);
      fallbackHighlights.push({ hl: { ...h, broadening_stage: stage }, affinityScore });
    }
  }

  // Rank Bidded highlights at the top sorted by bid_price DESC, then standard highlights by created_at DESC
  // Apply `minHighlightPoolSize` independently per surface (`feed` vs `status`) so high-volume
  // `status` highlights never starve `feed` fallback highlights (and vice versa).
  const minHighlightPoolSize = Math.max(20, limit ?? 0);
  const isFeedType = (hl: any) => String(hl?.highlight_type || "").trim().toLowerCase() === "feed";
  const strictFeedCount = strictHighlights.filter(isFeedType).length;
  const strictStatusCount = strictHighlights.length - strictFeedCount;
  const sortedFallbacks = [...fallbackHighlights].sort(
    (a, b) => b.affinityScore - a.affinityScore || sortHighlightsByBidAndRecency(a.hl, b.hl)
  );
  const selectedFallbacks: any[] = [];
  if (strictFeedCount < minHighlightPoolSize) {
    selectedFallbacks.push(
      ...sortedFallbacks.filter((f) => isFeedType(f.hl)).slice(0, minHighlightPoolSize - strictFeedCount).map((f) => f.hl)
    );
  }
  if (strictStatusCount < minHighlightPoolSize) {
    selectedFallbacks.push(
      ...sortedFallbacks.filter((f) => !isFeedType(f.hl)).slice(0, minHighlightPoolSize - strictStatusCount).map((f) => f.hl)
    );
  }
  const sortedHighlights = [...strictHighlights.sort(sortHighlightsByBidAndRecency), ...selectedFallbacks];

  // Build shared cacheable highlights (without user-specific render counts)
  return sortedHighlights.map((h: any) => {
    const cats = safeParseArray(h.interest).map((c: string) => c.toLowerCase().trim());
    const bid = parseFloat(h.bid_price || 0);
    const isBidded = Boolean(h.is_bidded || bid > 0);
    const isHighestBidder =
      isBidded &&
      bid > 0 &&
      cats.some((cat: string) => maxBidsByInterest[cat] !== undefined && bid >= maxBidsByInterest[cat]);

    let holdMins = 10;
    if (isBidded) {
      holdMins = isHighestBidder ? 30 : 25;
    }

    return {
      id: h.id,
      title: h.title,
      content: h.content,
      image_url: h.image_url,
      interest: h.interest,
      user_email: h.user_email,
      created_at: h.created_at,
      expires_at: h.expires_at || null,
      scheduled_start_at: h.scheduled_start_at || null,
      scheduled_end_at: h.scheduled_end_at || null,
      country: h.country || null,
      state: h.state || null,
      province: h.province || null,
      is_bidded: isBidded,
      bid_price: h.bid_price || null,
      highlight_type: String(h.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status",
      daily_retarget_cap: Math.max(1, Math.min(3, Math.floor(Number(h.daily_retarget_cap || 1)))),
      broadening_stage: Number(h.broadening_stage || 0),
      is_boosted: h.is_boosted || false,
      boosted_amount: h.boosted_amount || null,
      boosted_at: h.boosted_at || null,
      campaign_days: h.campaign_days || 1,
      is_paused: h.is_paused || false,
      admin_statement: h.admin_statement || null,
      is_ai_content: !!h.is_ai_content,
      is_admin_post: !!h.is_admin_post,
      post_style: h.post_style || "standard",
      custom_brand_name: h.custom_brand_name || h.custom_sponsor_name || null,
      custom_logo_url: h.custom_logo_url || h.custom_sponsor_logo || null,
      custom_sponsor_name: h.custom_sponsor_name || h.custom_brand_name || null,
      custom_sponsor_handle: h.custom_sponsor_handle || null,
      custom_sponsor_logo: h.custom_sponsor_logo || h.custom_logo_url || null,
      is_highest_bidder: isHighestBidder,
      impression_count: Math.max(0, Number(h.impression_count || 0)),
      views: Math.max(0, Number(h.impression_count || 0)),
      user_render_count: 0,
      guaranteed_hold_mins: holdMins,
      target_behavior_segments: Array.isArray(h.target_behavior_segments)
        ? h.target_behavior_segments
        : null,
      target_user_emails: Array.isArray(h.target_user_emails) ? h.target_user_emails : null,
    };
  });
}
