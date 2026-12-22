/**
 * Shared Category CTA Restrictions & Poll Validation Module.
 *
 * Enforces category-specific interactive CTA button & link rules across
 * Web forms, Next.js API routes, and feed rendering:
 * - `individual`: ONLY `phone`, `whatsapp`, and `poll` CTAs allowed (website/email/links forbidden).
 * - `creators_and_artist`: ONLY `phone`, `whatsapp`, `email`, and `poll` CTAs allowed (website/links forbidden).
 * - All other active categories: full CTA suite (including `poll`) allowed.
 */

import { validatePhoneNumberInput } from "../utils/phoneFormat";
import { isValidInternationalWhatsApp } from "../utils/adShare";

export type AdActionButtonType =
  | "phone"
  | "whatsapp"
  | "website"
  | "email"
  | "ios"
  | "android"
  | "read_more"
  | "watch_now"
  | "poll";

export const ALL_AD_ACTION_BUTTONS: readonly AdActionButtonType[] = [
  "phone",
  "whatsapp",
  "website",
  "email",
  "ios",
  "android",
  "read_more",
  "watch_now",
  "poll",
] as const;

export const INDIVIDUAL_ALLOWED_CTA_BUTTONS: readonly AdActionButtonType[] = [
  "phone",
  "whatsapp",
  "poll",
] as const;

export const CREATORS_ALLOWED_CTA_BUTTONS: readonly AdActionButtonType[] = [
  "phone",
  "whatsapp",
  "email",
  "poll",
] as const;

export const MIN_POLL_QUESTION_LENGTH = 3;
export const MAX_POLL_QUESTION_LENGTH = 180;
export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 5;
export const MAX_POLL_OPTION_LENGTH = 80;

const CATEGORY_ALLOWED_BUTTONS: Partial<Record<string, readonly AdActionButtonType[]>> = {
  individual: INDIVIDUAL_ALLOWED_CTA_BUTTONS,
  creators_and_artist: CREATORS_ALLOWED_CTA_BUTTONS,
};

const EXTERNAL_URL_RE = /(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|org|io|co|ng|app|dev|xyz|me)\b)/i;
const EMAIL_LINK_SMUGGLE_RE = /(https?:\/\/|www\.|\/|\s)/i;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INJECTION_RE = /<script|<iframe|<body|<html|javascript:|data:|file:/i;

function normalizeCategory(adType?: string | null): string {
  return String(adType || "").trim().toLowerCase();
}

function hasNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  return String(val).trim().length > 0;
}

/**
 * Returns the allowlisted CTA button types for an ad category.
 */
export function getAllowedCtaButtons(adType?: string | null): readonly AdActionButtonType[] {
  const cat = normalizeCategory(adType);
  return CATEGORY_ALLOWED_BUTTONS[cat] ?? ALL_AD_ACTION_BUTTONS;
}

/**
 * Checks whether a single CTA button or canonical click type is permitted for `adType`.
 */
export function isCtaButtonAllowedForCategory(
  adType: string | null | undefined,
  button: string
): boolean {
  const cleanButton = String(button || "").trim().toLowerCase();
  if (!cleanButton) return true;
  if (cleanButton === "poll" || cleanButton === "poll_vote") return true;
  const cat = normalizeCategory(adType);
  const allowed = CATEGORY_ALLOWED_BUTTONS[cat];
  if (!allowed) return true;
  if (cleanButton === "product_cta") return false;
  return (allowed as readonly string[]).includes(cleanButton);
}

/**
 * Strips disallowed CTA buttons and action detail fields when switching ad categories in UI forms.
 * Preserves `poll` across all categories.
 */
export function sanitizeAdCtasForCategory<
  T extends {
    adActionButtons?: string[];
    actionDetails?: Record<string, string>;
    productCtaType?: string;
    productCtaLink?: string;
  },
>(adType: string | null | undefined, state: T): T {
  const cat = normalizeCategory(adType);
  const allowed = CATEGORY_ALLOWED_BUTTONS[cat];
  if (!allowed) return state;

  const allowedSet = new Set<string>(allowed);
  const nextButtons = Array.isArray(state.adActionButtons)
    ? state.adActionButtons.filter((btn) => allowedSet.has(String(btn).trim().toLowerCase()))
    : state.adActionButtons;

  const nextDetails = state.actionDetails ? { ...state.actionDetails } : undefined;
  if (nextDetails) {
    for (const key of Object.keys(nextDetails)) {
      if (!allowedSet.has(key.toLowerCase())) {
        nextDetails[key] = "";
      }
    }
  }

  return {
    ...state,
    adActionButtons: nextButtons,
    actionDetails: nextDetails,
    ...(state.productCtaType !== undefined ? { productCtaType: "" } : {}),
    ...(state.productCtaLink !== undefined ? { productCtaLink: "" } : {}),
  };
}

export interface PollPayloadValidationInput {
  adActionButtons?: unknown;
  pollQuestion?: unknown;
  pollOptions?: unknown;
}

