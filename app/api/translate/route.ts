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
import { MemoryDailyBudgetTracker } from "@/lib/i18n/translateProviderUtils";

export const dynamic = "force-dynamic";

const DEFAULT_SOURCE_LANG = "auto";
const CACHE_VERSION = "v3";
const GUARD_VERSION = "g2";
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days per unique snippet/provider/guard version
const PROVIDER_TIMEOUT_MS = 4500;
const MAX_IN_FLIGHT_ENTRIES = 500;
const MAX_MEMORY_BUDGET_ENTRIES = 10_000;
const MAX_USER_DAILY_CHARS = 50_000;
const MAX_GLOBAL_DAILY_CHARS = 5_000_000;

const SUPPORTED_TARGETS = new Set([
  "en",
  "pcm",
  "yo",
  "ig",
  "ha",
  "fr",
  "es",
  "pt",
  "ar",
  "sw",
  "de",
  "zh-cn",
  "zh-tw",
  "hi",
  "ja",
  "ko",
  "it",
  "nl",
  "pl",
  "tr",
  "ru",
  "uk",
  "id",
]);

const DEEPL_TARGET_MAP: Record<string, string> = {
  en: "EN-US",
  fr: "FR",
  es: "ES",
  pt: "PT-BR",
  ar: "AR",
  de: "DE",
  "zh-cn": "ZH-HANS",
  "zh-tw": "ZH-HANT",
  hi: "HI",
  ha: "HA",
  ig: "IG",
  sw: "SW",
  ja: "JA",
  ko: "KO",
  it: "IT",
  nl: "NL",
  pl: "PL",
  tr: "TR",
  ru: "RU",
  uk: "UK",
  id: "ID",
};

const DEEPL_SOURCE_MAP: Record<string, string> = {
  en: "EN",
  fr: "FR",
  es: "ES",
  pt: "PT",
  ar: "AR",
  de: "DE",
  "zh-cn": "ZH",
  "zh-tw": "ZH",
  hi: "HI",
  ha: "HA",
  ig: "IG",
  sw: "SW",
  ja: "JA",
  ko: "KO",
  it: "IT",
  nl: "NL",
  pl: "PL",
  tr: "TR",
  ru: "RU",
  uk: "UK",
  id: "ID",
};

type ProviderName = "deepl";

interface TranslationFlightResult {
  provider: ProviderName;
  text: string;
  integrityOk: boolean;
  detectedSourceLang?: string;
}

const inFlightTranslations = new Map<string, Promise<TranslationFlightResult | null>>();
const memoryDailyBudgetTracker = new MemoryDailyBudgetTracker(
  MAX_MEMORY_BUDGET_ENTRIES,
  MAX_USER_DAILY_CHARS,
  MAX_GLOBAL_DAILY_CHARS
);

const ATOMIC_BUDGET_LUA = `
local userCur = tonumber(redis.call('GET', KEYS[1]) or '0')
local globalCur = tonumber(redis.call('GET', KEYS[2]) or '0')
local add = tonumber(ARGV[1])
local userLim = tonumber(ARGV[2])
local globalLim = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
if userCur + add > userLim then return {0, 'user', userCur} end
if globalCur + add > globalLim then return {0, 'global', globalCur} end
local nextUser = redis.call('INCRBY', KEYS[1], add)
if nextUser == add or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
end
local nextGlobal = redis.call('INCRBY', KEYS[2], add)
if nextGlobal == add or redis.call('TTL', KEYS[2]) < 0 then
  redis.call('EXPIRE', KEYS[2], ttl)
end
return {1, 'ok', nextUser}
`;

const ATOMIC_BUDGET_REFUND_LUA = `
local function subKey(key, sub, fallbackTtl)
  local cur = tonumber(redis.call('GET', key) or '0')
  if cur <= 0 then return end
  local nextVal = cur - sub
  if nextVal <= 0 then
    redis.call('DEL', key)
  else
    local ttl = redis.call('TTL', key)
    if ttl < 0 then ttl = fallbackTtl end
    redis.call('SET', key, tostring(nextVal), 'EX', ttl)
  end
end
local sub = tonumber(ARGV[1])
local fallbackTtl = tonumber(ARGV[2])
subKey(KEYS[1], sub, fallbackTtl)
subKey(KEYS[2], sub, fallbackTtl)
return 1
`;

