import { AdFormSelections } from "./types";
import { sanitizeAdCtasForCategory } from "@/lib/ads/ctaRestrictions";
import { normalizeSavedAudienceSpec } from "@/lib/ads/savedAudience";
import { convertNgnToUsd, getUserCurrency } from "@/lib/utils/currency";

export interface StoredAdDraft {
  step?: number;
  adType?: string;
  isBiddingEnabled?: boolean;
  bidPrice?: number;
  isAiContent?: boolean;
  formSelections?: Partial<Omit<AdFormSelections, "adMediaFiles">>;
  updatedAt?: number;
}

export function cloneInitialFormSelections(
  base: AdFormSelections
): AdFormSelections {
  return {
    ...base,
    ageRange: [...base.ageRange] as [number, number],
    actionDetails: { ...base.actionDetails },
    industry: [],
    interest: [],
    lifestyle: [],
    behavior: [],
    personality: [],
    targetLocations: [],
    employmentStatus: [],
    adMediaFiles: [],
    adActionButtons: [],
    pollQuestion: "",
    pollOptions: ["", ""],
    retargetSpec: null,
  };
}

export function isDefaultAdFormSelections(
  selections: AdFormSelections,
  base: AdFormSelections
): boolean {
  if (selections.adMediaFiles.length > 0) return false;
  const { adMediaFiles: _files, ...rest } = selections;
  const { adMediaFiles: _initFiles, ...initRest } = base;
  return JSON.stringify(rest) === JSON.stringify(initRest);
}

export function hasPendingEditSession(
  editingId: string | null,
  editAdId: string | null
): boolean {
  if (editingId || editAdId) return true;
  if (typeof window !== "undefined") {
    try {
      return !!sessionStorage.getItem("paayh_edit_ad_id");
    } catch {}
  }
  return false;
}

export function resolveStoredAdType(
  rawAdType: string | null | undefined,
  fallback: string
): string {
  if (!rawAdType) return fallback;
  const normalized = String(rawAdType);
  return normalized.toLowerCase() === "religion"
    ? "creators_and_artist"
    : normalized;
}

export function restoreSelectionsFromDraft(
  prev: AdFormSelections,
  resolvedDraftAdType: string,
  restoredSelections: Partial<Omit<AdFormSelections, "adMediaFiles">>,
  baseActionDetails: AdFormSelections["actionDetails"]
): AdFormSelections {
  const restoredPollOptions = Array.isArray(restoredSelections.pollOptions)
    ? restoredSelections.pollOptions.slice(0, 5)
    : ["", ""];
  while (restoredPollOptions.length < 2) restoredPollOptions.push("");

  return sanitizeAdCtasForCategory(resolvedDraftAdType, {
    ...prev,
    ...restoredSelections,
    pollQuestion: restoredSelections.pollQuestion ?? "",
    pollOptions: restoredPollOptions,
    retargetSpec: normalizeSavedAudienceSpec(restoredSelections.retargetSpec),
    actionDetails: {
      ...baseActionDetails,
      ...(restoredSelections.actionDetails || {}),
    },
    adMediaFiles: prev.adMediaFiles,
  });
}

export interface ParsedEditAdPayload {
  isDeliveringActive: boolean;
  isBiddedAd: boolean;
  rawBidNgn: number;
  rawOrigTotalNgn: number;
  resolvedLocalBid: number;
  resolvedOrigTotal: number;
  resolvedEditAdType: string;
  hasExplicitAdType: boolean;
  isAiContent: boolean | null;
  buildSelections: (prev: AdFormSelections) => AdFormSelections;
}

