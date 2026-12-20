/**
 * Canonical phone number formatting, normalization, validation, and masking
 * shared across web UI, Next.js API routes, and mirrored in:
 *   - `supabase/functions/_shared/phoneFormat.ts` (Deno Edge Functions)
 *   - `C:\Users\USER\Desktop\xea-mobile\lib\phone.ts` (Mobile)
 *
 * Storage/API standard: **E.164** (no spaces/dashes, e.g. `+2348012345678`).
 * Display mask standard: leading asterisks `*`, **only the last 2 digits visible**
 * (e.g. `+2348012345678` -> `***********78`).
 */

export const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;
export const PHONE_PLACEHOLDER = "+2348012345678";
export const PHONE_FORMAT_PLACEHOLDER = PHONE_PLACEHOLDER;
export const PHONE_FORMAT_HINT =
  "Format: international with + and country code (e.g. +2348012345678)";
export const PHONE_VALIDATION_ERROR =
  "Enter a valid phone number in international format (e.g. +2348012345678).";

const COUNTRY_DIAL_CODES: ReadonlyArray< readonly [string, string] > = [
  ["nigeria", "+234"],
  ["ng", "+234"],
  ["nga", "+234"],
  ["ghana", "+233"],
  ["gh", "+233"],
  ["kenya", "+254"],
  ["ke", "+254"],
  ["south africa", "+27"],
  ["za", "+27"],
  ["united kingdom", "+44"],
  ["uk", "+44"],
  ["gb", "+44"],
  ["great britain", "+44"],
  ["england", "+44"],
  ["united states", "+1"],
  ["usa", "+1"],
  ["us", "+1"],
  ["canada", "+1"],
  ["ca", "+1"],
  ["egypt", "+20"],
  ["eg", "+20"],
  ["india", "+91"],
  ["in", "+91"],
  ["united arab emirates", "+971"],
  ["uae", "+971"],
  ["ae", "+971"],
  ["germany", "+49"],
  ["de", "+49"],
  ["france", "+33"],
  ["fr", "+33"],
  ["italy", "+39"],
  ["it", "+39"],
  ["spain", "+34"],
  ["es", "+34"],
  ["brazil", "+55"],
  ["br", "+55"],
  ["australia", "+61"],
  ["au", "+61"],
  ["cameroon", "+237"],
  ["cm", "+237"],
  ["tanzania", "+255"],
  ["tz", "+255"],
  ["uganda", "+256"],
  ["ug", "+256"],
  ["rwanda", "+250"],
  ["rw", "+250"],
  ["ethiopia", "+251"],
  ["et", "+251"],
  ["senegal", "+221"],
  ["sn", "+221"],
  ["ivory coast", "+225"],
  ["cote d'ivoire", "+225"],
  ["ci", "+225"],
];

const COUNTRY_DIAL_MAP = new Map<string, string>(COUNTRY_DIAL_CODES);

/**
 * Calling codes that commonly drop a domestic trunk `0` in international format.
 * E.g. `+23408012345678` -> `+2348012345678`, `+4407911123456` -> `+447911123456`.
 */
const TRUNK_ZERO_CALLING_CODES = [
  "234",
  "233",
  "254",
  "255",
  "256",
  "250",
  "251",
  "237",
  "221",
  "225",
  "27",
  "44",
  "20",
  "49",
  "33",
  "34",
  "61",
  "91",
  "971",
];

export function getDefaultDialCodeForCountry(country?: string | null): string {
  if (!country || typeof country !== "string") return "+234";
  const key = country.trim().toLowerCase().replace(/\s+/g, " ");
  if (!key || key === "placeholder") return "+234";
  return COUNTRY_DIAL_MAP.get(key) || "+234";
}

export function getDefaultCallingCode(country?: string | null): string {
  return getDefaultDialCodeForCountry(country).slice(1);
}

/**
 * Detects masked display phone strings (containing `*` or legacy `•`) so write
 * paths can never overwrite a real phone number with a masked placeholder.
 */
export function isMaskedPhoneNumber(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.includes("*") || value.includes("•");
}

function stripTrunkZeroAfterCountryCode(digits: string): string {
  for (const cc of TRUNK_ZERO_CALLING_CODES) {
    if (digits.startsWith(`${cc}0`) && digits.length >= cc.length + 8) {
      return `${cc}${digits.slice(cc.length + 1)}`;
    }
  }
  return digits;
}

/**
 * Normalizes a phone number string to canonical E.164 (`+<cc><subscriber>`, no spaces/dashes).
 * Returns `""` for empty, placeholder, masked, or invalid numbers.
 */
