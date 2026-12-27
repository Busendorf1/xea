/**
 * Strict validation for 1:1 buyer-requested advertiser Pitch messages.
 * - Maximum 500 characters
 * - Plain text sales punctuation/currency only
 * - Blocks HTML/script tags, SQL injection patterns, URLs/domains, emails, and emojis
 */

export const MAX_PITCH_MESSAGE_LENGTH = 500;
export const PITCH_READ_MORE_THRESHOLD = 160;
export const PITCH_COACHING_HINT =
  "One shot: share your offer and invite them to send a WhatsApp message, call, or use your ad button.";
export const PITCH_TEMPLATE_TEXT =
  "Thanks for your interest! We have an offer ready with fast delivery. Send a WhatsApp message, call, or use the ad button to claim it.";

// Allow Unicode letters & combining marks (Yoruba/Igbo/Hausa/French/Spanish/Portuguese/Arabic/etc.)
// while rejecting invisible/bidi control chars and normalizing NFKC + confusable skeletons before
// running URL/email/phone/script/SQL checks to block homograph bypasses.
const INVISIBLE_OR_BIDI_CONTROL_REGEX = /[\u00AD\u034F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const SAFE_PITCH_CHAR_REGEX = /^[\p{L}\p{M}0-9\s.,?!'\u2019\-:/()%$\u20A6&+"]+$/u;
const CONFUSABLE_MAP: Record<string, string> = {
  "\u0430": "a", "\u0410": "A", "\u0432": "b", "\u0412": "B", "\u0441": "c", "\u0421": "C",
  "\u0435": "e", "\u0415": "E", "\u0455": "s", "\u0405": "S", "\u0456": "i", "\u0406": "I",
  "\u0458": "j", "\u0408": "J", "\u043A": "k", "\u041A": "K", "\u043C": "m", "\u041C": "M",
  "\u043D": "h", "\u041D": "H", "\u043E": "o", "\u041E": "O", "\u0440": "p", "\u0420": "P",
  "\u0442": "t", "\u0422": "T", "\u0445": "x", "\u0425": "X", "\u0443": "y", "\u0423": "Y",
  "\u03B1": "a", "\u0391": "A", "\u03B2": "b", "\u0392": "B", "\u03B5": "e", "\u0395": "E",
  "\u03B7": "n", "\u0397": "H", "\u03B9": "i", "\u0399": "I", "\u03BA": "k", "\u039A": "K",
  "\u03BC": "m", "\u039C": "M", "\u03BD": "v", "\u039D": "N", "\u03BF": "o", "\u039F": "O",
  "\u03C1": "p", "\u03A1": "P", "\u03C4": "t", "\u03A4": "T", "\u03C5": "u", "\u03A5": "Y",
  "\u03C7": "x", "\u03A7": "X", "\u03B6": "z", "\u0396": "Z",
};
const URL_OR_DOMAIN_REGEX =
  /\/\/|\bxn--|\b(?:https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\b|\b[a-z0-9-]{2,}\.(?:com|net|org|ng|io|co|app|me|ly|xyz|info|biz|shop|store|site|online)\b/i;
const EMAIL_ADDRESS_REGEX = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/i;
const PHONE_NUMBER_REGEX = /(?:\+?\d[\s\-().]*){10,15}/;
const SCRIPT_OR_SQL_PATTERN_REGEX =
  /(?:<\s*script|<\s*\/?\s*[a-z]|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text|image|application|video|audio|xml|multipart)|onerror\s*=|onload\s*=|onclick\s*=|--|\/\*|\*\/|;\s*(?:drop|delete|insert|update|alter|union|select)|union\s+select|drop\s+table|insert\s+into|delete\s+from|alter\s+table|truncate\s+table|select\s+\*\s+from)/i;

function toHomographSkeleton(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\u0000-\u007F]/g, (ch) => CONFUSABLE_MAP[ch] ?? ch);
}

export interface PitchValidationResult {
  valid: boolean;
  sanitized: string;
  error?: string;
}

export function validatePitchMessage(rawInput: unknown): PitchValidationResult {
  if (typeof rawInput !== "string") {
    return { valid: false, sanitized: "", error: "Please enter a pitch message." };
  }

  if (INVISIBLE_OR_BIDI_CONTROL_REGEX.test(rawInput)) {
    return {
      valid: false,
      sanitized: "",
      error: "Pitch contains unsupported invisible or direction-override characters.",
    };
  }

  const normalized = rawInput
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/\t+/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .trim();

  if (!normalized) {
    return { valid: false, sanitized: "", error: "Pitch message cannot be empty." };
  }

  if (normalized.length > MAX_PITCH_MESSAGE_LENGTH) {
    return {
      valid: false,
      sanitized: normalized.slice(0, MAX_PITCH_MESSAGE_LENGTH),
      error: `Pitch must be ${MAX_PITCH_MESSAGE_LENGTH} characters or fewer.`,
    };
  }

  if (!SAFE_PITCH_CHAR_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error:
        "Use letters, numbers, and basic punctuation (. , ? ! ' - : / ( ) % $ ₦ & + \") only. Links, scripts, emails, and emojis are blocked.",
    };
  }

  const skeleton = toHomographSkeleton(normalized);

  if (EMAIL_ADDRESS_REGEX.test(normalized) || EMAIL_ADDRESS_REGEX.test(skeleton)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Email addresses are not allowed in pitch messages for privacy.",
    };
  }

  if (PHONE_NUMBER_REGEX.test(normalized) || PHONE_NUMBER_REGEX.test(skeleton)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Phone numbers are not allowed in pitch messages for privacy.",
    };
  }

  if (URL_OR_DOMAIN_REGEX.test(normalized) || URL_OR_DOMAIN_REGEX.test(skeleton)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Links or website addresses are not allowed in pitch messages.",
    };
  }

  if (SCRIPT_OR_SQL_PATTERN_REGEX.test(normalized) || SCRIPT_OR_SQL_PATTERN_REGEX.test(skeleton)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Pitch contains blocked syntax.",
    };
  }

  return {
    valid: true,
    sanitized: normalized,
  };
}
