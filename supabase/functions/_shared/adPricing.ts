import { validatePhoneNumberInputEdge } from "./phoneFormat.ts";

export type PlatformCurrency = "NGN" | "USD";

const NIGERIAN_REGIONS = [
  "nigeria", "federal republic of nigeria", "ng", "nga", "ngn",
  "lagos", "lagos state", "abuja", "fct", "fct-abuja", "fct abuja", "federal capital territory",
  "abia", "abia state", "adamawa", "adamawa state", "akwa ibom", "akwa ibom state",
  "anambra", "anambra state", "bauchi", "bauchi state", "bayelsa", "bayelsa state",
  "benue", "benue state", "borno", "borno state", "cross river", "cross river state",
  "delta", "delta state", "ebonyi", "ebonyi state", "edo", "edo state",
  "ekiti", "ekiti state", "enugu", "enugu state", "gombe", "gombe state",
  "imo", "imo state", "jigawa", "jigawa state", "kaduna", "kaduna state",
  "kano", "kano state", "katsina", "katsina state", "kebbi", "kebbi state",
  "kogi", "kogi state", "kwara", "kwara state", "nasarawa", "nasarawa state",
  "niger state", "ogun", "ogun state", "ondo", "ondo state", "osun", "osun state",
  "oyo", "oyo state", "plateau", "plateau state", "rivers", "rivers state",
  "sokoto", "sokoto state", "taraba", "taraba state", "yobe", "yobe state",
  "zamfara", "zamfara state", "port harcourt", "portharcourt", "ibadan", "calabar",
  "asaba", "warri", "benin city", "onitsha", "aba", "uyo", "nnewi",
  "abeokuta", "akure", "ilorin", "jos", "maiduguri", "zaria", "owerri", "awka",
  "makurdi", "yola", "minna", "lokoja", "osogbo", "ado-ekiti", "ado ekiti",
  "abakaliki", "lafia", "jalingo", "damaturu", "gusau", "birnin kebbi", "dutse", "yenagoa",
];

const NIGERIAN_REGION_SET = new Set(NIGERIAN_REGIONS);
const DEFAULT_NGN_SENTINELS = new Set(["null", "undefined", "placeholder"]);

export const NGN_PER_USD = 1500;
export const MIN_AD_ATTENTIONS = 100;
export const MAX_AD_DURATION_DAYS = 90;

export function convertUsdToNgnEdge(amountUsd: number): number {
  return Math.round(amountUsd * NGN_PER_USD * 100) / 100;
}

export function getLocalizedHighlightFloorRateEdge(
  country?: string | null,
  highlightType: "status" | "feed" = "status",
): number {
  const isUsd = getUserCurrencyEdge(country) === "USD";
  if (highlightType === "feed") return isUsd ? 75.00 : 25000.00;
  return isUsd ? 3.00 : 1000.00;
}

export function getCanonicalHighlightFloorRateNgnEdge(
  country?: string | null,
  highlightType: "status" | "feed" = "status",
): number {
  const isUsd = getUserCurrencyEdge(country) === "USD";
  if (highlightType === "feed") return isUsd ? convertUsdToNgnEdge(75.00) : 25000.00;
  return isUsd ? convertUsdToNgnEdge(3.00) : 1000.00;
}

export function computeHighlightTierDailyNgnEdge(
  country?: string | null,
  highlightType: "status" | "feed" = "status",
  retargetCap = 1,
): number {
  const baseNgn = getCanonicalHighlightFloorRateNgnEdge(country, highlightType);
  if (highlightType !== "feed") return baseNgn;
  const clamped = Math.max(1, Math.min(3, Math.floor(Number(retargetCap || 1))));
  let fee = baseNgn;
  for (let i = 1; i < clamped; i++) {
    fee = Number((fee * 2.75).toFixed(2));
  }
  return fee;
}

export const NGN_AD_RATES: Record<string, number> = {
  individual: 25,
  creators_and_artist: 49,
  business: 76,
  product_sales: 89,
  government: 635,
  politics: 748,
};

export const USD_AD_RATES: Record<string, number> = {
  individual: 0.07,
  creators_and_artist: 0.13,
  business: 0.20,
  product_sales: 0.24,
  government: 1.69,
  politics: 1.99,
};

export const LEGACY_NGN_AD_RATES_EDGE: Record<string, number> = {
  religion: 748,
};

export const LEGACY_USD_AD_RATES_EDGE: Record<string, number> = {
  religion: 1.99,
};

