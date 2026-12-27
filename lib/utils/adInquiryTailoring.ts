export interface PollTailorableAd {
  poll_question?: string | null;
  poll_options?: unknown;
  user_poll_vote?: number | null;
}

export type PollInquiryIntent = "pricing" | "timing" | "location" | "preference";

export interface PollInquiryContext {
  intent: PollInquiryIntent;
  question: string;
  selectedOption: string;
  followUpLine: string;
}

const NON_COMMITTAL_OR_NEGATIVE_POLL_OPTION_RE =
  /^(?:no|nope|nah|never|none|none\s+of\s+(?:the\s+)?above|all\s+of\s+(?:the\s+)?above|neither|nothing|n\/?a|idk|skip(?:\s+for\s+now)?|pass|other|others|yes|yeah|yep|yup|sure|yes,?\s+please|true|false|strongly\s+agree|somewhat\s+agree|agree|strongly\s+disagree|somewhat\s+disagree|disagree|neutral|maybe(?:\s+later)?|unsure|undecided|depends|possibly|perhaps|still\s+thinking|not\s+(?:interested|sure|now|right\s+now|really|yet|applicable)|no\s+(?:thanks|preference|budget|need)|never\s+mind|don'?t\s+(?:know|need(?:\s+it)?)|i\s+don'?t\s+know|can'?t\s+afford|prefer\s+not\s+to\s+say|rather\s+not|just\s+(?:looking|browsing|checking)|too\s+(?:expensive|pricey|high|much|far|soon|late|slow)|(?:option|choice)\s*[a-z0-9]+|[a-e0-9])$/i;

const POLL_EXCLUDED_QUESTION_RE =
  /\b(?:hear\s+about|find\s+(?:us|out)|discover|why\b|reason|problem|challenge|frustrat|complain|wrong\s+with|dislike|worst|rate\s+(?:us|our|this|your|the)|rating|ratings|agree|disagree|do\s+you\s+like|how\s+satisfied|how\s+often|have\s+you\s+(?:ever|used|tried|bought)|did\s+you\s+(?:last|buy|use|like|know)|last\s+(?:time|bought|used|purchase)|currently\s+use|which\s+brand|how\s+much\s+time|spend\s+time|favorite\s+colou?r|favourite\s+colou?r)\b/i;

const WRAPPED_URL_PREFIX_RE = /(?:https?:\/\/|www\.)[^\s)\]]/iy;

/**
 * Removes URLs wrapped in balanced parentheses/brackets (e.g. `(https://en.wikipedia.org/wiki/Foo_(bar))`
 * or `[https://example.com/a_[b]]`) in O(n) time without stopping at inner delimiters or backtracking.
 * Also unwraps markdown links `[label](url)` so readable label text is preserved.
 */