const translateSchema = z.object({
  text: z.string().trim().min(1).max(1500),
  targetLang: z.string().trim().min(2).max(10),
  sourceLang: z.string().trim().min(2).max(10).optional(),
  scope: z.string().trim().max(40).default("ad_content"),
});

function getUtcDayAndSecondsRemaining(): { day: string; secondsRemaining: number } {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0
  );
  const secondsRemaining = Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
  return { day, secondsRemaining };
}

function consumeInMemoryDailyBudget(
  emailLower: string,
  chars: number,
  day: string,
  secondsRemaining: number
): { allowed: boolean; scope?: "user" | "global"; retryAfter: number } {
  return memoryDailyBudgetTracker.consume(emailLower, chars, day, secondsRemaining);
}

function refundInMemoryDailyBudget(emailLower: string, chars: number, day: string): void {
  memoryDailyBudgetTracker.refund(emailLower, chars, day);
}

interface BudgetConsumptionResult {
  allowed: boolean;
  scope?: "user" | "global";
  retryAfter: number;
  day: string;
  backend: "redis" | "memory";
}

async function consumeDailyCharBudget(
  emailLower: string,
  chars: number
): Promise<BudgetConsumptionResult> {
  const { day, secondsRemaining } = getUtcDayAndSecondsRemaining();
  const userHash = crypto.createHash("sha256").update(emailLower).digest("hex").slice(0, 24);
  const userKey = `translate:budget:user:${day}:${userHash}`;
  const globalKey = `translate:budget:global:${day}`;

  if (isRedisReady()) {
    const evalFn = (redisConnection as { eval?: (...args: unknown[]) => Promise<unknown> })?.eval;
    if (typeof evalFn === "function") {
      try {
        const res = await evalFn.call(
          redisConnection,
          ATOMIC_BUDGET_LUA,
          2,
          userKey,
          globalKey,
          String(chars),
          String(MAX_USER_DAILY_CHARS),
          String(MAX_GLOBAL_DAILY_CHARS),
          String(secondsRemaining + 60)
        );
        if (Array.isArray(res) && res.length >= 2) {
          const ok = Number(res[0]) === 1;
          if (ok) {
            return { allowed: true, retryAfter: secondsRemaining, day, backend: "redis" };
          }
          const scope = res[1] === "global" ? "global" : "user";
          return { allowed: false, scope, retryAfter: secondsRemaining, day, backend: "redis" };
        }
      } catch (err) {
        console.warn("translate budget redis eval fallback:", err instanceof Error ? err.message : "unknown");
      }
    }
  }

  return {
    ...consumeInMemoryDailyBudget(emailLower, chars, day, secondsRemaining),
    day,
    backend: "memory",
  };
}

async function refundDailyCharBudget(
  emailLower: string,
  chars: number,
  budget: BudgetConsumptionResult
): Promise<void> {
  if (budget.backend === "memory") {
    refundInMemoryDailyBudget(emailLower, chars, budget.day);
    return;
  }
  const userHash = crypto.createHash("sha256").update(emailLower).digest("hex").slice(0, 24);
  const userKey = `translate:budget:user:${budget.day}:${userHash}`;
  const globalKey = `translate:budget:global:${budget.day}`;
  const evalFn = (redisConnection as { eval?: (...args: unknown[]) => Promise<unknown> })?.eval;
  if (typeof evalFn !== "function") return;
  try {
    await evalFn.call(
      redisConnection,
      ATOMIC_BUDGET_REFUND_LUA,
      2,
      userKey,
      globalKey,
      String(chars),
      String(budget.retryAfter + 60)
    );
  } catch (err) {
    console.warn("translate budget refund failed:", err instanceof Error ? err.message : "unknown");
  }
}

function buildCacheKey(
  sourceLang: string,
  targetLang: string,
  provider: ProviderName,
  contentHash: string
): string {
  return `translate:${CACHE_VERSION}:${GUARD_VERSION}:${sourceLang}:${targetLang}:${provider}:${contentHash}`;
}

function normalizeBaseLangCode(code?: string | null): string {
  const lower = String(code || "").trim().toLowerCase();
  if (lower === "zh-hans" || lower === "zh-cn") return "zh-cn";
  if (lower === "zh-hant" || lower === "zh-tw") return "zh-tw";
  return lower.split(/[-_]/)[0];
}

