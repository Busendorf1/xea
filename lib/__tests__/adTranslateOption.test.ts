import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  MAX_AD_TRANSLATE_CHARS,
  buildTranslatableAdPayload,
  classifyTranslateError,
  requestAdTranslation,
  splitTranslatedAdPayload,
} from "@/lib/i18n/adTranslateClient";

describe("On-demand Translate Ad option (web)", () => {
  it("builds translatable payload for standard, product_sales, title-only, and empty ads", () => {
    expect(buildTranslatableAdPayload({ adType: "business", adContent: "   " })).toBeNull();
    expect(
      buildTranslatableAdPayload({ adType: "product_sales", productName: " ", adContent: "" })
    ).toBeNull();

    const std = buildTranslatableAdPayload({
      adType: "business",
      adContent: "  fresh coffee in Lagos! ",
    });
    expect(std).toEqual({
      combinedText: "Fresh coffee in Lagos!",
      hasTitlePrefix: false,
      isTitleOnly: false,
      wasTruncated: false,
    });

    const productBoth = buildTranslatableAdPayload({
      adType: "product_sales",
      productName: "Leather Sneakers",
      adContent: "handmade locally.",
    });
    expect(productBoth).toEqual({
      combinedText: "Leather Sneakers\n\nHandmade locally.",
      hasTitlePrefix: true,
      isTitleOnly: false,
      fallbackTitle: "Leather Sneakers",
      wasTruncated: false,
    });

    const productTitleOnly = buildTranslatableAdPayload({
      adType: "product_sales",
      productName: "Gold Watch",
      adContent: "",
    });
    expect(productTitleOnly).toEqual({
      combinedText: "Gold Watch",
      hasTitlePrefix: false,
      isTitleOnly: true,
      fallbackTitle: "Gold Watch",
      wasTruncated: false,
    });
  });

  it("truncates long ads safely at word boundaries within MAX_AD_TRANSLATE_CHARS", () => {
    const longWords = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const payload = buildTranslatableAdPayload({ adType: "business", adContent: longWords });
    expect(payload).not.toBeNull();
    expect(payload!.wasTruncated).toBe(true);
    expect(payload!.combinedText.length).toBeLessThanOrEqual(MAX_AD_TRANSLATE_CHARS);
    expect(payload!.combinedText.endsWith(" ")).toBe(false);

    const noSpaces = "a".repeat(MAX_AD_TRANSLATE_CHARS + 200);
    const hardTrim = buildTranslatableAdPayload({ adType: "business", adContent: noSpaces });
    expect(hardTrim!.wasTruncated).toBe(true);
    expect(hardTrim!.combinedText.length).toBe(MAX_AD_TRANSLATE_CHARS);
  });

  it("splits translated title/body payloads (blank line or single newline) and omits duplicate fallback title if all newlines vanish", () => {
    expect(
      splitTranslatedAdPayload("Baskets en cuir\n\nFait main localement.", {
        hasTitlePrefix: true,
        isTitleOnly: false,
        fallbackTitle: "Leather Sneakers",
      })
    ).toEqual({ title: "Baskets en cuir", body: "Fait main localement." });

    expect(
      splitTranslatedAdPayload("Baskets en cuir\nFait main localement.\nLivraison rapide.", {
        hasTitlePrefix: true,
        isTitleOnly: false,
        fallbackTitle: "Leather Sneakers",
      })
    ).toEqual({ title: "Baskets en cuir", body: "Fait main localement.\nLivraison rapide." });

    expect(
      splitTranslatedAdPayload("Baskets en cuir fait main localement.", {
        hasTitlePrefix: true,
        isTitleOnly: false,
        fallbackTitle: "Leather Sneakers",
      })
    ).toEqual({ title: undefined, body: "Baskets en cuir fait main localement." });

    expect(
      splitTranslatedAdPayload("Line 1\nLine 2 body", {
        hasTitlePrefix: true,
        isTitleOnly: false,
        fallbackTitle: "Line 1\nLine 2",
      })
    ).toEqual({ title: undefined, body: "Line 1\nLine 2 body" });

    expect(
      splitTranslatedAdPayload("Montre en or", {
        hasTitlePrefix: false,
        isTitleOnly: true,
        fallbackTitle: "Gold Watch",
      })
    ).toEqual({ title: "Montre en or", body: "" });
  });

  it("classifies error responses accurately and never leaks silent failures", () => {
    expect(classifyTranslateError(401, null).message).toBe("Please sign in to translate ads.");
    expect(
      classifyTranslateError(403, { code: "ENGLISH_ONLY_PROTECTED_CONTENT" }).code
    ).toBe("ENGLISH_ONLY_PROTECTED_CONTENT");
    expect(
      classifyTranslateError(429, {
        code: "TRANSLATION_BUDGET_EXCEEDED",
        error: "Daily translation limit reached. Showing original text.",
      }).message
    ).toBe("Daily translation limit reached. Showing original text.");
    expect(
      classifyTranslateError(503, { code: "TRANSLATION_PROVIDER_NOT_CONFIGURED" }).message
    ).toBe("Translation unavailable. Try again later.");
    expect(
      classifyTranslateError(502, { code: "TRANSLATION_PROVIDER_UNAVAILABLE" }).message
    ).toBe("Translation unavailable. Try again later.");
  });

  it("handles 200 ok, integrityFallback, available:false, empty body, and network errors", async () => {
    const okFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          available: true,
          provider: "deepl",
          cached: false,
          integrityFallback: false,
          translatedText: "Bonjour le monde",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const okRes = await requestAdTranslation({
      text: "Hello world",
      targetLang: "fr",
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    expect(okRes).toEqual({
      ok: true,
      translatedText: "Bonjour le monde",
      provider: "deepl",
      cached: false,
      integrityFallback: false,
    });
    const [, reqInit] = okFetch.mock.calls[0];
    expect(JSON.parse(String(reqInit?.body))).toEqual({
      text: "Hello world",
      targetLang: "fr",
      scope: "ad_content",
    });

    const fallbackRes = await requestAdTranslation({
      text: "Pay ₦5,000",
      targetLang: "fr",
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            available: true,
            integrityFallback: true,
            translatedText: "Pay ₦5,000",
          }),
          { status: 200 }
        )
      ) as unknown as typeof fetch,
    });
    expect(fallbackRes.ok).toBe(true);
    if (fallbackRes.ok) {
      expect(fallbackRes.integrityFallback).toBe(true);
    }

    const unavailRes = await requestAdTranslation({
      text: "Hello",
      targetLang: "fr",
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            available: false,
            code: "TRANSLATION_PROVIDER_NOT_CONFIGURED",
            translatedText: "Hello",
          }),
          { status: 503 }
        )
      ) as unknown as typeof fetch,
    });
    expect(unavailRes.ok).toBe(false);
    if (!unavailRes.ok) {
      expect(unavailRes.status).toBe(503);
      expect(unavailRes.code).toBe("TRANSLATION_PROVIDER_NOT_CONFIGURED");
    }

    const emptyRes = await requestAdTranslation({
      text: "Hello",
      targetLang: "fr",
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ available: true, translatedText: "   " }), { status: 200 })
      ) as unknown as typeof fetch,
    });
    expect(emptyRes.ok).toBe(false);

    const netRes = await requestAdTranslation({
      text: "Hello",
      targetLang: "fr",
      fetchImpl: vi.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.status).toBe(0);
    }
  });

  it("wires Translate Ad into AdOptionsMenu across card header, reader modal, media lightbox, and modal stacking/ux guards", () => {
    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    const menuSrc = read("components/ui/AdOptionsMenu.tsx");
    expect(menuSrc).toContain("Translate Ad");
    expect(menuSrc).toContain("Show original text");
    expect(menuSrc).toContain("Translating...");
    expect(menuSrc).toContain("onTranslate");

    const headerSrc = read("components/ui/ad-card/AdCardHeaderAndBody.tsx");
    expect(headerSrc).toContain("onTranslate={onTranslate}");
    expect(headerSrc).toContain("activeTranslation\n        ? activeTranslation.title\n        : ad.product_name");
    expect(headerSrc).toContain("effectiveCanOpenTextReader");

    expect(read("components/ui/AdCardModals.tsx")).toContain("onTranslate={onTranslateAd");
    expect(read("components/ui/ad-card/AdTextReaderModal.tsx")).toContain("onTranslate={onTranslateAd");

    const adCardSrc = read("components/ui/AdCard.tsx");
    expect(adCardSrc).toContain("useAdTranslation");
    expect(adCardSrc).toContain("LanguageSelectionModal");
    expect(adCardSrc).toContain("if (showLanguageModal) return;");
    expect(adCardSrc).toContain("adWordCount={displayedAdWordCount}");

    const hlCardSrc = read("components/ui/HighlightCard.tsx");
    expect(hlCardSrc).toContain("useInlineTranslation");
    expect(hlCardSrc).toContain('scope: "highlight_content"');

    const bmItemSrc = read("components/Feed/BookmarkFeedItem.tsx");
    expect(bmItemSrc).toContain("useInlineTranslation");
    expect(bmItemSrc).toContain('scope: "pitch_message"');
    expect(bmItemSrc).toContain('scope: "bookmark_message"');
    expect(bmItemSrc).toContain("bookmarkTranslation.toggleTranslate()");
    expect(bmItemSrc).toContain("PitchOptionsMenu");
    expect(bmItemSrc).toContain("allowReport={true}");

    const bmNudgeSrc = read("components/Feed/BookmarkNudgeStrip.tsx");
    expect(bmNudgeSrc).toContain("useInlineTranslation");
    expect(bmNudgeSrc).toContain('scope: "bookmark_message"');
    expect(bmNudgeSrc).toContain("reminderTranslation.toggleTranslate()");

    const bmModalSrc = read("components/MyAds/BookmarkReminderModal.tsx");
    expect(bmModalSrc).toContain("useInlineTranslation");
    expect(bmModalSrc).toContain('scope: "bookmark_message"');
    expect(bmModalSrc).toContain("lastMsgTranslation.toggleTranslate()");

    const pitchPageSrc = read("components/PitchRequests/PitchRequestsPage.tsx");
    expect(pitchPageSrc).toContain("useInlineTranslation");
    expect(pitchPageSrc).toContain('scope: "pitch_message"');
    expect(pitchPageSrc).toContain("PitchOptionsMenu");

    const pitchMenuSrc = read("components/ui/PitchOptionsMenu.tsx");
    expect(pitchMenuSrc).toContain("Report Pitch");
    expect(pitchMenuSrc).toContain("Translate Pitch");
    expect(pitchMenuSrc).toContain("/api/campaigns/report");

    const langZ = Number(
      read("components/DashboardClient/LanguageSelectionModal.module.css").match(/z-index:\s*(\d+)/)?.[1]
    );
    const lightboxZ = Number(
      read("components/ui/ad-card/AdCardModals.module.css").match(/\.lightboxOverlay\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1]
    );
    const toastZ = Number(
      read("components/Feed/page.module.css").match(/\.toastHud\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1]
    );
    expect(langZ).toBeGreaterThan(lightboxZ);
    expect(toastZ).toBeGreaterThan(langZ);

    expect(read("components/ui/ad-card/AdOptionsMenu.module.css")).toContain(".dropdownOption:disabled");
  });
});
