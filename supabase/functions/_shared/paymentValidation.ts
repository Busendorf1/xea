import { assessAdDeliveryCapacityEdge, isConcreteTargetingValue } from "./adCapacity.ts";
import { isAdminEmail } from "./cors.ts";
import {
  ACTIVE_MODERATION_REPORT_STATUSES,
  MODERATION_BOOST_FREEZE_THRESHOLD,
  evaluateBoostModerationHoldEdge,
} from "./moderation.ts";
import {
  computeHighlightTierDailyNgnEdge,
  convertUsdToNgnEdge,
  getCanonicalHighlightFloorRateNgnEdge,
  getLocalizedAdFloorRateEdge,
  getUserCurrencyEdge,
  resolveUserPricingCountryEdge,
  validateAndComputeAdPricingEdge,
} from "./adPricing.ts";

const SEVENTY_TWO_HOURS_MS = 72 * 60 * 60 * 1000;

export interface ResourceValidationResult {
  valid: boolean;
  statusCode: number;
  error?: string;
  serverCost: number;
  draftRow?: Record<string, unknown>;
  validatedMeta?: Record<string, unknown>;
  capacityCapped?: boolean;
  maxOrderableImpressions?: number;
}

function isApprovedStatement(stmt: unknown, status: unknown): boolean {
  const s = String(stmt || "").trim();
  const st = String(status || "").toLowerCase().trim();
  return s.startsWith("APPROVED:") || st === "approved_pending_publish";
}

function parseApprovedStatementTimestamp(stmt: unknown): number {
  const s = String(stmt || "").trim();
  if (!s.startsWith("APPROVED:")) return NaN;
  const rawTs = s.slice("APPROVED:".length).trim();
  if (!rawTs) return NaN;
  return new Date(rawTs).getTime();
}

function isDraftExpired(row: Record<string, unknown>): boolean {
  const approvedStmtTs = parseApprovedStatementTimestamp(row.admin_statement);
  if (!Number.isNaN(approvedStmtTs)) {
    return Date.now() - approvedStmtTs > SEVENTY_TWO_HOURS_MS;
  }
  const refDate = row.approved_at || row.created_at;
  if (!refDate) return false;
  const ts = new Date(String(refDate)).getTime();
  return !Number.isNaN(ts) && Date.now() - ts > SEVENTY_TWO_HOURS_MS;
}

function fail(
  statusCode: number,
  error: string,
  extra: Partial<ResourceValidationResult> = {},
): ResourceValidationResult {
  return { valid: false, statusCode, error, serverCost: 0, ...extra };
}

async function verifyApprovedDraftAndEditTarget(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  opts: {
    draftTable: "adds" | "news";
    activeTable: "addsactive" | "newsactive";
    id: string;
    label: string;
    cleanEmail: string;
    meta: Record<string, unknown>;
  },
  // deno-lint-ignore no-explicit-any
): Promise<{ ok: true; draft: Record<string, any> } | { ok: false; res: ResourceValidationResult }> {
  const { data: row, error } = await supabaseAdmin
    .from(opts.draftTable)
    .select("*")
    .eq("id", opts.id)
    .maybeSingle();

  if (error || !row) return { ok: false, res: fail(404, `Approved ${opts.label} draft not found.`) };
  if (String(row.user_email || "").toLowerCase().trim() !== opts.cleanEmail) {
    return { ok: false, res: fail(403, `You do not have permission to publish this ${opts.label}.`) };
  }
  if (!isApprovedStatement(row.admin_statement, row.status)) {
    return { ok: false, res: fail(403, `This ${opts.label} has not been approved by moderation yet.`) };
  }
  if (isDraftExpired(row)) {
    return { ok: false, res: fail(410, `${opts.label} approval expired after 72 hours. Please submit again.`) };
  }

  const editingId = String(row.editing_id || opts.meta.editingId || opts.meta.editing_id || "").trim();
  if (editingId) {
    const { data: activeRow } = await supabaseAdmin
      .from(opts.activeTable)
      .select("id, user_email")
      .eq("id", editingId)
      .maybeSingle();
    if (!activeRow) {
      return { ok: false, res: fail(404, `Referenced active ${opts.label} for edit does not exist.`) };
    }
    if (String(activeRow.user_email || "").toLowerCase().trim() !== opts.cleanEmail) {
      return { ok: false, res: fail(403, `You do not own the active ${opts.label} referenced by editingId.`) };
    }
  }
  return { ok: true, draft: row };
}

