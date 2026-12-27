// 100% CLIENT-SAFE: Shared helpers for on-demand ad card translation via /api/translate.

import type { LanguageCode } from "./languages";

export const MAX_AD_TRANSLATE_CHARS = 1500;

export interface TranslatableAdPayload {
  combinedText: string;
  hasTitlePrefix: boolean;
  isTitleOnly: boolean;
  fallbackTitle?: string;
  wasTruncated: boolean;
}

export interface AdTranslateSuccess {
  ok: true;
  translatedText: string;
  provider?: string;
  cached?: boolean;
  integrityFallback: boolean;
  detectedSourceLang?: string;
  sameLanguage?: boolean;
}

export interface AdTranslateFailure {
  ok: false;
  status: number;
  code?: string;
  message: string;
}

export type AdTranslateResult = AdTranslateSuccess | AdTranslateFailure;

function trimToMaxChars(input: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = input.trim();
  if (clean.length <= maxChars) {
    return { text: clean, truncated: false };
  }
  const sliced = clean.slice(0, maxChars);
  const lastSpace = Math.max(sliced.lastIndexOf(" "), sliced.lastIndexOf("\n"));
  if (lastSpace >= Math.floor(maxChars * 0.5)) {
    return { text: sliced.slice(0, lastSpace).trimEnd(), truncated: true };
  }
  return { text: sliced.trimEnd(), truncated: true };
}

export function buildTranslatableAdPayload(input: {
  adType?: string | null;
  productName?: string | null;
  adContent?: string | null;
  title?: string | null;
  isPlainPost?: boolean;
}): TranslatableAdPayload | null {
  const isProductSales = !input.isPlainPost && input.adType === "product_sales";
  const rawBody = String(input.adContent || "").trim();
  const formattedBody = rawBody ? rawBody.charAt(0).toUpperCase() + rawBody.slice(1) : "";
  const rawTitle = isProductSales
    ? String(input.productName || "").trim()
    : input.isPlainPost
    ? String(input.title || "").trim()
    : "";

  if (rawTitle && formattedBody) {
    const joined = `${rawTitle}\n\n${formattedBody}`;
    const trimmed = trimToMaxChars(joined, MAX_AD_TRANSLATE_CHARS);
    return {
      combinedText: trimmed.text,
      hasTitlePrefix: true,
      isTitleOnly: false,
      fallbackTitle: rawTitle,
      wasTruncated: trimmed.truncated,
    };
  }

  if (formattedBody) {
    const trimmed = trimToMaxChars(formattedBody, MAX_AD_TRANSLATE_CHARS);
    return {
      combinedText: trimmed.text,
      hasTitlePrefix: false,
      isTitleOnly: false,
      wasTruncated: trimmed.truncated,
    };
  }

  if (rawTitle) {
    const trimmed = trimToMaxChars(rawTitle, MAX_AD_TRANSLATE_CHARS);
    return {
      combinedText: trimmed.text,
      hasTitlePrefix: false,
      isTitleOnly: true,
      fallbackTitle: rawTitle,
      wasTruncated: trimmed.truncated,
    };
  }

  return null;
}

export function splitTranslatedAdPayload(
  translatedText: string,
  payload: Pick<TranslatableAdPayload, "hasTitlePrefix" | "isTitleOnly" | "fallbackTitle">
): { title?: string; body: string } {
  const clean = String(translatedText || "").trim();
  if (payload.isTitleOnly) {
    return { title: clean, body: "" };
  }
  if (payload.hasTitlePrefix) {
    const match = clean.match(/\r?\n\s*\r?\n/);
    if (match && typeof match.index === "number") {
      const first = clean.slice(0, match.index).trim();
      const rest = clean.slice(match.index + match[0].length).trim();
      if (first && rest) {
        return { title: first, body: rest };
      }
    }
    const titleIsSingleLine = !payload.fallbackTitle || !/\r?\n/.test(payload.fallbackTitle);
    if (titleIsSingleLine) {
      const singleBreak = clean.match(/\r?\n/);
      if (singleBreak && typeof singleBreak.index === "number") {
        const first = clean.slice(0, singleBreak.index).trim();
        const rest = clean.slice(singleBreak.index + singleBreak[0].length).trim();
        if (first && rest) {
          return { title: first, body: rest };
        }
      }
    }
    return { title: undefined, body: clean };
  }
  return { body: clean };
}

export function classifyTranslateError(
  status: number,
  data: { code?: unknown; error?: unknown; message?: unknown } | null
): AdTranslateFailure {
  const code = typeof data?.code === "string" ? data.code : undefined;
  const serverErr =
    typeof data?.error === "string" && data.error.trim()
      ? data.error.trim()
      : typeof data?.message === "string" && data.message.trim()
      ? data.message.trim()
      : "";

  if (status === 401) {
    return { ok: false, status, code, message: "Please sign in to translate ads." };
  }
  if (status === 403 && code === "ENGLISH_ONLY_PROTECTED_CONTENT") {
    return {
      ok: false,
      status,
      code,
      message:
        serverErr ||
        "Terms, policies, legal disclosures, figures, and financial statements stay in English.",
    };
  }
  if (status === 429) {
    return {
      ok: false,
      status,
      code,
      message: serverErr || "Translation limit reached. Showing original text.",
    };
  }
  if (status === 503 && code === "TRANSLATION_PROVIDER_NOT_CONFIGURED") {
    return {
      ok: false,
      status,
      code,
      message: "Translation unavailable. Try again later.",
    };
  }
  if (status === 502 || code === "TRANSLATION_PROVIDER_UNAVAILABLE") {
    return {
      ok: false,
      status,
      code,
      message: "Translation unavailable. Try again later.",
    };
  }
  return {
    ok: false,
    status,
    code,
    message: serverErr || "Translation unavailable. Try again later.",
  };
}

export async function requestAdTranslation(params: {
  text: string;
  targetLang: LanguageCode;
  sourceLang?: string;
  scope?: string;
  fetchImpl?: typeof fetch;
}): Promise<AdTranslateResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  try {
    const reqBody: Record<string, string> = {
      text: params.text,
      targetLang: params.targetLang,
      scope: params.scope || "ad_content",
    };
    if (params.sourceLang) {
      reqBody.sourceLang = params.sourceLang;
    }
    const res = await fetchFn("/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(reqBody),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return classifyTranslateError(res.status, data);
    }
    if (data?.available === false) {
      return classifyTranslateError(res.status, data);
    }
    const translatedText = typeof data?.translatedText === "string" ? data.translatedText : "";
    if (!translatedText.trim()) {
      return {
        ok: false,
        status: res.status,
        message: "Translation returned empty text. Showing original text.",
      };
    }
    return {
      ok: true,
      translatedText,
      provider: typeof data?.provider === "string" ? data.provider : undefined,
      cached: Boolean(data?.cached),
      integrityFallback: Boolean(data?.integrityFallback),
      ...(typeof data?.detectedSourceLang === "string"
        ? { detectedSourceLang: data.detectedSourceLang }
        : {}),
      ...(typeof data?.sameLanguage === "boolean" ? { sameLanguage: data.sameLanguage } : {}),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      message: "Unable to translate right now. Showing original text.",
    };
  }
}