export function normalizePhoneToE164(
  raw: string | null | undefined,
  optionsOrCountry?: { defaultCountry?: string | null } | string | null
): string {
  const defaultCountry =
    typeof optionsOrCountry === "string" || optionsOrCountry === null
      ? optionsOrCountry
      : optionsOrCountry?.defaultCountry;
  if (raw === null || raw === undefined) return "";
  const trimmed = String(raw).trim();
  if (!trimmed) return "";
  const upper = trimmed.toUpperCase();
  if (upper.startsWith("PLACEHOLDER") || isMaskedPhoneNumber(trimmed)) {
    return "";
  }

  let compact = trimmed
    .replace(/^tel:/i, "")
    .replace(/^https?:\/\/(?:api\.)?wa\.me\//i, "")
    .replace(/^https?:\/\/(?:api\.)?whatsapp\.com\/send\/?\?.*?phone=/i, "")
    .replace(/&.*$/, "")
    .replace(/[\s\-().]/g, "");
  if (!compact) return "";

  if (compact.startsWith("00")) {
    compact = `+${compact.slice(2)}`;
  }

  const defaultDial = getDefaultDialCodeForCountry(defaultCountry);
  const defaultCcDigits = defaultDial.slice(1);

  let candidate = "";

  if (compact.startsWith("+")) {
    const restDigits = compact.slice(1).replace(/\D/g, "");
    if (!restDigits) return "";
    candidate = `+${stripTrunkZeroAfterCountryCode(restDigits)}`;
  } else {
    const digits = compact.replace(/\D/g, "");
    if (!digits) return "";

    if (digits.startsWith("0")) {
      // Domestic trunk prefix (e.g. 08012345678 -> +2348012345678)
      const subscriber = digits.replace(/^0+/, "");
      if (!subscriber) return "";
      candidate = `+${defaultCcDigits}${subscriber}`;
    } else if (
      digits.startsWith(defaultCcDigits) &&
      digits.length >= defaultCcDigits.length + 9 &&
      digits.length <= 15
    ) {
      // Missing leading '+' on full international number (e.g. 2348012345678)
      candidate = `+${stripTrunkZeroAfterCountryCode(digits)}`;
    } else if (
      digits.length === 10 &&
      (defaultCcDigits === "234" || defaultCcDigits === "1")
    ) {
      // Bare 10-digit national number (e.g. 8012345678 -> +2348012345678)
      candidate = `+${defaultCcDigits}${digits}`;
    } else if (digits.length >= 11 && digits.length <= 15) {
      candidate = `+${stripTrunkZeroAfterCountryCode(digits)}`;
    } else {
      return "";
    }
  }

  return E164_PHONE_REGEX.test(candidate) ? candidate : "";
}

export type PhoneValidationResult =
  | { ok: true; e164: string }
  | { ok: false; error: string };

/**
 * Validates and normalizes an incoming phone input into canonical E.164.
 */
export function validatePhoneNumberInput(
  raw: unknown,
  options?: {
    defaultCountry?: string | null;
    required?: boolean;
    label?: string;
  }
): PhoneValidationResult {
  const label = options?.label || "phone number";
  if (raw === undefined || raw === null) {
    return options?.required
      ? { ok: false, error: `Please enter a valid ${label}.` }
      : { ok: true, e164: "" };
  }
  const str = String(raw).trim();
  if (!str) {
    return options?.required
      ? { ok: false, error: `Please enter a valid ${label}.` }
      : { ok: true, e164: "" };
  }
  if (isMaskedPhoneNumber(str)) {
    return {
      ok: false,
      error: `Please enter your new ${label} instead of the masked value.`,
    };
  }

  const e164 = normalizePhoneToE164(str, {
    defaultCountry: options?.defaultCountry,
  });
  if (!e164) {
    return {
      ok: false,
      error:
        label === "phone number"
          ? PHONE_VALIDATION_ERROR
          : `Please enter a valid ${label} in international format (e.g. +2348012345678, +14155551234).`,
    };
  }

  return { ok: true, e164 };
}

/**
 * Convenience alias matching web/mobile shared signature:
 * `validatePhoneNumber(raw, defaultCountry?, { required?, label? })`.
 */
export function validatePhoneNumber(
  raw: unknown,
  defaultCountry?: string | null,
  options?: { required?: boolean; label?: string }
): { ok: true; normalized: string } | { ok: false; error: string } {
  const res = validatePhoneNumberInput(raw, {
    defaultCountry,
    required: options?.required !== false,
    label: options?.label,
  });
  return res.ok ? { ok: true, normalized: res.e164 } : res;
}

/**
 * Sanitizes live user typing for uniform `type="tel"` inputs while keeping
 * editing responsive (allows digits and a single leading `+`, strips trunk `0`
 * after known calling codes, converts `00` -> `+`, max 15 digits).
 */
export function formatPhoneInputLive(raw: string): string {
  if (!raw) return "";
  let cleaned = raw.replace(/^tel:\s*/i, "").replace(/[^\d+]/g, "");
  const hasPlus = cleaned.startsWith("+");
  cleaned = cleaned.replace(/\+/g, "");
  if (!hasPlus && cleaned.startsWith("00") && cleaned.length > 2) {
    return `+${stripTrunkZeroAfterCountryCode(cleaned.slice(2)).slice(0, 15)}`;
  }
  return hasPlus
    ? `+${stripTrunkZeroAfterCountryCode(cleaned).slice(0, 15)}`
    : cleaned.slice(0, 15);
}

/**
 * Masks a phone number with leading asterisks (`*`) leaving **only the last 2 digits visible**.
 * Examples:
 *   - `"+2348012345678"` -> `"***********78"`
 *   - `"08012345678"`    -> `"*********78"`
 *   - `""` / placeholder -> `""`
 */
export function maskPhoneNumberUnified(phone: string | null | undefined): string {
  if (!phone || typeof phone !== "string") return "";
  const trimmed = phone.trim();
  if (!trimmed || trimmed.toUpperCase().startsWith("PLACEHOLDER")) return "";

  // Avoid double-masking an already-masked string (also re-masks legacy `••••5678` -> `******78`)
  if (trimmed.includes("*") || trimmed.includes("•")) {
    const trailingDigits = trimmed.replace(/\D/g, "");
    if (trailingDigits.length >= 2) {
      return `${"*".repeat(Math.max(1, trimmed.length - 2))}${trailingDigits.slice(-2)}`;
    }
    return trimmed.replace(/[^\d*]/g, "*") || "";
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 0) return "";
  if (digits.length <= 2) return "*".repeat(digits.length);
  return `${"*".repeat(digits.length - 2)}${digits.slice(-2)}`;
}

export const maskPhoneNumber = maskPhoneNumberUnified;
