import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  isProtectedTranslationScope,
  looksLikeProtectedLegalOrFinancialText,
  protectImmutableTokens,
  restoreImmutableTokens,
} from "@/lib/i18n/translationGuards";

export const dynamic = "force-dynamic";

const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days per unique ad/highlight snippet
const SUPPORTED_TARGETS = new Set(["en", "pcm", "yo", "ig", "ha", "fr", "es", "pt", "ar", "sw"]);

const translateSchema = z.object({
  text: z.string().trim().min(1).max(1500),
  targetLang: z.string().trim().min(2).max(10),
  scope: z.string().trim().max(40).default("ad_content"),
});

async function translateViaConfiguredProvider(
  maskedText: string,
  targetLang: string
): Promise<{ provider: string; text: string } | null> {
  // 1. Optional free/self-hosted LibreTranslate (skip pcm since standard LibreTranslate lacks Pidgin)
  const libreUrl = (process.env.LIBRETRANSLATE_URL || "").trim().replace(/\/+$/, "");
  if (libreUrl && targetLang !== "pcm") {
    const res = await fetch(`${libreUrl}/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        q: maskedText,
        source: "en",
        target: targetLang,
        format: "text",
        ...(process.env.LIBRETRANSLATE_API_KEY
          ? { api_key: process.env.LIBRETRANSLATE_API_KEY.trim() }
          : {}),
      }),
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      if (typeof json?.translatedText === "string" && json.translatedText.trim()) {
        return { provider: "libretranslate", text: json.translatedText };
      }
    }
  }

  // 2. Optional Google Cloud Translation API v2
  const googleKey = (process.env.GOOGLE_TRANSLATE_API_KEY || "").trim();
  if (googleKey) {
    const res = await fetch(
      `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(googleKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          q: maskedText,
          source: "en",
          target: targetLang,
          format: "text",
        }),
      }
    );
    if (res.ok) {
      const json = await res.json().catch(() => null);
      const out = json?.data?.translations?.[0]?.translatedText;
      if (typeof out === "string" && out.trim()) {
        return { provider: "google_translate", text: out };
      }
    }
  }

  // 3. Optional DeepL API (Free or Pro)
  const deeplKey = (process.env.DEEPL_API_KEY || "").trim();
  if (deeplKey) {
    const deeplMap: Record<string, string> = {
      fr: "FR",
      es: "ES",
      pt: "PT-BR",
      ar: "AR",
    };
    const deeplTarget = deeplMap[targetLang];
    if (deeplTarget) {
      const baseHost = deeplKey.endsWith(":fx")
        ? "https://api-free.deepl.com"
        : "https://api.deepl.com";
      const res = await fetch(`${baseHost}/v2/translate`, {
        method: "POST",
        headers: {
          Authorization: `DeepL-Auth-Key ${deeplKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text: [maskedText],
          source_lang: "EN",
          target_lang: deeplTarget,
        }),
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        const out = json?.translations?.[0]?.text;
        if (typeof out === "string" && out.trim()) {
          return { provider: "deepl", text: out };
        }
      }
    }
  }

  return null;
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifierPrefix: "translate_post",
      identifier: emailLower,
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const body = await req.json().catch(() => null);
    const parsed = translateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid translation request." },
        { status: 400 }
      );
    }

    const { text, targetLang, scope } = parsed.data;
    const normalizedLang = targetLang.toLowerCase();

    // Enforce English-only legal/policy/financial statement rules
    if (isProtectedTranslationScope(scope) || looksLikeProtectedLegalOrFinancialText(text)) {
      return NextResponse.json(
        {
          error:
            "Terms, policies, legal disclosures, figures, and financial statements always remain in English.",
          code: "ENGLISH_ONLY_PROTECTED_CONTENT",
          translatedText: text,
        },
        { status: 403 }
      );
    }

    if (!SUPPORTED_TARGETS.has(normalizedLang)) {
      return NextResponse.json(
        { error: "Unsupported target language.", translatedText: text },
        { status: 400 }
      );
    }

    if (normalizedLang === "en") {
      return NextResponse.json({
        available: true,
        cached: true,
        provider: "none",
        translatedText: text,
      });
    }

    const hasProvider = Boolean(
      (process.env.LIBRETRANSLATE_URL || "").trim() ||
        (process.env.GOOGLE_TRANSLATE_API_KEY || "").trim() ||
        (process.env.DEEPL_API_KEY || "").trim()
    );

    const contentHash = crypto
      .createHash("sha256")
      .update(`${normalizedLang}:${text}`)
      .digest("hex");
    const cacheKey = `translate:v1:${normalizedLang}:${contentHash}`;

    if (isRedisReady()) {
      const cached = await redisConnection.get(cacheKey).catch(() => null);
      if (cached) {
        return NextResponse.json({
          available: true,
          cached: true,
          provider: "cache",
          translatedText: cached,
        });
      }
    }

    if (!hasProvider) {
      return NextResponse.json(
        {
          available: false,
          code: "TRANSLATION_PROVIDER_NOT_CONFIGURED",
          fallback: "original",
          translatedText: text,
          message:
            "On-demand ad translation provider is not configured. UI languages still switch offline using built-in dictionaries.",
        },
        { status: 503 }
      );
    }

    const { maskedText, tokens } = protectImmutableTokens(text);
    const providerRes = await translateViaConfiguredProvider(maskedText, normalizedLang);
    if (!providerRes) {
      return NextResponse.json(
        {
          available: false,
          code: "TRANSLATION_PROVIDER_UNAVAILABLE",
          fallback: "original",
          translatedText: text,
        },
        { status: 502 }
      );
    }

    const restored = restoreImmutableTokens(providerRes.text, tokens, text);
    if (restored.integrityOk && isRedisReady()) {
      redisConnection.set(cacheKey, restored.text, "EX", CACHE_TTL_SECONDS).catch(() => {});
    }

    return NextResponse.json({
      available: true,
      cached: false,
      provider: providerRes.provider,
      integrityFallback: !restored.integrityOk,
      translatedText: restored.text,
    });
  } catch (err) {
    console.error("POST /api/translate error:", err);
    return NextResponse.json(
      { error: "Translation failed. Showing original text." },
      { status: 500 }
    );
  }
}