export function parseEditAdPayload(
  data: any,
  fallbackAdType: string,
  advertiserCountry: string | null | undefined
): ParsedEditAdPayload {
  const ad = data.ad;
  const rawOrigTotalNgn = Number(data.originalTotalCost || ad.total_cost || 0);
  const isUsdUser = getUserCurrency(advertiserCountry) === "USD";
  const isBiddedAd = Boolean(ad.is_bidded);
  const rawBidNgn = isBiddedAd
    ? Number(ad.bid_price || ad.cost_per_impression || 0)
    : 0;
  const explicitCurrency = String(
    ad.currency ?? ad.bid_currency ?? data.currency ?? ""
  )
    .trim()
    .toUpperCase();
  const isBidStoredInNgn = explicitCurrency !== "USD";
  const resolvedLocalBid =
    isBiddedAd && rawBidNgn > 0
      ? isUsdUser && isBidStoredInNgn
        ? convertNgnToUsd(rawBidNgn)
        : rawBidNgn
      : 0;
  const resolvedOrigTotal = isUsdUser
    ? convertNgnToUsd(rawOrigTotalNgn)
    : rawOrigTotalNgn;

  const resolvedEditAdType = resolveStoredAdType(ad.ad_type, fallbackAdType);
  const rawEditPollOptions = Array.isArray(ad.poll_options)
    ? ad.poll_options.map((o: unknown) => String(o ?? "")).slice(0, 5)
    : [];
  const hasEditPoll =
    rawEditPollOptions.filter((o: string) => o.trim().length > 0).length >= 2;
  const normalizedEditPollOptions =
    rawEditPollOptions.length >= 2 ? rawEditPollOptions : ["", ""];
  const rawEditActionButtons: string[] = Array.isArray(ad.ad_action_buttons)
    ? [...ad.ad_action_buttons]
    : [];
  if (hasEditPoll && !rawEditActionButtons.includes("poll")) {
    rawEditActionButtons.push("poll");
  }

  const buildSelections = (prev: AdFormSelections): AdFormSelections =>
    sanitizeAdCtasForCategory(resolvedEditAdType, {
      ...prev,
      industry: Array.isArray(ad.industry) ? ad.industry : ad.industry ? [ad.industry] : [],
      interest: Array.isArray(ad.interest) ? ad.interest : ad.interest ? [ad.interest] : [],
      lifestyle: Array.isArray(ad.lifestyle) ? ad.lifestyle : ad.lifestyle ? [ad.lifestyle] : [],
      behavior: Array.isArray(ad.behavior) ? ad.behavior : ad.behavior ? [ad.behavior] : [],
      personality: Array.isArray(ad.personality) ? ad.personality : ad.personality ? [ad.personality] : [],
      ageRange: ad.age_range || [18, 65],
      targetingAll: !!ad.targeting_all,
      impressions: ad.impressions || 100,
      campaignDays: Math.max(1, Math.min(90, Number(ad.campaign_days || 5))),
      scheduledStartAt: ad.scheduled_start_at ? String(ad.scheduled_start_at).slice(0, 10) : "",
      userFrequencyCap: ad.user_frequency_cap || 1,
      country: ad.country || "",
      state: ad.state || "",
      province: ad.province || "",
      targetLocations: ad.province ? ad.province.split("; ") : [],
      gender: ad.gender || "",
      employmentStatus: ad.employment_status ? ad.employment_status.split(", ") : [],
      adMediaType: ad.ad_media_type || "text",
      adContent: ad.ad_content || "",
      adMediaFiles: [],
      existingMedia: ad.ad_media && ad.ad_media !== "text" ? ad.ad_media : "",
      adActionButtons: rawEditActionButtons as any,
      actionDetails: {
        phone: ad.action_phone || "",
        whatsapp: ad.action_whatsapp || "",
        website: ad.action_website || "",
        email: ad.action_email || "",
        ios: ad.action_ios || "",
        android: ad.action_android || "",
        watch_now: ad.action_watch_now || "",
      },
      displayMutualButton: !!ad.display_mutual_button,
      allowBookmark: (ad as any).allow_bookmark !== false,
      productName: ad.product_name || "",
      productPrice: ad.product_price ? String(ad.product_price) : "",
      productCtaType: ad.product_cta_type || "Buy",
      productCtaLink: ad.product_cta_link || "",
      customSponsorName: ad.custom_sponsor_name || "",
      customSponsorHandle: ad.custom_sponsor_handle || "",
      customSponsorLogo: ad.custom_sponsor_logo || "",
      pollQuestion: ad.poll_question || "",
      pollOptions: normalizedEditPollOptions,
      retargetSpec: normalizeSavedAudienceSpec(ad.retarget_spec, { preserveStoredAdvertiserId: true }),
    });

  return {
    isDeliveringActive: !!data.isDeliveringActive,
    isBiddedAd,
    rawBidNgn,
    rawOrigTotalNgn,
    resolvedLocalBid,
    resolvedOrigTotal,
    resolvedEditAdType,
    hasExplicitAdType: Boolean(ad.ad_type),
    isAiContent: typeof ad.is_ai_content === "boolean" ? ad.is_ai_content : null,
    buildSelections,
  };
}
