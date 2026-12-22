/**
 * Strict validation for advertiser 24h bookmark sales messages.
 *
 * Security & product constraints:
 * - Maximum 180 characters
 * - Plain sales copy punctuation/currency: letters, numbers, spaces, . , ? ! ' ’ - : / ( ) % $ ₦
 * - Zero links/URLs, zero CTA payloads, zero HTML/script tags, zero SQL comments/statements, zero emojis
 */

export const MAX_BOOKMARK_MESSAGE_LENGTH = 180;
export const BOOKMARK_MESSAGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const BOOKMARK_EXPLANATION_TEXT = "users that saved to take action later";
export const DEFAULT_BOOKMARK_REMINDER_MESSAGE =
  "Reminder on the offer you saved earlier. You can reach us via the button on this ad if you are ready to take action.";

const SAFE_CHAR_WHITELIST_REGEX = /^[A-Za-z0-9\s.,?!'\u2019\-:/()%$\u20A6]+$/;
const URL_OR_DOMAIN_REGEX =
  /\/\/|\b(?:https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\b|\b[a-z0-9-]{2,}\.[a-z]{2,}\b/i;
const SCRIPT_OR_SQL_PATTERN_REGEX =
  /(?:<\s*script|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text|image|application|video|audio|xml|multipart)(?:\s*[\/;,]|$)|onerror\s*=|onload\s*=|--|\/\*|\*\/|union\s+select|drop\s+table|insert\s+into|delete\s+from|alter\s+table|truncate\s+table|select\s+\*\s+from)/i;

export interface BookmarkMessageValidationResult {
  valid: boolean;
  sanitized: string;
  error?: string;
}

export function validateBookmarkSalesMessage(rawInput: unknown): BookmarkMessageValidationResult {
  if (typeof rawInput !== "string") {
    return { valid: false, sanitized: "", error: "Please enter a message." };
  }

  const normalized = rawInput.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();

  if (!normalized) {
    return { valid: false, sanitized: "", error: "Message cannot be empty." };
  }

  if (normalized.length > MAX_BOOKMARK_MESSAGE_LENGTH) {
    return {
      valid: false,
      sanitized: normalized.slice(0, MAX_BOOKMARK_MESSAGE_LENGTH),
      error: `Message must be ${MAX_BOOKMARK_MESSAGE_LENGTH} characters or fewer.`,
    };
  }

  if (!SAFE_CHAR_WHITELIST_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Only letters, numbers, spaces, and basic sales punctuation (. , ? ! ' - : / ( ) % $ ₦) are allowed. Links, scripts, and emojis are blocked.",
    };
  }

  if (URL_OR_DOMAIN_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Links or website addresses are not allowed in bookmark messages.",
    };
  }

  if (SCRIPT_OR_SQL_PATTERN_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Message contains blocked syntax.",
    };
  }

  return {
    valid: true,
    sanitized: normalized,
  };
}
