import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  isProtectedTranslationScope,
  looksLikeProtectedLegalOrFinancialText,
  protectImmutableTokens,
  restoreImmutableTokens,
} from "@/lib/i18n/translationGuards";
import { ENGLISH_DICTIONARY, translateUiKey } from "@/lib/i18n/dictionaries";
import { PAAYH_LANGUAGES, isSelectableLanguageStatus } from "@/lib/i18n/languages";

describe("Hybrid i18n dictionaries, English-only safeguards & /api/translate", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.LIBRETRANSLATE_URL;
    delete process.env.LIBRETRANSLATE_API_KEY;
    delete process.env.GOOGLE_TRANSLATE_API_KEY;
    delete process.env.DEEPL_API_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it("blocks protected legal/financial scopes and text patterns", () => {
    for (const scope of ["terms", "privacy", "policy", "cookies", "guidelines", "statement", "receipt", "wallet_pin"]) {
      expect(isProtectedTranslationScope(scope)).toBe(true);
    }
    expect(isProtectedTranslationScope("ad_content")).toBe(false);
    expect(isProtectedTranslationScope("highlight_content")).toBe(false);

    expect(looksLikeProtectedLegalOrFinancialText("By using Paayh you accept our Terms of Service.")).toBe(true);
    expect(looksLikeProtectedLegalOrFinancialText("Transaction Receipt TX-123 Available Balance")).toBe(true);
    expect(looksLikeProtectedLegalOrFinancialText("Nigeria Data Protection Act compliance")).toBe(true);
    expect(looksLikeProtectedLegalOrFinancialText("Check out our new leather sneakers on sale!")).toBe(false);
  });

  it("masks and restores immutable figures, currency, refs, URLs, emails, and fails safe on corruption", () => {
    const sample =
      "Save 15% today! Pay ₦12,500.50 or $9.99 with ref TX-abc_99 via https://paayh.com/shop email hi@paayh.com @paayh #promo";
    const { maskedText, tokens } = protectImmutableTokens(sample);
    expect(maskedText).not.toContain("₦12,500.50");
    expect(maskedText).not.toContain("$9.99");
    expect(maskedText).not.toContain("TX-abc_99");
    expect(maskedText).not.toContain("https://paayh.com/shop");
    expect(maskedText).not.toContain("hi@paayh.com");
    expect(maskedText).not.toContain("@paayh");
    expect(maskedText).not.toContain("#promo");
    expect(maskedText).not.toContain("15%");
    expect(tokens.length).toBeGreaterThanOrEqual(8);

    const restored = restoreImmutableTokens(maskedText, tokens, sample);
    expect(restored.integrityOk).toBe(true);
    expect(restored.text).toBe(sample);

    // Corrupted marker must fail safe to original English text
    const corrupted = maskedText.replace("[[PAAYH_IMM_0]]", "999");
    const safeFallback = restoreImmutableTokens(corrupted, tokens, sample);
    expect(safeFallback.integrityOk).toBe(false);
    expect(safeFallback.text).toBe(sample);
  });

  it("keeps Terms and Privacy explicitly English across all beta languages and supports fallback", () => {
    expect(isSelectableLanguageStatus("available")).toBe(true);
    expect(isSelectableLanguageStatus("beta")).toBe(true);
    expect(isSelectableLanguageStatus("coming_soon")).toBe(false);

    for (const lang of PAAYH_LANGUAGES) {
      expect(translateUiKey(lang.code, "nav.terms")).toBe("Terms (EN)");
      expect(translateUiKey(lang.code, "nav.privacy")).toBe("Privacy (EN)");
      // English-only safeguard notice stays strictly English in all languages
      expect(translateUiKey(lang.code, "language.englishNotice")).toBe(
        ENGLISH_DICTIONARY["language.englishNotice"]
      );
    }

    expect(translateUiKey("fr", "nav.home")).toBe("Accueil");
    expect(translateUiKey("ar", "nav.language")).toBe("اللغة");
    expect(translateUiKey("yo", "nav.logout")).toBe("Jáde");
    expect(translateUiKey("de", "nav.home")).toBe("Startseite");
    expect(translateUiKey("zh-CN", "nav.home")).toBe("首页");
    expect(translateUiKey("hi", "nav.home")).toBe("होम");
  });

  it("locks web legal, financial statement, receipt, wallet, and numeric chart sections with translate='no' and notranslate", () => {
    const files = [
      "components/Terms/page.tsx",
      "components/Policy/page.tsx",
      "components/Cookies/page.tsx",
      "components/AdvertiserGuidelines/page.tsx",
      "components/Statement/page.tsx",
      "components/Receipt/TransactionReceiptModal.tsx",
      "components/DashboardClient/DashboardWalletCard.tsx",
      "components/DashboardClient/SessionHistoryPanel.tsx",
      "components/Monetize/MonetizationCharts.tsx",
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, rel).toContain('translate="no"');
      expect(src, rel).toContain("notranslate");
    }
  });

  it("protects portaled root elements directly inside createPortal across financial, auth, session, and UI chrome modals", () => {
    const strictPortalFiles: Array<{ file: string; snippet: string }> = [
      { file: "components/DashboardClient/DashboardWalletCard.tsx", snippet: 'createPortal(\n            <div className="notranslate" translate="no" lang="en" dir="ltr">' },
      { file: "components/DashboardClient/DashboardModalsPortal.tsx", snippet: 'createPortal(\n    <div className="notranslate" translate="no" lang="en" dir="ltr">' },
      { file: "components/DashboardClient/ActiveSessionsModal.tsx", snippet: 'className={`${styles.backdrop} notranslate`}\n      translate="no"\n      lang="en"\n      dir="ltr"' },
      { file: "components/DashboardClient/LanguageSelectionModal.tsx", snippet: 'className={`${styles.backdrop} notranslate`}\n      translate="no"\n      lang="en"\n      dir="ltr"' },
      { file: "components/AgentSystem/AgentProfileStats.tsx", snippet: 'createPortal(\n          <div className="notranslate" translate="no" lang="en" dir="ltr">' },
      { file: "components/AgentSystem/BecomeAgentPage.tsx", snippet: 'createPortal(\n          <div className="notranslate" translate="no" lang="en" dir="ltr">' },
      { file: "components/ui/SignInModal/SignInModal.tsx", snippet: 'className={`${styles.backdrop} notranslate`}\n          translate="no"\n          lang="en"\n          dir="ltr"' },
      { file: "components/FrontText/page.tsx", snippet: 'className={`${styles.modalOverlay} notranslate`}\n      translate="no"\n      lang="en"\n      dir="ltr"' },
      { file: "components/MyAds/MultimediaLightbox.tsx", snippet: 'className={`${styles.lightboxOverlay} notranslate' },
      { file: "components/ui/AdOptionsMenu.tsx", snippet: 'className={`${styles.adCardDropdown} notranslate`}\n            translate="no"\n            lang="en"\n            dir="ltr"' },
      { file: "components/ui/AdOptionsMenu.tsx", snippet: 'className={`${styles.reportOverlay} notranslate`}\n            translate="no"\n            lang="en"\n            dir="ltr"' },
    ];
    for (const { file, snippet } of strictPortalFiles) {
      const normalized = fs.readFileSync(path.join(process.cwd(), file), "utf8").replace(/\r\n/g, "\n");
      expect(normalized, file).toContain(snippet);
      expect(normalized, file).toContain('translate="no"');
      expect(normalized, file).toContain('lang="en"');
      expect(normalized, file).toContain('dir="ltr"');
      expect(normalized, file).toContain("notranslate");
    }

    // Content portals must lock root/chrome without forcing lang="en" on arbitrary user copy
    const contentPortalFiles = [
      "components/ui/ad-card/AdTextReaderModal.tsx",
      "components/ui/AdCardModals.tsx",
      "components/ui/AdvertiserHoverCard.tsx",
      "components/ui/HighlightCard.tsx",
    ];
    for (const rel of contentPortalFiles) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, rel).toContain('translate="no"');
      expect(src, rel).toContain("notranslate");
    }
  });

  it("POST /api/translate enforces 403 on legal/financial content and 503 when unconfigured", async () => {
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: vi.fn(() => false),
    }));

    const { POST } = await import("@/app/api/translate/route");

    const blockedScopeReq = new NextRequest("http://localhost/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Welcome to our store!",
        targetLang: "fr",
        scope: "terms",
      }),
    });
    const blockedScopeRes = await POST(blockedScopeReq);
    expect(blockedScopeRes.status).toBe(403);
    const blockedScopeJson = await blockedScopeRes.json();
    expect(blockedScopeJson.code).toBe("ENGLISH_ONLY_PROTECTED_CONTENT");

    const blockedTextReq = new NextRequest("http://localhost/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Your Available Balance is ready for withdrawal.",
        targetLang: "fr",
        scope: "ad_content",
      }),
    });
    const blockedTextRes = await POST(blockedTextReq);
    expect(blockedTextRes.status).toBe(403);

    const unconfiguredReq = new NextRequest("http://localhost/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Fresh sneakers for ₦15,000 today!",
        targetLang: "fr",
        scope: "ad_content",
      }),
    });
    const unconfiguredRes = await POST(unconfiguredReq);
    expect(unconfiguredRes.status).toBe(503);
    const unconfiguredJson = await unconfiguredRes.json();
    expect(unconfiguredJson.code).toBe("TRANSLATION_PROVIDER_NOT_CONFIGURED");
    expect(unconfiguredJson.message).toBe("Translation unavailable. Try again later.");
    expect(unconfiguredJson.translatedText).toBe("Fresh sneakers for ₦15,000 today!");
  });

  it("POST /api/translate preserves figures via DeepL, caches in Redis, and rejects unsupported pcm gracefully", async () => {
    process.env.DEEPL_API_KEY = "test-key:fx";
    const redisSet = vi.fn(async () => "OK");
    const redisGet = vi.fn(async () => null);
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: redisGet, set: redisSet },
      isRedisReady: vi.fn(() => true),
    }));

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || "{}"));
      expect(parsed.text[0]).not.toContain("₦15,000");
      return new Response(
        JSON.stringify({
          translations: [
            {
              text: parsed.text[0].replace("Fresh sneakers for", "Baskets neuves pour"),
              detected_source_language: "EN",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { POST } = await import("@/app/api/translate/route");

    const okReq = new NextRequest("http://localhost/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Fresh sneakers for ₦15,000!",
        targetLang: "fr",
        scope: "ad_content",
      }),
    });
    const okRes = await POST(okReq);
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.provider).toBe("deepl");
    expect(okJson.integrityFallback).toBe(false);
    expect(okJson.translatedText).toBe("Baskets neuves pour ₦15,000!");
    expect(redisSet).toHaveBeenCalledTimes(1);

    // Unsupported pcm with DeepL-only fails cleanly with short friendly copy
    const pcmReq = new NextRequest("http://localhost/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Fresh sneakers for ₦15,000!",
        targetLang: "pcm",
        scope: "ad_content",
      }),
    });
    const pcmRes = await POST(pcmReq);
    expect(pcmRes.status).toBe(502);
    const pcmJson = await pcmRes.json();
    expect(pcmJson.message).toBe("Translation unavailable. Try again later.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