export function getUserCurrencyEdge(country?: string | null): PlatformCurrency {
  if (!country || !country.trim()) return "NGN";
  const clean = country.trim().toLowerCase().replace(/\s+/g, " ");
  if (DEFAULT_NGN_SENTINELS.has(clean) || NIGERIAN_REGION_SET.has(clean) || /\bnigeria\b/.test(clean)) {
    return "NGN";
  }
  const segments = clean
    .split(/[,;/|]+|\s+-\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.some((seg) => NIGERIAN_REGION_SET.has(seg))) {
    return "NGN";
  }
  return "USD";
}

export function isValidAdCategoryEdge(category: string): boolean {
  return Object.prototype.hasOwnProperty.call(NGN_AD_RATES, category.trim().toLowerCase());
}

export function getLocalizedAdFloorRateEdge(category: string, country?: string | null): number {
  const cat = category.trim().toLowerCase();
  if (getUserCurrencyEdge(country) === "USD") {
    return USD_AD_RATES[cat] ?? LEGACY_USD_AD_RATES_EDGE[cat] ?? 0.07;
  }
  return NGN_AD_RATES[cat] ?? LEGACY_NGN_AD_RATES_EDGE[cat] ?? 25;
}

const EDGE_CATEGORY_ALLOWED_BUTTONS: Partial<Record<string, readonly string[]>> = {
  individual: ["phone", "whatsapp", "poll"],
  creators_and_artist: ["phone", "whatsapp", "email", "poll"],
};

const EDGE_EXTERNAL_URL_RE = /(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|org|io|co|ng|app|dev|xyz|me)\b)/i;
const EDGE_EMAIL_LINK_SMUGGLE_RE = /(https?:\/\/|www\.|\/|\s)/i;
const EDGE_BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EDGE_INJECTION_RE = /<script|<iframe|<body|<html|javascript:|data:|file:/i;

export const MIN_POLL_QUESTION_LENGTH_EDGE = 3;
export const MAX_POLL_QUESTION_LENGTH_EDGE = 180;
export const MIN_POLL_OPTIONS_EDGE = 2;
export const MAX_POLL_OPTIONS_EDGE = 5;
export const MAX_POLL_OPTION_LENGTH_EDGE = 80;

export function validatePollPayloadEdge(input: {
  adActionButtons?: unknown;
  pollQuestion?: unknown;
  pollOptions?: unknown;
}):
  | { ok: true; hasPoll: boolean; pollQuestion: string | null; pollOptions: string[] }
  | { ok: false; status: 400; error: string } {
  const buttonsIncludePoll =
    Array.isArray(input.adActionButtons) &&
    input.adActionButtons.some((b) => String(b || "").trim().toLowerCase() === "poll");

  const rawQuestion =
    input.pollQuestion !== undefined && input.pollQuestion !== null
      ? String(input.pollQuestion).trim()
      : "";

  const hasOptionsInput = Array.isArray(input.pollOptions) && input.pollOptions.length > 0;

  if (!buttonsIncludePoll && !rawQuestion && !hasOptionsInput) {
    return { ok: true, hasPoll: false, pollQuestion: null, pollOptions: [] };
  }

  if (rawQuestion.length < MIN_POLL_QUESTION_LENGTH_EDGE) {
    return {
      ok: false,
      status: 400,
      error: `Poll question must be between ${MIN_POLL_QUESTION_LENGTH_EDGE} and ${MAX_POLL_QUESTION_LENGTH_EDGE} characters.`,
    };
  }
  if (rawQuestion.length > MAX_POLL_QUESTION_LENGTH_EDGE) {
    return {
      ok: false,
      status: 400,
      error: `Poll question must be ${MAX_POLL_QUESTION_LENGTH_EDGE} characters or fewer.`,
    };
  }
  if (EDGE_EXTERNAL_URL_RE.test(rawQuestion) || EDGE_INJECTION_RE.test(rawQuestion)) {
    return {
      ok: false,
      status: 400,
      error: "Poll question cannot contain links or disallowed content.",
    };
  }

  if (!Array.isArray(input.pollOptions)) {
    return {
      ok: false,
      status: 400,
      error: `Poll must include between ${MIN_POLL_OPTIONS_EDGE} and ${MAX_POLL_OPTIONS_EDGE} options.`,
    };
  }
  if (input.pollOptions.length > MAX_POLL_OPTIONS_EDGE) {
    return {
      ok: false,
      status: 400,
      error: `Poll cannot exceed ${MAX_POLL_OPTIONS_EDGE} options.`,
    };
  }
  if (input.pollOptions.length < MIN_POLL_OPTIONS_EDGE) {
    return {
      ok: false,
      status: 400,
      error: `Poll must include at least ${MIN_POLL_OPTIONS_EDGE} options.`,
    };
  }

  const trimmedOptions: string[] = [];
  for (let i = 0; i < input.pollOptions.length; i++) {
    const opt = String(input.pollOptions[i] ?? "").trim();
    if (!opt) {
      return {
        ok: false,
        status: 400,
        error: `Poll option ${i + 1} cannot be empty.`,
      };
    }
    if (opt.length > MAX_POLL_OPTION_LENGTH_EDGE) {
      return {
        ok: false,
        status: 400,
        error: `Each poll option must be ${MAX_POLL_OPTION_LENGTH_EDGE} characters or fewer.`,
      };
    }
    if (EDGE_EXTERNAL_URL_RE.test(opt) || EDGE_INJECTION_RE.test(opt)) {
      return {
        ok: false,
        status: 400,
        error: "Poll options cannot contain links or disallowed content.",
      };
    }
    trimmedOptions.push(opt);
  }

  return { ok: true, hasPoll: true, pollQuestion: rawQuestion, pollOptions: trimmedOptions };
}

