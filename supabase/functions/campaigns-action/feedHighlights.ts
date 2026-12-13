import { getVerifiedUserEmail } from "../_shared/auth.ts";
import { jsonResponse } from "../_shared/cors.ts";
import { normalizeStringList } from "../_shared/targeting.ts";
import { hydrateEdgePublisherProfiles, sanitizeEdgePublicFeedItems } from "./feedProfiles.ts";

function normalizeGeoPart(raw: unknown): string {
  return String(raw || "")
    .toLowerCase()
    .replace(/\b(state|province|region|county|district|lga)\b/g, "")
    .trim();
}

function isHighlightLive(hl: Record<string, unknown>, nowMs: number): boolean {
  if (hl.is_paused) return false;
  const adminStmt = String(hl.admin_statement || "").toUpperCase();
  if (adminStmt.startsWith("REJECTED:") || adminStmt.startsWith("BLOCKED:")) return false;

  if (hl.scheduled_start_at) {
    const startMs = new Date(String(hl.scheduled_start_at)).getTime();
    if (!Number.isNaN(startMs) && startMs > nowMs) return false;
  }

  const explicitEnd = hl.expires_at || hl.scheduled_end_at;
  if (explicitEnd) {
    const endMs = new Date(String(explicitEnd)).getTime();
    if (!Number.isNaN(endMs)) return endMs > nowMs;
  }

  const baseStart = hl.scheduled_start_at || hl.created_at;
  const days = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
  if (baseStart) {
    const startMs = new Date(String(baseStart)).getTime();
    if (!Number.isNaN(startMs)) {
      return startMs + days * 86400 * 1000 > nowMs;
    }
  }
  return true;
}