async function validatePublishAd(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  isAdmin: boolean,
  meta: Record<string, unknown>,
): Promise<ResourceValidationResult> {
  const adId = String(meta.ad_id || meta.adId || "").trim();
  if (!adId) return fail(400, "Campaign ad_id is required to publish.");

  const check = await verifyApprovedDraftAndEditTarget(supabaseAdmin, {
    draftTable: "adds",
    activeTable: "addsactive",
    id: adId,
    label: "campaign",
    cleanEmail,
    meta,
  });
  if (!check.ok) return check.res;
  const ad = check.draft;
  if (ad.is_ad_credit_campaign === true || ad.unmonetized_only === true) {
    return fail(403, "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.");
  }

  if (!isAdmin && !ad.is_admin_post) {
    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const pricing = await validateAndComputeAdPricingEdge(supabaseAdmin, {
      adType: ad.ad_type,
      impressions: ad.impressions,
      costPerImpression: ad.cost_per_impression,
      isBidded: ad.is_bidded,
      bidPrice: ad.bid_price,
      productCtaLink: ad.product_cta_link,
      userCountry,
      isAdmin: false,
      storedInCanonicalNgn: true,
    });
    if (!pricing.ok) return fail(pricing.status, pricing.error);

    const capacity = await assessAdDeliveryCapacityEdge(supabaseAdmin, {
      requestedImpressions: pricing.impressionsCount,
      userFrequencyCap: ad.user_frequency_cap ?? 1,
      campaignDays: ad.campaign_days ?? 1,
      targetingAll: Boolean(ad.targeting_all),
      country: ad.country ?? null,
      state: ad.state ?? null,
      province: ad.province ?? null,
      gender: ad.gender ?? null,
      ageRange: ad.age_range ?? null,
      employmentStatus: ad.employment_status ?? null,
      industry: ad.industry ?? null,
      interest: ad.interest ?? null,
      lifestyle: ad.lifestyle ?? null,
      behavior: ad.behavior ?? null,
      personality: ad.personality ?? null,
      advertiserEmail: cleanEmail,
    });
    if (capacity.telemetryAvailable && !capacity.allowed) {
      return fail(400, capacity.message, {
        capacityCapped: true,
        maxOrderableImpressions: capacity.maxOrderableImpressions,
      });
    }
    const storedTotal = Number(ad.total_cost || 0);
    if (storedTotal > 0 && Math.abs(storedTotal - pricing.canonicalTotalCostNgn) > 1) {
      return fail(400, "Stored campaign cost does not match current category floor pricing.");
    }
    return { valid: true, statusCode: 200, serverCost: pricing.canonicalTotalCostNgn, draftRow: ad };
  }

  const impCount = Math.max(0, Number(ad.impressions || 0));
  const cpi = Number(ad.bid_price || ad.cost_per_impression || 0);
  const storedTotal = Math.round(Number(ad.total_cost || 0) * 100) / 100;
  const serverCost = isAdmin ? 0 : (storedTotal > 0 ? storedTotal : Math.round(impCount * cpi * 100) / 100);
  if (!isAdmin && (!Number.isFinite(serverCost) || serverCost <= 0)) {
    return fail(400, "Campaign has invalid or zero server-computed cost and cannot be published free.");
  }
  return { valid: true, statusCode: 200, serverCost, draftRow: ad };
}