export function isCtaButtonAllowedForCategoryEdge(
  adType: string | null | undefined,
  button: string,
): boolean {
  const cleanButton = String(button || "").trim().toLowerCase();
  if (!cleanButton) return true;
  if (cleanButton === "poll" || cleanButton === "poll_vote") return true;
  const cat = String(adType || "").trim().toLowerCase();
  const allowed = EDGE_CATEGORY_ALLOWED_BUTTONS[cat];
  if (!allowed) return true;
  if (cleanButton === "product_cta") return false;
  return allowed.includes(cleanButton);
}

export function validateAdCtasForCategoryEdge(input: {
  adType?: string | null;
  adActionButtons?: unknown;
  actionPhone?: unknown;
  actionWhatsapp?: unknown;
  actionWebsite?: unknown;
  actionEmail?: unknown;
  actionIos?: unknown;
  actionAndroid?: unknown;
  actionWatchNow?: unknown;
  productCtaLink?: unknown;
  productCtaType?: unknown;
  actionDetails?: Record<string, unknown> | null;
  pollQuestion?: unknown;
  pollOptions?: unknown;
}): { ok: true } | { ok: false; status: 400; error: string } {
  if (input.pollQuestion !== undefined || input.pollOptions !== undefined) {
    const pollCheck = validatePollPayloadEdge({
      adActionButtons: input.adActionButtons,
      pollQuestion: input.pollQuestion,
      pollOptions: input.pollOptions,
    });
    if (!pollCheck.ok) {
      return { ok: false, status: 400, error: pollCheck.error };
    }
  }
  const rawWhatsapp =
    input.actionWhatsapp ??
    (input.actionDetails && typeof input.actionDetails === "object"
      ? input.actionDetails.whatsapp
      : undefined);
  if (rawWhatsapp !== undefined && rawWhatsapp !== null && String(rawWhatsapp).trim() !== "") {
    const waCheck = validatePhoneNumberInputEdge(rawWhatsapp, { label: "WhatsApp number" });
    if (!waCheck.ok) {
      return {
        ok: false,
        status: 400,
        error:
          "WhatsApp number must include an international country code (e.g. +2348012345678, +14155550199, +447911123456).",
      };
    }
  }
  const rawActionPhone =
    input.actionPhone ??
    (input.actionDetails && typeof input.actionDetails === "object"
      ? input.actionDetails.phone
      : undefined);
  if (rawActionPhone !== undefined && rawActionPhone !== null && String(rawActionPhone).trim() !== "") {
    const phoneCheck = validatePhoneNumberInputEdge(rawActionPhone, { label: "phone number" });
    if (!phoneCheck.ok) {
      return {
        ok: false,
        status: 400,
        error: phoneCheck.error,
      };
    }
  }

  const cat = String(input.adType || "").trim().toLowerCase();
  const allowed = EDGE_CATEGORY_ALLOWED_BUTTONS[cat];
  if (!allowed) return { ok: true };

  const allowedSet = new Set(allowed);
  const violations: string[] = [];

  if (Array.isArray(input.adActionButtons)) {
    for (const rawBtn of input.adActionButtons) {
      const btn = String(rawBtn || "").trim().toLowerCase();
      if (btn && !allowedSet.has(btn)) {
        violations.push(btn);
      }
    }
  }

  const details = input.actionDetails && typeof input.actionDetails === "object" ? input.actionDetails : {};
  const fieldValues: Record<string, unknown> = {
    phone: input.actionPhone ?? details.phone,
    whatsapp: input.actionWhatsapp ?? details.whatsapp,
    website: input.actionWebsite ?? details.website,
    email: input.actionEmail ?? details.email,
    ios: input.actionIos ?? details.ios,
    android: input.actionAndroid ?? details.android,
    watch_now: input.actionWatchNow ?? details.watch_now,
  };

  for (const [field, val] of Object.entries(fieldValues)) {
    if (!allowedSet.has(field) && val !== undefined && val !== null && String(val).trim() !== "") {
      violations.push(field);
    }
  }

  if (input.productCtaLink !== undefined && input.productCtaLink !== null && String(input.productCtaLink).trim() !== "") {
    violations.push("product_cta_link");
  }
  const prodType = String(input.productCtaType || "").trim().toLowerCase();
  if (prodType && prodType !== "none") {
    violations.push("product_cta_type");
  }

  for (const permitted of allowed) {
    if (permitted === "poll") continue;
    const val = fieldValues[permitted];
    if (val === undefined || val === null) continue;
    const strVal = String(val).trim();
    if (!strVal) continue;
    if (permitted === "email") {
      if (EDGE_EMAIL_LINK_SMUGGLE_RE.test(strVal) || !EDGE_BASIC_EMAIL_RE.test(strVal)) {
        violations.push("email_external_url");
      }
    } else if (EDGE_EXTERNAL_URL_RE.test(strVal)) {
      violations.push(`${permitted}_external_url`);
    }
  }

  if (violations.length === 0) return { ok: true };

  if (cat === "individual") {
    return {
      ok: false,
      status: 400,
      error:
        "Individual ads only allow Phone, WhatsApp, and Poll CTAs. Website, email, app store, video, read-more, and external links are forbidden.",
    };
  }

  return {
    ok: false,
    status: 400,
    error:
      "Creators and Artist ads only allow Phone, WhatsApp, Email, and Poll CTAs. Website and external links are forbidden.",
  };
}