interface ProviderConfig {
  deeplKey: string;
}

function readProviderConfig(): ProviderConfig {
  return {
    deeplKey: (process.env.DEEPL_API_KEY || "").trim(),
  };
}

function getEligibleProviders(
  config: ProviderConfig,
  sourceLang: string,
  targetLang: string
): ProviderName[] {
  if (
    config.deeplKey &&
    DEEPL_TARGET_MAP[targetLang] &&
    (sourceLang === "auto" || Boolean(DEEPL_SOURCE_MAP[sourceLang]))
  ) {
    return ["deepl"];
  }
  return [];
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = PROVIDER_TIMEOUT_MS
): Promise<{ ok: boolean; json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      void res.body?.cancel?.().catch(() => {});
      return { ok: false, json: null };
    }
    const json = await res.json().catch(() => null);
    return { ok: true, json };
  } finally {
    clearTimeout(timer);
  }
}

async function translateViaConfiguredProvider(
  config: ProviderConfig,
  maskedText: string,
  sourceLang: string,
  targetLang: string
): Promise<{ provider: ProviderName; text: string; detectedSourceLang?: string } | null> {
  if (!config.deeplKey) return null;
  const deeplTarget = DEEPL_TARGET_MAP[targetLang];
  const deeplSource = sourceLang === "auto" ? undefined : DEEPL_SOURCE_MAP[sourceLang];
  if (!deeplTarget || (sourceLang !== "auto" && !deeplSource)) return null;

  try {
    const baseHost = config.deeplKey.endsWith(":fx")
      ? "https://api-free.deepl.com"
      : "https://api.deepl.com";
    const deeplBody: Record<string, unknown> = {
      text: [maskedText],
      target_lang: deeplTarget,
    };
    if (deeplSource) {
      deeplBody.source_lang = deeplSource;
    }
    const { ok, json } = await fetchJsonWithTimeout(`${baseHost}/v2/translate`, {
      method: "POST",
      headers: {
        Authorization: `DeepL-Auth-Key ${config.deeplKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(deeplBody),
    });
    const firstTranslation = (
      json as {
        translations?: Array<{ text?: unknown; detected_source_language?: unknown }>;
      } | null
    )?.translations?.[0];
    const out = firstTranslation?.text;
    const detectedSourceLang =
      typeof firstTranslation?.detected_source_language === "string"
        ? firstTranslation.detected_source_language.trim().toLowerCase()
        : undefined;
    if (ok && typeof out === "string" && out.trim()) {
      return { provider: "deepl", text: out, detectedSourceLang };
    }
  } catch (err) {
    console.warn("DeepL request failed:", err instanceof Error ? err.name : "error");
  }

  return null;
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Generous CGNAT-safe per-IP shield against multi-account cost-burn floods
    const ipRl = await checkRateLimit(req, {
      limit: 120,
      windowSeconds: 60,
      identifierPrefix: "translate_post_ip",
    });
    if (!ipRl.allowed && ipRl.response) {
      return ipRl.response;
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

    const { text, targetLang, sourceLang, scope } = parsed.data;
    const normalizedLang = targetLang.toLowerCase();
    const normalizedSource = sourceLang ? sourceLang.toLowerCase() : DEFAULT_SOURCE_LANG;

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

    if (normalizedSource !== "auto" && !SUPPORTED_TARGETS.has(normalizedSource)) {
      return NextResponse.json(
        { error: "Unsupported source language.", translatedText: text },
        { status: 400 }
      );
    }

    if (normalizedSource !== "auto" && normalizedSource === normalizedLang) {
      return NextResponse.json({
        available: true,
        cached: true,
        provider: "none",
        detectedSourceLang: normalizedSource,
        sameLanguage: true,
        translatedText: text,
      });
    }

    const providerConfig = readProviderConfig();
    const hasProvider = Boolean(providerConfig.deeplKey);
    const eligibleProviders = getEligibleProviders(
      providerConfig,
      normalizedSource,
      normalizedLang
    );

    const contentHash = crypto
      .createHash("sha256")
      .update(`${normalizedSource}:${normalizedLang}:${text}`)
      .digest("hex");

    if (isRedisReady() && eligibleProviders.length > 0) {
      for (const provider of eligibleProviders) {
        const cacheKey = buildCacheKey(normalizedSource, normalizedLang, provider, contentHash);
        const cached = await redisConnection.get(cacheKey).catch(() => null);
        if (cached) {
          return NextResponse.json({
            available: true,
            cached: true,
            provider: "cache",
            sameLanguage: cached.trim() === text.trim(),
            translatedText: cached,
          });
        }
      }
    }

    if (!hasProvider) {
      return NextResponse.json(
        {
          available: false,
          code: "TRANSLATION_PROVIDER_NOT_CONFIGURED",
          fallback: "original",
          translatedText: text,
          message: "Translation unavailable. Try again later.",
        },
        { status: 503 }
      );
    }

    if (eligibleProviders.length === 0) {
      return NextResponse.json(
        {
          available: false,
          code: "TRANSLATION_PROVIDER_UNAVAILABLE",
          fallback: "original",
          translatedText: text,
          message: "Translation unavailable. Try again later.",
        },
        { status: 502 }
      );
    }

    const flightKey = `${CACHE_VERSION}:${GUARD_VERSION}:${normalizedSource}:${normalizedLang}:${eligibleProviders.join("+")}:${contentHash}`;

    const runTranslation = async (): Promise<TranslationFlightResult | null> => {
      const { maskedText, tokens } = protectImmutableTokens(text);
      const providerRes = await translateViaConfiguredProvider(
        providerConfig,
        maskedText,
        normalizedSource,
        normalizedLang
      );
      if (!providerRes) {
        return null;
      }

      const restored = restoreImmutableTokens(providerRes.text, tokens, text);
      if (restored.integrityOk && isRedisReady()) {
        const cacheKey = buildCacheKey(
          normalizedSource,
          normalizedLang,
          providerRes.provider,
          contentHash
        );
        redisConnection.set(cacheKey, restored.text, "EX", CACHE_TTL_SECONDS).catch(() => {});
      }
      return {
        provider: providerRes.provider,
        text: restored.text,
        integrityOk: restored.integrityOk,
        detectedSourceLang: providerRes.detectedSourceLang,
      };
    };

    let flight = inFlightTranslations.get(flightKey);
    if (!flight) {
      const budget = await consumeDailyCharBudget(emailLower, text.length);
      if (!budget.allowed) {
        return NextResponse.json(
          {
            error:
              budget.scope === "global"
                ? "Daily translation capacity has been reached. Showing original text."
                : "Daily translation limit reached. Showing original text.",
            code: "TRANSLATION_BUDGET_EXCEEDED",
            fallback: "original",
            translatedText: text,
            retryAfter: budget.retryAfter,
          },
          {
            status: 429,
            headers: { "Retry-After": String(budget.retryAfter) },
          }
        );
      }

      // Re-check synchronously after the async budget check so concurrent identical misses coalesce
      flight = inFlightTranslations.get(flightKey);
      if (flight) {
        // Race loser joined an already-started flight; refund its debit so only the leader pays
        void refundDailyCharBudget(emailLower, text.length, budget);
      } else {
        const created = runTranslation();
        if (inFlightTranslations.size < MAX_IN_FLIGHT_ENTRIES) {
          flight = created.finally(() => {
            inFlightTranslations.delete(flightKey);
          });
          inFlightTranslations.set(flightKey, flight);
        } else {
          flight = created;
        }
      }
    }

    const result = await flight;
    if (!result) {
      return NextResponse.json(
        {
          available: false,
          code: "TRANSLATION_PROVIDER_UNAVAILABLE",
          fallback: "original",
          translatedText: text,
          message: "Translation unavailable. Try again later.",
        },
        { status: 502 }
      );
    }

    const sameLanguage = Boolean(
      (result.detectedSourceLang &&
        normalizeBaseLangCode(result.detectedSourceLang) ===
          normalizeBaseLangCode(normalizedLang)) ||
        (result.integrityOk && result.text.trim() === text.trim())
    );

    return NextResponse.json({
      available: true,
      cached: false,
      provider: result.provider,
      integrityFallback: !result.integrityOk,
      ...(result.detectedSourceLang ? { detectedSourceLang: result.detectedSourceLang } : {}),
      sameLanguage,
      translatedText: result.text,
    });
  } catch (err) {
    console.error("POST /api/translate error:", err);
    return NextResponse.json(
      { error: "Translation unavailable. Try again later." },
      { status: 500 }
    );
  }
}