export type PollPayloadValidationResult =
  | {
      ok: true;
      hasPoll: boolean;
      pollQuestion: string | null;
      pollOptions: string[];
    }
  | {
      ok: false;
      status: 400;
      field: "pollQuestion" | "pollOptions";
      error: string;
    };

/**
 * Validates optional Poll CTA payload (`pollQuestion`: 3–180 chars, `pollOptions`: 2–5 non-empty strings <= 80 chars).
 */
export function validatePollPayload(input: PollPayloadValidationInput): PollPayloadValidationResult {
  const buttonsIncludePoll =
    Array.isArray(input.adActionButtons) &&
    input.adActionButtons.some((b) => String(b || "").trim().toLowerCase() === "poll");

  const rawQuestion =
    input.pollQuestion !== undefined && input.pollQuestion !== null
      ? String(input.pollQuestion).trim()
      : "";

  const hasOptionsInput =
    Array.isArray(input.pollOptions) && input.pollOptions.length > 0;

  if (!buttonsIncludePoll && !rawQuestion && !hasOptionsInput) {
    return {
      ok: true,
      hasPoll: false,
      pollQuestion: null,
      pollOptions: [],
    };
  }

  if (rawQuestion.length < MIN_POLL_QUESTION_LENGTH) {
    return {
      ok: false,
      status: 400,
      field: "pollQuestion",
      error: `Poll question must be between ${MIN_POLL_QUESTION_LENGTH} and ${MAX_POLL_QUESTION_LENGTH} characters.`,
    };
  }

  if (rawQuestion.length > MAX_POLL_QUESTION_LENGTH) {
    return {
      ok: false,
      status: 400,
      field: "pollQuestion",
      error: `Poll question must be ${MAX_POLL_QUESTION_LENGTH} characters or fewer.`,
    };
  }

  if (EXTERNAL_URL_RE.test(rawQuestion) || INJECTION_RE.test(rawQuestion)) {
    return {
      ok: false,
      status: 400,
      field: "pollQuestion",
      error: "Poll question cannot contain links or disallowed content.",
    };
  }

  if (!Array.isArray(input.pollOptions)) {
    return {
      ok: false,
      status: 400,
      field: "pollOptions",
      error: `Poll must include between ${MIN_POLL_OPTIONS} and ${MAX_POLL_OPTIONS} options.`,
    };
  }

  if (input.pollOptions.length > MAX_POLL_OPTIONS) {
    return {
      ok: false,
      status: 400,
      field: "pollOptions",
      error: `Poll cannot exceed ${MAX_POLL_OPTIONS} options.`,
    };
  }

  if (input.pollOptions.length < MIN_POLL_OPTIONS) {
    return {
      ok: false,
      status: 400,
      field: "pollOptions",
      error: `Poll must include at least ${MIN_POLL_OPTIONS} options.`,
    };
  }

  const trimmedOptions: string[] = [];
  for (let i = 0; i < input.pollOptions.length; i++) {
    const opt = String(input.pollOptions[i] ?? "").trim();
    if (!opt) {
      return {
        ok: false,
        status: 400,
        field: "pollOptions",
        error: `Poll option ${i + 1} cannot be empty.`,
      };
    }
    if (opt.length > MAX_POLL_OPTION_LENGTH) {
      return {
        ok: false,
        status: 400,
        field: "pollOptions",
        error: `Each poll option must be ${MAX_POLL_OPTION_LENGTH} characters or fewer.`,
      };
    }
    if (EXTERNAL_URL_RE.test(opt) || INJECTION_RE.test(opt)) {
      return {
        ok: false,
        status: 400,
        field: "pollOptions",
        error: "Poll options cannot contain links or disallowed content.",
      };
    }
    trimmedOptions.push(opt);
  }

  return {
    ok: true,
    hasPoll: true,
    pollQuestion: rawQuestion,
    pollOptions: trimmedOptions,
  };
}

export interface AdCtaValidationInput {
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
}

export type AdCtaValidationResult =
  | { ok: true }
  | {
      ok: false;
      status: 400;
      error: string;
      disallowedButtons: string[];
      disallowedFields: string[];
    };

/**
 * Server-side & Zod-compatible enforcement of category CTA restrictions.
 */
