/**
 * Deno / Edge Function mirror of `lib/utils/phoneFormat.ts`.
 * Canonical storage format: E.164 (`+2348012345678`, no spaces/dashes).
 * Display mask format: leading asterisks `*`, only the last 2 digits visible (`***********78`).
 */

export const E164_PHONE_REGEX_EDGE = /^\+[1-9]\d{6,14}$/;
export const PHONE_VALIDATION_ERROR_EDGE =
  "Please enter a valid phone number in international format (e.g. +2348012345678, +14155551234).";

const COUNTRY_DIAL_MAP_EDGE = new Map<string, string>([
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
]);

const TRUNK_ZERO_CALLING_CODES_EDGE = [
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

export function getDefaultDialCodeForCountryEdge(country?: string | null): string {
  if (!country || typeof country !== "string") return "+234";
  const key = country.trim().toLowerCase().replace(/\s+/g, " ");
  if (!key || key === "placeholder") return "+234";
  return COUNTRY_DIAL_MAP_EDGE.get(key) || "+234";
}

export function isMaskedPhoneNumberEdge(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.includes("*") || value.includes("•");
}

function stripTrunkZeroAfterCountryCodeEdge(digits: string): string {
  for (const cc of TRUNK_ZERO_CALLING_CODES_EDGE) {
    if (digits.startsWith(`${cc}0`) && digits.length >= cc.length + 8) {
      return `${cc}${digits.slice(cc.length + 1)}`;
    }
  }
  return digits;
}

export function normalizePhoneToE164Edge(
  raw: string | null | undefined,
  optionsOrCountry?: { defaultCountry?: string | null } | string | null,
): string {
  const defaultCountry =
    typeof optionsOrCountry === "string" || optionsOrCountry === null
      ? optionsOrCountry
      : optionsOrCountry?.defaultCountry;
  if (raw === null || raw === undefined) return "";
  const trimmed = String(raw).trim();
  if (!trimmed) return "";
  if (trimmed.toUpperCase().startsWith("PLACEHOLDER") || isMaskedPhoneNumberEdge(trimmed)) {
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

  const defaultCcDigits = getDefaultDialCodeForCountryEdge(defaultCountry).slice(1);
  let candidate = "";

  if (compact.startsWith("+")) {
    const restDigits = compact.slice(1).replace(/\D/g, "");
    if (!restDigits) return "";
    candidate = `+${stripTrunkZeroAfterCountryCodeEdge(restDigits)}`;
  } else {
    const digits = compact.replace(/\D/g, "");
    if (!digits) return "";
    if (digits.startsWith("0")) {
      const subscriber = digits.replace(/^0+/, "");
      if (!subscriber) return "";
      candidate = `+${defaultCcDigits}${subscriber}`;
    } else if (
      digits.startsWith(defaultCcDigits) &&
      digits.length >= defaultCcDigits.length + 9 &&
      digits.length <= 15
    ) {
      candidate = `+${stripTrunkZeroAfterCountryCodeEdge(digits)}`;
    } else if (
      digits.length === 10 &&
      (defaultCcDigits === "234" || defaultCcDigits === "1")
    ) {
      candidate = `+${defaultCcDigits}${digits}`;
    } else if (digits.length >= 11 && digits.length <= 15) {
      candidate = `+${stripTrunkZeroAfterCountryCodeEdge(digits)}`;
    } else {
      return "";
    }
  }

  return E164_PHONE_REGEX_EDGE.test(candidate) ? candidate : "";
}

export function validatePhoneNumberInputEdge(
  raw: unknown,
  options?: { defaultCountry?: string | null; required?: boolean; label?: string },
): { ok: true; e164: string } | { ok: false; error: string } {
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
  if (isMaskedPhoneNumberEdge(str)) {
    return {
      ok: false,
      error: `Please enter your new ${label} instead of the masked value.`,
    };
  }
  const e164 = normalizePhoneToE164Edge(str, { defaultCountry: options?.defaultCountry });
  if (!e164) {
    return {
      ok: false,
      error:
        label === "phone number"
          ? PHONE_VALIDATION_ERROR_EDGE
          : `Please enter a valid ${label} in international format (e.g. +2348012345678, +14155551234).`,
    };
  }
  return { ok: true, e164 };
}

export function maskPhoneNumberUnifiedEdge(phone: string | null | undefined): string {
  if (!phone || typeof phone !== "string") return "";
  const trimmed = phone.trim();
  if (!trimmed || trimmed.toUpperCase().startsWith("PLACEHOLDER")) return "";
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
