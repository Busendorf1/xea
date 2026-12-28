import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PAAYH_LANGUAGES, type LanguageCode } from "../i18n/languages";
import {
  ENGLISH_DICTIONARY,
  formatUiTemplate,
  translateUiKey,
  type TranslationKey,
} from "../i18n/dictionaries";
import {
  DEEP_MA_BETA_DICTIONARIES,
  DEEP_MA_ENGLISH,
} from "../i18n/deepMonetizeAnalyticsDict";
import { DEEP_MA_EXTRA_DICTIONARIES } from "../i18n/deepMonetizeAnalyticsExtra";
import {
  DEEP_FR_BETA_DICTIONARIES,
  DEEP_FR_ENGLISH,
} from "../i18n/deepFormsReviewDict";
import { DEEP_FR_EXTRA_DICTIONARIES } from "../i18n/deepFormsReviewExtra";
import {
  DEEP_PG_BETA_DICTIONARIES,
  DEEP_PG_ENGLISH,
} from "../i18n/deepPagesDict";
import { DEEP_PG_EXTRA_DICTIONARIES } from "../i18n/deepPagesExtra";

const NON_ENGLISH_CODES: LanguageCode[] = PAAYH_LANGUAGES.map((l) => l.code).filter(
  (c) => c !== "en"
);

function getPlaceholderSet(value: string): string[] {
  const matches = value.match(/\{(\w+)\}/g) || [];
  return [...new Set(matches)].sort();
}

function lookupAcrossPairs(
  beta: Partial<Record<LanguageCode, Record<string, string | undefined>>>,
  extra: Partial<Record<LanguageCode, Record<string, string | undefined>>>,
  lang: LanguageCode,
  key: string
): string | undefined {
  return beta[lang]?.[key] ?? extra[lang]?.[key];
}