export function validateAdCtasForCategory(input: AdCtaValidationInput): AdCtaValidationResult {
  if (input.pollQuestion !== undefined || input.pollOptions !== undefined) {
    const pollCheck = validatePollPayload({
      adActionButtons: input.adActionButtons,
      pollQuestion: input.pollQuestion,
      pollOptions: input.pollOptions,
    });
    if (!pollCheck.ok) {
      return {
        ok: false,
        status: 400,
        error: pollCheck.error,
        disallowedButtons: [],
        disallowedFields: [pollCheck.field],
      };
    }
  }

  const rawWhatsapp = input.actionWhatsapp ?? (input.actionDetails && typeof input.actionDetails === "object" ? input.actionDetails.whatsapp : undefined);
  if (hasNonEmptyValue(rawWhatsapp)) {
    if (!isValidInternationalWhatsApp(String(rawWhatsapp))) {
      return {
        ok: false,
        status: 400,
        error:
          "WhatsApp number must include an international country code (e.g. +2348012345678, +14155550199, +447911123456).",
        disallowedButtons: [],
        disallowedFields: ["action_whatsapp"],
      };
    }
  }
  const rawPhone = input.actionPhone ?? (input.actionDetails && typeof input.actionDetails === "object" ? input.actionDetails.phone : undefined);
  if (hasNonEmptyValue(rawPhone)) {
    const phoneCheck = validatePhoneNumberInput(rawPhone, { label: "phone number" });
    if (!phoneCheck.ok) {
      return {
        ok: false,
        status: 400,
        error: phoneCheck.error,
        disallowedButtons: [],
        disallowedFields: ["action_phone"],
      };
    }
  }

  // Security: Reject dangerous/non-HTTP(S) URI schemes (javascript:, data:, vbscript:, file:, intent:, custom schemes)
  // across ALL ad categories before persisting CTA link fields.
  const detailsForUrlCheck =
    input.actionDetails && typeof input.actionDetails === "object" ? input.actionDetails : {};
  const urlFieldsToValidate: Array<[string, unknown]> = [
    ["action_website", input.actionWebsite ?? detailsForUrlCheck.website],
    ["action_ios", input.actionIos ?? detailsForUrlCheck.ios],
    ["action_android", input.actionAndroid ?? detailsForUrlCheck.android],
    ["action_watch_now", input.actionWatchNow ?? detailsForUrlCheck.watch_now],
    ["product_cta_link", input.productCtaLink],
  ];
  for (const [fieldName, rawUrl] of urlFieldsToValidate) {
    if (!hasNonEmptyValue(rawUrl)) continue;
    const cleanedUrl = String(rawUrl).replace(/[\u0000-\u001F\u007F]+/g, "").trim();
    if (!cleanedUrl) continue;
    if (cleanedUrl.startsWith("//")) {
      return {
        ok: false,
        status: 400,
        error: `Invalid URL in ${fieldName}: protocol-relative links are not allowed.`,
        disallowedButtons: [],
        disallowedFields: [fieldName],
      };
    }
    const schemeMatch = cleanedUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== "http" && scheme !== "https") {
        return {
          ok: false,
          status: 400,
          error: `Unsafe URL protocol "${scheme}:" is not allowed in ${fieldName}. Use https:// links only.`,
          disallowedButtons: [],
          disallowedFields: [fieldName],
        };
      }
    }
  }

  const cat = normalizeCategory(input.adType);
  const allowed = CATEGORY_ALLOWED_BUTTONS[cat];
  if (!allowed) {
    return { ok: true };
  }

  const allowedSet = new Set<string>(allowed);
  const disallowedButtons: string[] = [];
  const disallowedFields: string[] = [];

  if (Array.isArray(input.adActionButtons)) {
    for (const rawBtn of input.adActionButtons) {
      const btn = String(rawBtn || "").trim().toLowerCase();
      if (btn && !allowedSet.has(btn)) {
        disallowedButtons.push(btn);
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

  for (const [field, value] of Object.entries(fieldValues)) {
    if (!allowedSet.has(field) && hasNonEmptyValue(value)) {
      disallowedFields.push(field);
    }
  }

  if (hasNonEmptyValue(input.productCtaLink)) {
    disallowedFields.push("product_cta_link");
  }
  const prodType = String(input.productCtaType || "").trim().toLowerCase();
  if (prodType && prodType !== "none") {
    disallowedFields.push("product_cta_type");
  }

  // Prevent smuggling external URLs inside permitted phone/whatsapp/email fields
  for (const permittedField of allowed) {
    if (permittedField === "poll") continue;
    const val = fieldValues[permittedField];
    if (!hasNonEmptyValue(val)) continue;
    const strVal = String(val).trim();
    if (permittedField === "email") {
      if (EMAIL_LINK_SMUGGLE_RE.test(strVal) || !BASIC_EMAIL_RE.test(strVal)) {
        disallowedFields.push("email_external_url");
      }
    } else if (EXTERNAL_URL_RE.test(strVal)) {
      disallowedFields.push(`${permittedField}_external_url`);
    }
  }

  if (disallowedButtons.length === 0 && disallowedFields.length === 0) {
    return { ok: true };
  }

  if (cat === "individual") {
    return {
      ok: false,
      status: 400,
      error:
        "Individual ads only allow Phone, WhatsApp, and Poll CTAs. Website, email, app store, video, read-more, and external links are forbidden.",
      disallowedButtons,
      disallowedFields,
    };
  }

  return {
    ok: false,
    status: 400,
    error:
      "Creators and Artist ads only allow Phone, WhatsApp, Email, and Poll CTAs. Website and external links are forbidden.",
    disallowedButtons,
    disallowedFields,
  };
}