export async function handleGetHighlights(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const verifiedEmail = await getVerifiedUserEmail(req);
  // Zero-Trust: NEVER trust client-supplied body.email or x-user-email unless authenticated as service_role
  const viewerEmail =
    verifiedEmail && verifiedEmail !== "service_role"
      ? verifiedEmail
      : verifiedEmail === "service_role"
        ? String(req.headers.get("x-user-email") || body?.email || "")
            .toLowerCase()
            .trim()
        : "";

  const [hlRes, blockedAdvRes, viewerRes] = await Promise.all([
    supabase
      .from("newsactive")
      .select("*")
      .or("is_paused.is.null,is_paused.eq.false")
      .order("bid_price", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(100),
    viewerEmail
      ? supabase.from("blocked_advertisers").select("advertiser_email").eq("reporter_email", viewerEmail).limit(500)
      : Promise.resolve({ data: [] }),
    viewerEmail
      ? supabase
          .from("users")
          .select("interest, country, state, location")
          .eq("email", viewerEmail)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  const rawHighlights = hlRes.data || [];
  const viewerProfile = viewerRes?.data || null;
  const viewerInterests = new Set<string>(normalizeStringList(viewerProfile?.interest));
  const rawViewerCountry = String(viewerProfile?.country || "").trim();
  const normViewerCountry =
    rawViewerCountry && rawViewerCountry.toLowerCase() !== "placeholder"
      ? rawViewerCountry.toLowerCase()
      : "";
  const normViewerState = normalizeGeoPart(viewerProfile?.state);
  const normViewerCity = normalizeGeoPart(viewerProfile?.location);

  const ownerEmails = Array.from(
    new Set(
      rawHighlights
        .map((h: Record<string, unknown>) => String(h.user_email || "").toLowerCase().trim())
        .filter(Boolean),
    ),
  );
  const deactOwnersRes =
    ownerEmails.length > 0
      ? await supabase
          .from("deactivated_users")
          .select("email")
          .in("email", ownerEmails.slice(0, 100))
          .limit(100)
      : { data: [] };

  const deactivatedSet = new Set<string>(
    (deactOwnersRes.data || []).map((r: { email: string }) => String(r.email || "").toLowerCase().trim()),
  );
  const blockedAdvertisers = new Set<string>(
    (blockedAdvRes.data || []).map((r: { advertiser_email: string }) => String(r.advertiser_email || "").toLowerCase().trim()),
  );

  const sortByBidAndRecency = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const aBid = Number(a.bid_price || 0);
    const bBid = Number(b.bid_price || 0);
    const aIsBidded = Boolean(a.is_bidded || aBid > 0);
    const bIsBidded = Boolean(b.is_bidded || bBid > 0);
    if (aIsBidded && !bIsBidded) return -1;
    if (!aIsBidded && bIsBidded) return 1;
    if (aIsBidded && bIsBidded && bBid !== aBid) return bBid - aBid;
    return (
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime()
    );
  };

  const nowMs = Date.now();
  const strictHighlights: Array<Record<string, unknown>> = [];
  const fallbackHighlights: Array<{ hl: Record<string, unknown>; affinityScore: number }> = [];

  for (const hl of rawHighlights as Array<Record<string, unknown>>) {
    const owner = String(hl.user_email || "").toLowerCase().trim();
    if (owner && (deactivatedSet.has(owner) || blockedAdvertisers.has(owner))) {
      continue;
    }
    if (!isHighlightLive(hl, nowMs)) continue;

    const createdAtMs = hl.created_at ? new Date(String(hl.created_at)).getTime() : nowMs;
    const schedStartMs = hl.scheduled_start_at ? new Date(String(hl.scheduled_start_at)).getTime() : NaN;
    const startMs = !Number.isNaN(schedStartMs) && schedStartMs > 0 ? Math.max(createdAtMs, schedStartMs) : createdAtMs;
    const explicitEndRaw = hl.expires_at || hl.scheduled_end_at;
    const explicitEndMs = explicitEndRaw ? new Date(String(explicitEndRaw)).getTime() : NaN;
    const fallbackDurationMs = Math.max(1, Math.min(90, Number(hl.campaign_days || 1))) * 86_400_000;
    const endMs = !Number.isNaN(explicitEndMs) && explicitEndMs > startMs ? explicitEndMs : startMs + fallbackDurationMs;
    const totalMs = Math.max(3_600_000, endMs - startMs);
    const elapsedRatio = Math.max(0, nowMs - startMs) / totalMs;
    const stage = Math.max(
      Number(hl.broadening_stage || 0),
      elapsedRatio >= 0.8 ? 2 : elapsedRatio >= 0.5 ? 1 : 0,
    );
    const isBroadened50Pct = stage >= 1;
    const isBroadened80Pct = stage >= 2;

    let interestMatched = true;
    if (viewerInterests.size > 0 && hl.interest) {
      const hlInterests = normalizeStringList(hl.interest).filter((tok) => tok !== "general");
      if (hlInterests.length > 0 && !hlInterests.some((tok) => viewerInterests.has(tok))) {
        interestMatched = false;
      }
    }

    let countryMatched = true;
    const hlCountry = String(hl.country || "").trim().toLowerCase();
    if (hlCountry && hlCountry !== "all" && hlCountry !== "global" && normViewerCountry) {
      if (hlCountry !== normViewerCountry) countryMatched = false;
    }

    let stateMatched = true;
    const hlState = normalizeGeoPart(hl.state);
    const hlProvince = normalizeGeoPart(hl.province);
    if (hlState && hlState !== "all" && (normViewerState || normViewerCity)) {
      const stHit =
        (normViewerState && (normViewerState.includes(hlState) || hlState.includes(normViewerState))) ||
        (normViewerCity && (normViewerCity.includes(hlState) || hlState.includes(normViewerCity)));
      if (!stHit) stateMatched = false;
    }
    if (stateMatched && hlProvince && hlProvince !== "all" && (normViewerState || normViewerCity)) {
      const provTokens = hlProvince.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
      const provHit = provTokens.some(
        (tok) =>
          (normViewerCity && (normViewerCity.includes(tok) || tok.includes(normViewerCity))) ||
          (normViewerState && (normViewerState.includes(tok) || tok.includes(normViewerState))),
      );
      if (!provHit) stateMatched = false;
    }

    if (
      Boolean(hl.is_admin_post) ||
      (interestMatched && countryMatched && stateMatched) ||
      (isBroadened50Pct && countryMatched) ||
      isBroadened80Pct
    ) {
      strictHighlights.push({ ...hl, broadening_stage: stage });
    } else {
      let affinityScore = 0;
      if (countryMatched) affinityScore += 40;
      if (stateMatched) affinityScore += 25;
      if (interestMatched) affinityScore += 20;
      if (isBroadened80Pct) affinityScore += 15;
      if (hl.is_bidded) affinityScore += Math.min(50, Number(hl.bid_price || 0) / 100);
      fallbackHighlights.push({ hl: { ...hl, broadening_stage: stage }, affinityScore });
    }
  }

  const liveHighlights = [...strictHighlights.sort(sortByBidAndRecency)];
  const minPool = Math.max(15, Number(body?.limit || 15));
  if (liveHighlights.length < minPool && fallbackHighlights.length > 0) {
    fallbackHighlights.sort(
      (a, b) => b.affinityScore - a.affinityScore || sortByBidAndRecency(a.hl, b.hl),
    );
    liveHighlights.push(
      ...fallbackHighlights.slice(0, minPool - liveHighlights.length).map((f) => f.hl),
    );
  }

  const hlPublisherEmails = liveHighlights
    .map((hl: Record<string, unknown>) => String(hl.user_email || "").trim())
    .filter(Boolean);
  const profiles = await hydrateEdgePublisherProfiles(supabase, hlPublisherEmails);
  const sanitizedHighlights = (
    await sanitizeEdgePublicFeedItems(
      liveHighlights as Array<Record<string, unknown>>,
      viewerEmail,
      null,
      profiles,
    )
  ).map((hl: Record<string, unknown>) => {
    const imps = Math.max(0, Number(hl.impression_count ?? hl.views ?? 0));
    const rawStyle = String(hl.post_style || "").trim().toLowerCase();
    const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
    const customBrandName =
      typeof hl.custom_brand_name === "string" && hl.custom_brand_name.trim()
        ? hl.custom_brand_name.trim()
        : typeof hl.custom_sponsor_name === "string" && hl.custom_sponsor_name.trim()
        ? hl.custom_sponsor_name.trim()
        : null;
    const customLogoUrl =
      typeof hl.custom_logo_url === "string" && hl.custom_logo_url.trim()
        ? hl.custom_logo_url.trim()
        : typeof hl.custom_sponsor_logo === "string" && hl.custom_sponsor_logo.trim()
        ? hl.custom_sponsor_logo.trim()
        : null;
    return {
      ...hl,
      highlight_type: String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status",
      daily_retarget_cap: Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1)))),
      broadening_stage: Number(hl.broadening_stage || 0),
      impression_count: imps,
      views: imps,
      post_style: postStyle,
      custom_brand_name: customBrandName,
      custom_logo_url: customLogoUrl,
      is_admin_post: Boolean(hl.is_admin_post),
    };
  });

  return jsonResponse({
    highlights: sanitizedHighlights,
    profiles,
    count: sanitizedHighlights.length,
  });
}