export function extractNormalizedHostnameEdge(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (!hostname || !hostname.includes(".")) return null;
    return hostname;
  } catch {
    return null;
  }
}

export async function resolveUserPricingCountryEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  email: string,
): Promise<string | null> {
  try {
    const { data } = await supabase
      .from("users")
      .select("country")
      .eq("email", email.trim().toLowerCase())
      .maybeSingle();
    return data?.country ? String(data.country) : null;
  } catch {
    return null;
  }
}

export function computeServerTotalCostEdge(
  effectiveRate: number,
  impressions: number,
  currency: PlatformCurrency,
): number {
  const raw = effectiveRate * impressions;
  return currency === "USD" ? Number(raw.toFixed(2)) : Math.round(raw);
}

export interface EdgeAdPricingInput {
  adType: unknown;
  impressions: unknown;
  costPerImpression?: unknown;
  isBidded?: unknown;
  bidPrice?: unknown;
  clientTotalCost?: unknown;
  productCtaLink?: unknown;
  userCountry?: string | null;
  isAdmin?: boolean;
  storedInCanonicalNgn?: boolean;
  fallbackCategoryWhenMissing?: string;
}

export type EdgeAdPricingResult =
  | {
      ok: true;
      adCategory: string;
      currency: PlatformCurrency;
      impressionsCount: number;
      expectedFloorRate: number;
      effectiveRate: number;
      computedTotalCost: number;
      canonicalRateNgn: number;
      canonicalTotalCostNgn: number;
      isBidded: boolean;
      isAdminFreePost: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function parseOptNum(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

export async function validateAndComputeAdPricingEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  input: EdgeAdPricingInput,
): Promise<EdgeAdPricingResult> {
  const rawCategory =
    input.adType !== undefined && input.adType !== null && String(input.adType).trim() !== ""
      ? String(input.adType).trim().toLowerCase()
      : (input.fallbackCategoryWhenMissing || "").trim().toLowerCase();

  if (!rawCategory || !isValidAdCategoryEdge(rawCategory)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid ad category "${String(input.adType || "")}".`,
    };
  }

  const currency = getUserCurrencyEdge(input.userCountry);
  const isBidded = Boolean(input.isBidded);
  const parsedBid = parseOptNum(input.bidPrice);
  const parsedCpi = parseOptNum(input.costPerImpression);
  const parsedClientTotal = parseOptNum(input.clientTotalCost);
  const parsedImpressions = Number(input.impressions);
  const requestedRate = isBidded && parsedBid !== null ? parsedBid : parsedCpi;

  const isAdminFreePost = Boolean(
    input.isAdmin &&
      ((requestedRate !== null && requestedRate === 0) || parsedClientTotal === 0),
  );

  if (isAdminFreePost) {
    const safeImp =
      Number.isFinite(parsedImpressions) && parsedImpressions > 0
        ? Math.floor(parsedImpressions)
        : MIN_AD_ATTENTIONS;
    return {
      ok: true,
      adCategory: rawCategory,
      currency,
      impressionsCount: safeImp,
      expectedFloorRate: 0,
      effectiveRate: 0,
      computedTotalCost: 0,
      canonicalRateNgn: 0,
      canonicalTotalCostNgn: 0,
      isBidded: false,
      isAdminFreePost: true,
    };
  }

  if (
    !Number.isFinite(parsedImpressions) ||
    !Number.isInteger(parsedImpressions) ||
    parsedImpressions < MIN_AD_ATTENTIONS ||
    parsedImpressions > 5_000_000
  ) {
    return {
      ok: false,
      status: 400,
      error: `Minimum ${MIN_AD_ATTENTIONS} attentions required.`,
    };
  }

  if (Number.isNaN(parsedBid) || Number.isNaN(parsedCpi) || Number.isNaN(parsedClientTotal)) {
    return { ok: false, status: 400, error: "Invalid pricing numeric parameters." };
  }

  const expectedFloorRate = getLocalizedAdFloorRateEdge(rawCategory, input.userCountry);

  const expectedFloorRateNgn =
    currency === "USD" ? convertUsdToNgnEdge(expectedFloorRate) : expectedFloorRate;

  const compareInNgn = Boolean(input.storedInCanonicalNgn) || currency === "NGN";
  const comparisonFloor = compareInNgn ? expectedFloorRateNgn : expectedFloorRate;
  const comparisonCurrency: PlatformCurrency = compareInNgn ? "NGN" : currency;

  const effectiveRate = requestedRate !== null ? requestedRate : comparisonFloor;
  const eps = comparisonCurrency === "USD" ? 0.0005 : 0.001;

  if (!Number.isFinite(effectiveRate) || effectiveRate <= 0 || effectiveRate < comparisonFloor - eps) {
    return {
      ok: false,
      status: 400,
      error: `Rate ${effectiveRate} is below the ${rawCategory} floor of ${comparisonFloor} ${comparisonCurrency} per attention.`,
    };
  }

  if (parsedCpi !== null && parsedCpi < comparisonFloor - eps) {
    return {
      ok: false,
      status: 400,
      error: `Cost per attention ${parsedCpi} is below the ${rawCategory} floor of ${comparisonFloor} ${comparisonCurrency}.`,
    };
  }

  const computedTotalCost = computeServerTotalCostEdge(effectiveRate, parsedImpressions, comparisonCurrency);
  const canonicalRateNgn = compareInNgn ? Number(effectiveRate.toFixed(2)) : convertUsdToNgnEdge(effectiveRate);
  const canonicalTotalCostNgn = compareInNgn
    ? Math.round(canonicalRateNgn * parsedImpressions)
    : Math.round(convertUsdToNgnEdge(computedTotalCost));

  if (parsedClientTotal !== null) {
    const tolLocal = comparisonCurrency === "USD" ? 0.51 : 1;
    const matchesDirect = Math.abs(parsedClientTotal - computedTotalCost) <= tolLocal;
    const matchesNgnFromUsd =
      currency === "USD" &&
      Math.abs(convertUsdToNgnEdge(parsedClientTotal) - canonicalTotalCostNgn) <= Math.max(760, parsedImpressions * 0.75);
    const matchesCanonicalNgn = Math.abs(parsedClientTotal - canonicalTotalCostNgn) <= 1;
    if (!matchesDirect && !matchesNgnFromUsd && !matchesCanonicalNgn) {
      return { ok: false, status: 400, error: "Total cost validation mismatch." };
    }
  }

  return {
    ok: true,
    adCategory: rawCategory,
    currency,
    impressionsCount: parsedImpressions,
    expectedFloorRate,
    effectiveRate,
    computedTotalCost,
    canonicalRateNgn,
    canonicalTotalCostNgn,
    isBidded: isBidded || effectiveRate > comparisonFloor + eps,
    isAdminFreePost: false,
  };
}