function stripWrappedUrls(input: string): string {
  let out = "";
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch === "(" || ch === "[") {
      const closeCh = ch === "(" ? ")" : "]";
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      WRAPPED_URL_PREFIX_RE.lastIndex = j;
      if (WRAPPED_URL_PREFIX_RE.test(input)) {
        let depth = 1;
        let seenWhitespaceAfterUrl = false;
        let valid = true;
        while (j < input.length && depth > 0) {
          const c = input[j];
          if (/\s/.test(c)) {
            seenWhitespaceAfterUrl = true;
          } else if (seenWhitespaceAfterUrl) {
            if (c === closeCh && depth === 1) {
              depth = 0;
              j++;
              break;
            }
            valid = false;
            break;
          } else if (c === ch) {
            depth++;
          } else if (c === closeCh) {
            depth--;
          }
          j++;
        }
        if (valid && depth === 0) {
          if (ch === "(" && out.endsWith("]")) {
            const openBracket = out.lastIndexOf("[");
            if (openBracket >= 0) {
              const label = out.slice(openBracket + 1, -1);
              if (!label.includes("[") && !label.includes("]") && !label.includes("\n")) {
                out = out.slice(0, openBracket) + label;
              }
            }
          }
          out += " ";
          i = j;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }

  return out;
}

/**
 * Produces a concise, readable snippet free of inline URLs, markdown bullets/headings,
 * emphasis markers, empty brackets left after URL removal, outer quotes, and mid-word chopping.
 */
export function buildCleanAdSnippet(
  raw: string | null | undefined,
  maxLen = 70,
  ellipsis: "..." | "…" = "..."
): string {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = stripWrappedUrls(raw.replace(/^[#*\-•]+\s+/gm, ""))
    .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
    .replace(/\(\s*\)|\[\s*\]/g, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();

  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;

  const sliceLimit = Math.max(12, maxLen - ellipsis.length);
  const hardSlice = cleaned.slice(0, sliceLimit);
  const lastSpace = hardSlice.lastIndexOf(" ");
  const boundary =
    lastSpace >= Math.floor(sliceLimit * 0.55) ? hardSlice.slice(0, lastSpace) : hardSlice;
  const trimmed = boundary.replace(/[,;:\-–—\s]+$/g, "").trim();
  return trimmed ? `${trimmed}${ellipsis}` : `${hardSlice.trim()}${ellipsis}`;
}

function parsePollOptionsForInquiry(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return [];
    }
  }
  return list.map((item) => {
    if (typeof item === "string" || typeof item === "number") {
      return buildCleanAdSnippet(String(item), 55);
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const candidate = obj.label ?? obj.text ?? obj.option ?? obj.title ?? obj.value;
      return typeof candidate === "string" || typeof candidate === "number"
        ? buildCleanAdSnippet(String(candidate), 55)
        : "";
    }
    return "";
  });
}

/**
 * Returns a tailored poll follow-up ONLY when the selected option is affirmative/specific
 * and the poll question unmistakably reveals intent (pricing, timing, location, or preference).
 * Returns null otherwise so callers fall back to generic ad-agnostic inquiry copy.
 */
export function resolvePollInquiryContext(
  ad?: PollTailorableAd | null
): PollInquiryContext | null {
  if (!ad || typeof ad.user_poll_vote !== "number" || !Number.isInteger(ad.user_poll_vote)) {
    return null;
  }
  const idx = ad.user_poll_vote;
  if (idx < 0) return null;

  const options = parsePollOptionsForInquiry(ad.poll_options);
  if (options.length < 2 || idx >= options.length) return null;

  const selectedOption = options[idx];
  if (!selectedOption || NON_COMMITTAL_OR_NEGATIVE_POLL_OPTION_RE.test(selectedOption)) {
    return null;
  }

  const question = buildCleanAdSnippet(ad.poll_question, 80);
  if (!question || question.length < 6) return null;

  const qLower = question.toLowerCase();
  if (POLL_EXCLUDED_QUESTION_RE.test(qLower)) {
    return null;
  }

  const isPricing =
    /\b(?:budget|price|pricing|cost|how\s+much|willing\s+to\s+pay|rates?|spend)\b/i.test(qLower);
  if (isPricing) {
    return {
      intent: "pricing",
      question,
      selectedOption,
      followUpLine: `My poll choice: "${selectedOption}" (for "${question}") — please share pricing details.`,
    };
  }

  const isTiming =
    /\b(?:when\s+(?:would|do|should|are|can|will)|schedule|timeframe|timeline|how\s+soon|what\s+time|what\s+day|which\s+day|which\s+month|availability|deadline)\b/i.test(
      qLower
    );
  if (isTiming) {
    return {
      intent: "timing",
      question,
      selectedOption,
      followUpLine: `My poll choice: "${selectedOption}" (for "${question}") — please share timing or availability.`,
    };
  }

  const isLocation =
    /\b(?:city|cities|location|locations|branch|area|state|country|where\s+(?:should|would|do\s+you\s+want|can\s+we|to\s+deliver)|deliver(?:y)?\s+(?:to|area|location))\b/i.test(
      qLower
    );
  if (isLocation) {
    return {
      intent: "location",
      question,
      selectedOption,
      followUpLine: `My poll choice: "${selectedOption}" (for "${question}") — please share details for that location.`,
    };
  }

  const isPreference =
    /\b(?:prefer|preferred|which\s+(?:plan|package|tier|service|option|model|size|colou?r|flavou?r|style|product|one|item|course|design|bundle)|what\s+(?:plan|package|tier|service|model|size|style|bundle)|choose\s+(?:a|your)|pick\s+(?:a|your)|suits?\s+you|fits?\s+you)\b/i.test(
      qLower
    );
  if (isPreference) {
    return {
      intent: "preference",
      question,
      selectedOption,
      followUpLine: `My poll choice: "${selectedOption}" (for "${question}"). Tell me more.`,
    };
  }

  return null;
}