async function validateBoostCampaign(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  isAdmin: boolean,
  meta: Record<string, unknown>,
): Promise<ResourceValidationResult> {
  const adId = String(meta.ad_id || meta.adId || "").trim();
  if (!adId) return fail(400, "ad_id is required.");

  const { data: activeAd } = await supabaseAdmin
    .from("addsactive")
    .select("*")
    .eq("id", adId)
    .maybeSingle();
  if (!activeAd) return fail(404, "Active campaign not found.");
  if (String(activeAd.user_email || "").toLowerCase().trim() !== cleanEmail) {
    return fail(403, "Unauthorized campaign boost.");
  }
  if (activeAd.is_ad_credit_campaign === true || activeAd.unmonetized_only === true) {
    return fail(403, "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.");
  }

  // Moderation & admin-pause guards (parity with web /api/campaigns/boost)
  const activeStmt = String(activeAd.admin_statement || "").trim();
  const activeStmtUpper = activeStmt.toUpperCase();
  const isPausedByAdmin = Boolean(
    activeStmt &&
      !activeStmt.startsWith("APPROVED:") &&
      !activeStmt.toLowerCase().startsWith("status:") &&
      !activeStmt.startsWith("REJECTED:")
  );
  if (
    !isAdmin &&
    (activeAd.is_paused === true ||
      activeStmtUpper.startsWith("REJECTED:") ||
      activeStmtUpper.startsWith("BLOCKED:") ||
      isPausedByAdmin)
  ) {
    return fail(400, "Boosting Unavailable: This campaign is paused, blocked, or under moderation review.");
  }

  if (!isAdmin) {
    try {
      const modQuery = supabaseAdmin
        .from("ad_reports")
        .select("id, status, reporter_email")
        .eq("ad_id", adId)
        .in("status", [...ACTIVE_MODERATION_REPORT_STATUSES]);
      const { data: activeReports } =
        typeof modQuery?.limit === "function" ? await modQuery.limit(500) : await modQuery;
      const reportRows = Array.isArray(activeReports) ? activeReports : [];
      const moderationHold = evaluateBoostModerationHoldEdge(reportRows);
      if (moderationHold.hasActiveReports) {
        return fail(
          400,
          moderationHold.hasEscalatedReport
            ? "Boosting Unavailable: This campaign has an escalated moderation hold and cannot be boosted until resolved."
            : `Boosting Unavailable: This campaign has reached ${moderationHold.distinctPendingReporters} distinct viewer reports (freeze threshold: ${MODERATION_BOOST_FREEZE_THRESHOLD}) and is currently under content safety review.`,
        );
      }
    } catch {
      // Optional table in test environments
    }
  }

  const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
  const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
  const adCategory = String(activeAd.ad_type || "individual").trim().toLowerCase();
  const floorLocal = getLocalizedAdFloorRateEdge(adCategory, userCountry);
  const adFloorRate = isUsdUser ? convertUsdToNgnEdge(floorLocal) : floorLocal;

  const addImp = Math.max(0, Math.floor(Number(
    meta.additional_impressions ?? meta.additionalImpressions ?? meta.addImpressions ?? meta.add_impressions ?? 0,
  )));
  const remaining = Math.max(0, Math.max(0, Number(activeAd.impressions || 0)) - Math.max(0, Number(activeAd.impression_count || 0)));
  const addDays = Math.max(0, Math.floor(Number(meta.additional_days ?? meta.addDays ?? meta.additionalDays ?? 0)));
  const currentDays = Math.max(1, Math.min(365, Math.floor(Number(activeAd.campaign_days || 1))));
  const extensionDaysUsed = Math.max(0, Math.min(30, Math.floor(Number(activeAd.extension_days_used || 0))));
  const maxTotalCampaignDays = 90 + extensionDaysUsed;
  if (!isAdmin && addDays > 0 && currentDays + addDays > maxTotalCampaignDays) {
    return fail(
      400,
      extensionDaysUsed > 0
        ? `Maximum paid campaign duration is 90 days (+${extensionDaysUsed} extended days = ${maxTotalCampaignDays} max).`
        : "Maximum campaign duration is 90 days.",
    );
  }

  const currentCpi = Math.max(adFloorRate, Number(activeAd.bid_price || activeAd.cost_per_impression || adFloorRate));
  const rawCpiInput =
    meta.newCostPerImpression !== undefined && meta.newCostPerImpression !== null && meta.newCostPerImpression !== ""
      ? meta.newCostPerImpression
      : meta.new_cpi !== undefined && meta.new_cpi !== null && meta.new_cpi !== ""
        ? meta.new_cpi
        : meta.cost_per_impression !== undefined && meta.cost_per_impression !== null && meta.cost_per_impression !== ""
          ? meta.cost_per_impression
          : currentCpi;
  const explicitAdCurrency = String(meta.currency ?? "").trim().toUpperCase();
  const isExplicitUsdAdInput = explicitAdCurrency === "USD";
  const parsedRawCpi = Number(rawCpiInput);
  const newCpi = isExplicitUsdAdInput && Number.isFinite(parsedRawCpi) && parsedRawCpi > 0
    ? convertUsdToNgnEdge(parsedRawCpi)
    : parsedRawCpi;
  const eps = isUsdUser ? 0.0005 : 0.001;
  if (!isAdmin && (!Number.isFinite(newCpi) || newCpi < currentCpi - eps || newCpi < adFloorRate - eps || newCpi > 1_000_000)) {
    return fail(400, `Boost CPI cannot be lowered below category floor (${adFloorRate}) or current CPI (${currentCpi}).`);
  }

  const rawFreqCap = meta.user_frequency_cap ?? meta.userFrequencyCap;
  const existingFreqCap = Math.max(1, Math.min(5_000_000, Math.floor(Number(activeAd.user_frequency_cap ?? 1))));
  const hasFreq = rawFreqCap !== undefined && rawFreqCap !== null && rawFreqCap !== "" &&
    Number.isFinite(Number(rawFreqCap)) && Number(rawFreqCap) > 0;
  const normalizedFreqCap = hasFreq ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rawFreqCap)))) : existingFreqCap;
  const freqCapLowered = hasFreq && normalizedFreqCap < existingFreqCap;
  const hasTargetingSupplied = ["country", "state", "province", "gender", "industry", "interest"].some(
    (k) => meta[k] !== undefined,
  );
  const nextRemainingTarget = remaining + addImp;

  if (!isAdmin && nextRemainingTarget > 0 && (addImp > 0 || freqCapLowered || hasTargetingSupplied)) {
    const capacity = await assessAdDeliveryCapacityEdge(supabaseAdmin, {
      requestedImpressions: nextRemainingTarget,
      userFrequencyCap: normalizedFreqCap,
      campaignDays: Math.min(365, currentDays + addDays),
      targetingAll: Boolean(activeAd.targeting_all) && !(
        isConcreteTargetingValue(meta.country) ||
        isConcreteTargetingValue(meta.state) ||
        isConcreteTargetingValue(meta.province) ||
        isConcreteTargetingValue(meta.gender)
      ),
      country: meta.country !== undefined ? meta.country : activeAd.country ?? null,
      state: meta.state !== undefined ? meta.state : activeAd.state ?? null,
      province: meta.province !== undefined ? meta.province : activeAd.province ?? null,
      gender: meta.gender !== undefined ? meta.gender : activeAd.gender ?? null,
      ageRange: activeAd.age_range ?? null,
      employmentStatus: activeAd.employment_status ?? null,
      industry: meta.industry !== undefined ? meta.industry : activeAd.industry ?? null,
      interest: meta.interest !== undefined ? meta.interest : activeAd.interest ?? null,
      lifestyle: activeAd.lifestyle ?? null,
      behavior: activeAd.behavior ?? null,
      personality: activeAd.personality ?? null,
      advertiserEmail: cleanEmail,
    });
    if (capacity.telemetryAvailable && !capacity.allowed) {
      return fail(400, capacity.message, {
        capacityCapped: true,
        maxOrderableImpressions: capacity.maxOrderableImpressions,
      });
    }
  }

  const upgradeCost = newCpi > currentCpi ? (newCpi - currentCpi) * remaining : 0;
  const serverCost = isAdmin ? 0 : Math.round((addImp * newCpi + upgradeCost) * 100) / 100;
  if (!isAdmin && (!Number.isFinite(serverCost) || serverCost <= 0)) {
    return fail(400, "Computed boost cost must be greater than zero.");
  }
  const canonicalCpi = isAdmin ? 0 : Math.round(newCpi * 10000) / 10000;
  const validatedMeta: Record<string, unknown> = {
    type: "boost_campaign",
    ad_id: adId,
    additional_impressions: addImp,
    additional_days: addDays,
    newCostPerImpression: canonicalCpi,
    validated_server_cost: serverCost,
    ...(hasFreq ? { user_frequency_cap: normalizedFreqCap } : {}),
    ...(meta.gender !== undefined ? { gender: meta.gender } : {}),
    ...(meta.country !== undefined ? { country: meta.country } : {}),
    ...(meta.state !== undefined ? { state: meta.state } : {}),
    ...(meta.province !== undefined ? { province: meta.province } : {}),
    ...(meta.industry !== undefined ? { industry: meta.industry } : {}),
    ...(meta.interest !== undefined ? { interest: meta.interest } : {}),
  };
  return { valid: true, statusCode: 200, serverCost, draftRow: activeAd, validatedMeta };
}