describe("Deep Offline i18n Coverage & Safety Guards", () => {
  const packs = [
    {
      name: "deepMonetizeAnalytics",
      english: DEEP_MA_ENGLISH as unknown as Record<string, string>,
      beta: DEEP_MA_BETA_DICTIONARIES as unknown as Partial<
        Record<LanguageCode, Record<string, string | undefined>>
      >,
      extra: DEEP_MA_EXTRA_DICTIONARIES as unknown as Partial<
        Record<LanguageCode, Record<string, string | undefined>>
      >,
    },
    {
      name: "deepFormsReview",
      english: DEEP_FR_ENGLISH as unknown as Record<string, string>,
      beta: DEEP_FR_BETA_DICTIONARIES as unknown as Partial<
        Record<LanguageCode, Record<string, string | undefined>>
      >,
      extra: DEEP_FR_EXTRA_DICTIONARIES as unknown as Partial<
        Record<LanguageCode, Record<string, string | undefined>>
      >,
    },
    {
      name: "deepPages",
      english: DEEP_PG_ENGLISH as unknown as Record<string, string>,
      beta: DEEP_PG_BETA_DICTIONARIES as unknown as Partial<
        Record<LanguageCode, Record<string, string | undefined>>
      >,
      extra: DEEP_PG_EXTRA_DICTIONARIES as unknown as Partial<
        Record<LanguageCode, Record<string, string | undefined>>
      >,
    },
  ];

  it("covers every key in all 3 deep dictionaries across all 22 non-English languages with matching placeholders", () => {
    const missing: string[] = [];
    const placeholderMismatches: string[] = [];

    for (const pack of packs) {
      const keys = Object.keys(pack.english);
      expect(keys.length).toBeGreaterThan(0);

      for (const lang of NON_ENGLISH_CODES) {
        for (const key of keys) {
          const val = lookupAcrossPairs(pack.beta, pack.extra, lang, key);
          if (!val || !val.trim()) {
            missing.push(`${pack.name}:${lang}:${key}`);
            continue;
          }
          const expectedVars = getPlaceholderSet(pack.english[key]);
          const actualVars = getPlaceholderSet(val);
          if (expectedVars.join(",") !== actualVars.join(",")) {
            placeholderMismatches.push(
              `${pack.name}:${lang}:${key} expected=[${expectedVars.join(",")}] got=[${actualVars.join(",")}]`
            );
          }
        }
      }
    }

    expect(missing).toEqual([]);
    expect(placeholderMismatches).toEqual([]);
  });

  it("resolves deep keys through translateUiKey and preserves ENGLISH_DICTIONARY entries", () => {
    for (const pack of packs) {
      for (const key of Object.keys(pack.english)) {
        const typedKey = key as TranslationKey;
        expect(ENGLISH_DICTIONARY[typedKey]).toBe(pack.english[key]);
        expect(translateUiKey("en", typedKey)).toBe(pack.english[key]);
        expect(translateUiKey("de", typedKey).trim().length).toBeGreaterThan(0);
        expect(translateUiKey("ar", typedKey).trim().length).toBeGreaterThan(0);
        expect(translateUiKey("yo", typedKey).trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("never uses 'earned' in unmonetized/projected monetization chart copy", () => {
    const projectedKeys: Array<keyof typeof DEEP_MA_ENGLISH> = [
      "mchart.amtProjTitle",
      "mchart.amtProjEyebrow",
      "mchart.amtProjLabel",
      "mchart.amtProjExplain",
      "mchart.amtProjExplainEmpty",
      "mchart.ifMonetizedBadge",
      "mchart.estRate",
      "mchart.titleProjected",
    ];
    for (const key of projectedKeys) {
      expect(DEEP_MA_ENGLISH[key]).not.toMatch(/\bearned\b/i);
    }
  });

  it("interpolates placeholders safely via formatUiTemplate", () => {
    expect(formatUiTemplate("{count} selected of {max}", { count: 3, max: 5 })).toBe(
      "3 selected of 5"
    );
    expect(formatUiTemplate("Keep {unknown} intact", { count: 1 })).toBe(
      "Keep {unknown} intact"
    );
    expect(formatUiTemplate("₦{amount} ({pct}%)", { amount: 0, pct: 45 })).toBe(
      "₦0 (45%)"
    );
  });

  it("keeps form payload option values English while localizing display labels", () => {
    const helpSrc = fs.readFileSync(
      path.join(process.cwd(), "components/HelpCenter/page.tsx"),
      "utf8"
    );
    expect(helpSrc).toContain("<option key={cat} value={cat}>");
    expect(helpSrc).toContain("categoryLabelMap[cat]");

    const updateDemoSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Update/UpdateDemographicsStep.tsx"),
      "utf8"
    );
    expect(updateDemoSrc).toContain('value: "employed"');
    expect(updateDemoSrc).toContain('t("form.empEmployed"');

    const setupStep1Src = fs.readFileSync(
      path.join(process.cwd(), "app/user/profile-setup/_components/ProfileSetupStep1.tsx"),
      "utf8"
    );
    expect(setupStep1Src).toContain('value: "male"');
    expect(setupStep1Src).toContain('value: "female"');
    expect(setupStep1Src).toContain('value: "employed"');
    expect(setupStep1Src).toContain('translate="no"');
    expect(setupStep1Src).toContain("Paayh is removed from all liability");
  });

  it("keeps Deactivate forfeiture/PIN/deletion prose and MonetizationCharts numeric blocks locked in English", () => {
    const deactSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Deactivate/page.tsx"),
      "utf8"
    );
    expect(deactSrc).toContain("useI18n()");
    expect(deactSrc).toContain('className="notranslate" translate="no" lang="en" dir="ltr"');
    expect(deactSrc).toContain("deactivate-wallet-pin");
    expect(deactSrc).toContain("deactivate-forfeit-confirm");

    const mchartSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Monetize/MonetizationCharts.tsx"),
      "utf8"
    );
    expect(mchartSrc).toContain("useI18n()");
    expect(mchartSrc).toContain('translate="no"');
    expect(mchartSrc).toContain("notranslate");
  });
});
