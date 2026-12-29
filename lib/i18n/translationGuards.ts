// 100% PURE: Guards ensuring Terms, Policies, figures & financial statements are NEVER translated.

export const PROTECTED_TRANSLATION_SCOPES = new Set([
  "terms",
  "privacy",
  "policy",
  "policies",
  "cookies",
  "guidelines",
  "advertiser_guidelines",
  "legal",
  "consent",
  "statement",
  "receipt",
  "financial",
  "wallet_pin",
  "pin",
]);

const LEGAL_OR_STATEMENT_PATTERN =
  /\b(terms of service|privacy policy|cookie policy|nigeria data protection act|east sixties limited|advertising regulatory council|section\s+\d+\.\d+|available balance|amount credited|transaction receipt|wallet pin|24-hour security hold|non[- ]refundable)\b/i;

// Captures URLs, emails, @handles, #hashtags, transaction/support references, currency figures, numbers, percentages, and units.
const IMMUTABLE_TOKEN_RE =
  /(https?:\/\/[^\s]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|@[a-zA-Z0-9_.-]+|#[a-zA-Z0-9_]+|\b(?:TX|BOOST|WD|PAY|REF|KORA|SUP)-[A-Za-z0-9_-]+\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|[₦$€£¥]\s?\d[\d,.]*(?:[KMBkmb])?|\b\d[\d,.]*(?:\s?(?:NGN|USD|EUR|GBP|%|s|m|h|d|px|KB|MB|GB|min|hr|days?))?)/g;

export function isProtectedTranslationScope(scope?: string | null): boolean {
  const clean = String(scope || "").trim().toLowerCase();
  if (!clean) return false;
  return PROTECTED_TRANSLATION_SCOPES.has(clean);
}

export function looksLikeProtectedLegalOrFinancialText(text: string): boolean {
  if (!text) return false;
  return LEGAL_OR_STATEMENT_PATTERN.test(text);
}

export interface ProtectedTokenResult {
  maskedText: string;
  tokens: string[];
}

export function protectImmutableTokens(input: string): ProtectedTokenResult {
  const tokens: string[] = [];
  const maskedText = String(input || "").replace(IMMUTABLE_TOKEN_RE, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `[[PAAYH_IMM_${idx}]]`;
  });
  return { maskedText, tokens };
}

export function restoreImmutableTokens(
  translated: string,
  tokens: string[],
  originalFallback: string
): { text: string; integrityOk: boolean } {
  let out = String(translated || "");
  for (let i = 0; i < tokens.length; i++) {
    const marker = `[[PAAYH_IMM_${i}]]`;
    if (!out.includes(marker)) {
      // Fail safe: if a translation provider altered or dropped any numeric figure or reference, return original text.
      return { text: originalFallback, integrityOk: false };
    }
    out = out.split(marker).join(tokens[i]);
  }
  return { text: out, integrityOk: true };
}