export async function validatePayableResource(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  params: { payType: string; userEmail: string; metadata?: Record<string, unknown>; requestedAmount?: number },
): Promise<ResourceValidationResult> {
  const cleanEmail = params.userEmail.toLowerCase().trim();
  const isAdmin = isAdminEmail(cleanEmail);
  const payType = params.payType.toLowerCase().trim();
  const meta = params.metadata || {};

  if (!payType || payType === "wallet_fund") {
    return fail(400, "Direct wallet funding is disabled. Please pay directly for a campaign.");
  }
  if (payType === "publish_ad") return await validatePublishAd(supabaseAdmin, cleanEmail, isAdmin, meta);
  if (payType === "continue_campaign") {
    const adId = String(meta.ad_id || meta.adId || "").trim();
    if (!adId) return fail(400, "ad_id is required to continue campaign.");
    const { data: compAd } = await supabaseAdmin
      .from("completed_ads")
      .select("*")
      .eq("id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle();
    if (!compAd) return fail(404, "Completed campaign not found.");
    if (compAd.is_ad_credit_campaign === true || compAd.unmonetized_only === true) {
      return fail(403, "Ad-credit campaigns cannot be continued with ad funds, boosted, or bid on.");
    }
    const stmt = String(compAd.admin_statement || "").toUpperCase();
    if (stmt.startsWith("REJECTED:") || stmt.startsWith("BLOCKED:")) {
      return fail(403, "This campaign cannot be continued without moderation review.");
    }
    if (!isAdmin && !compAd.is_admin_post) {
      const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
      const pricing = await validateAndComputeAdPricingEdge(supabaseAdmin, {
        adType: compAd.ad_type,
        impressions: compAd.impressions,
        costPerImpression: compAd.cost_per_impression,
        isBidded: compAd.is_bidded,
        bidPrice: compAd.bid_price,
        productCtaLink: compAd.product_cta_link,
        userCountry,
        isAdmin: false,
        storedInCanonicalNgn: true,
      });
      if (!pricing.ok) return fail(pricing.status, pricing.error);
      const capacity = await assessAdDeliveryCapacityEdge(supabaseAdmin, {
        requestedImpressions: pricing.impressionsCount,
        userFrequencyCap: compAd.user_frequency_cap ?? 1,
        campaignDays: compAd.campaign_days ?? 1,
        targetingAll: Boolean(compAd.targeting_all),
        country: compAd.country ?? null,
        state: compAd.state ?? null,
        province: compAd.province ?? null,
        gender: compAd.gender ?? null,
        ageRange: compAd.age_range ?? null,
        employmentStatus: compAd.employment_status ?? null,
        industry: compAd.industry ?? null,
        interest: compAd.interest ?? null,
        lifestyle: compAd.lifestyle ?? null,
        behavior: compAd.behavior ?? null,
        personality: compAd.personality ?? null,
        advertiserEmail: cleanEmail,
      });
      if (capacity.telemetryAvailable && !capacity.allowed) {
        return fail(400, capacity.message, {
          capacityCapped: true,
          maxOrderableImpressions: capacity.maxOrderableImpressions,
        });
      }
      return { valid: true, statusCode: 200, serverCost: pricing.canonicalTotalCostNgn, draftRow: compAd };
    }
    return { valid: true, statusCode: 200, serverCost: isAdmin ? 0 : Number(compAd.total_cost || 0), draftRow: compAd };
  }
  if (payType === "boost_campaign") return await validateBoostCampaign(supabaseAdmin, cleanEmail, isAdmin, meta);

  if (payType === "publish_highlight") {
    const highlightId = String(meta.highlight_id || meta.highlightId || "").trim();
    if (!highlightId) return fail(400, "highlight_id is required to publish.");
    const check = await verifyApprovedDraftAndEditTarget(supabaseAdmin, {
      draftTable: "news",
      activeTable: "newsactive",
      id: highlightId,
      label: "highlight",
      cleanEmail,
      meta,
    });
    if (!check.ok) return check.res;
    const news = check.draft;

    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const hlType = String(news.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
    const hlFloorNgn = computeHighlightTierDailyNgnEdge(userCountry, hlType, Number(news.daily_retarget_cap || 1));
    const hlDays = Math.max(1, Math.min(90, Math.floor(Number(news.campaign_days || 1))));
    const storedDaily = news.is_bidded && Number(news.bid_price || 0) > 0
      ? Math.max(hlFloorNgn, Number(news.bid_price))
      : hlFloorNgn;
    const minExpectedCost = Math.round(hlDays * storedDaily);
    const storedCost = Math.round(Number(news.total_cost || 0) * 100) / 100;
    const serverCost = isAdmin ? 0 : Math.max(minExpectedCost, storedCost);
    if (!isAdmin && (!Number.isFinite(serverCost) || serverCost <= 0)) {
      return fail(400, "Highlight has invalid or zero cost.");
    }
    return { valid: true, statusCode: 200, serverCost, draftRow: news };
  }

  if (payType === "boost_highlight") {
    const hlId = String(meta.highlight_id || meta.highlightId || meta.ad_id || "").trim();
    if (!hlId) return fail(400, "highlight_id is required.");
    const { data: activeHl } = await supabaseAdmin.from("newsactive").select("*").eq("id", hlId).maybeSingle();
    if (!activeHl) return fail(404, "Active highlight not found.");
    if (String(activeHl.user_email || "").toLowerCase().trim() !== cleanEmail) {
      return fail(403, "Unauthorized highlight boost.");
    }
    const hlStmt = String(activeHl.admin_statement || "").trim();
    const hlStmtUpper = hlStmt.toUpperCase();
    const isHlPausedByAdmin = Boolean(
      hlStmt &&
        !hlStmt.startsWith("APPROVED:") &&
        !hlStmt.toLowerCase().startsWith("status:") &&
        !hlStmt.startsWith("REJECTED:")
    );
    if (
      !isAdmin &&
      (activeHl.is_paused === true ||
        hlStmtUpper.startsWith("REJECTED:") ||
        hlStmtUpper.startsWith("BLOCKED:") ||
        isHlPausedByAdmin)
    ) {
      return fail(400, "Boosting Unavailable: This highlight is paused, blocked, or under moderation review.");
    }

    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const hlType = String(activeHl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
    const curRetargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(activeHl.daily_retarget_cap || 1)))) : 1;
    const nextRetargetCap = hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(meta.daily_retarget_cap ?? meta.dailyRetargetCap ?? curRetargetCap))))
      : 1;
    const prevTierDaily = computeHighlightTierDailyNgnEdge(userCountry, hlType, curRetargetCap);
    const nextTierDaily = computeHighlightTierDailyNgnEdge(userCountry, hlType, nextRetargetCap);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const currentDays = Math.max(1, Math.min(90, Math.floor(Number(activeHl.campaign_days || 1))));
    const addDays = Math.max(0, Math.floor(Number(meta.additional_days ?? meta.addDays ?? meta.additionalDays ?? 0)));
    if (!isAdmin && currentDays + addDays > 90) {
      return fail(400, "Highlights cannot exceed 90 total days.");
    }
    const explicitCurrency = String(meta.currency ?? "").trim().toUpperCase();
    const isExplicitUsdInput = explicitCurrency === "USD";
    const currentDaily = activeHl.is_bidded && Number(activeHl.bid_price || 0) >= prevTierDaily
      ? Number(activeHl.bid_price)
      : prevTierDaily;
    const rawCustomPriority = Number(meta.customPriorityBid ?? meta.custom_priority_bid ?? 0);
    const customPriorityNgn = Number.isFinite(rawCustomPriority) && rawCustomPriority > 0
      ? (isExplicitUsdInput ? convertUsdToNgnEdge(rawCustomPriority) : rawCustomPriority)
      : 0;
    const rawNewDaily = Number(meta.newBidPrice ?? meta.new_bid_price ?? meta.cost_per_impression ?? currentDaily);
    const normalizedNewDaily = isExplicitUsdInput && rawNewDaily > 0
      ? convertUsdToNgnEdge(rawNewDaily)
      : rawNewDaily;
    if (!isAdmin && customPriorityNgn <= 0 && (!Number.isFinite(normalizedNewDaily) || normalizedNewDaily < currentDaily - 0.01)) {
      return fail(400, `Highlight daily rate cannot be below ${currentDaily} NGN.`);
    }
    const effectiveDaily = customPriorityNgn > 0
      ? Math.max(currentDaily, nextTierDaily) + customPriorityNgn
      : Math.max(currentDaily, nextTierDaily, normalizedNewDaily);
    const retargetUpgrade = hlType === "feed" && nextRetargetCap > curRetargetCap
      ? (nextTierDaily - prevTierDaily) * currentDays
      : 0;
    const upgradeCost = customPriorityNgn > 0
      ? customPriorityNgn
      : effectiveDaily > currentDaily
      ? (effectiveDaily - currentDaily) * currentDays
      : 0;
    const serverCost = isAdmin
      ? 0
      : Math.round((addDays * (customPriorityNgn > 0 ? nextTierDaily : effectiveDaily) + retargetUpgrade + upgradeCost) * 100) / 100;
    if (!isAdmin && (!Number.isFinite(serverCost) || serverCost <= 0)) {
      return fail(400, "Boost cost must be greater than zero.");
    }
    return { valid: true, statusCode: 200, serverCost, draftRow: activeHl };
  }

  return fail(400, `Unsupported payment type "${payType}".`);
}
