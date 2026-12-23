"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  LANGUAGE_CHANGED_EVENT,
  getLanguageByCode,
  getSavedLanguageCode,
  saveLanguageCode,
  type LanguageCode,
  type PaayhLanguage,
} from "./languages";
import { translateUiKey, type TranslationKey } from "./dictionaries";

interface I18nContextValue {
  language: LanguageCode;
  languageMeta: PaayhLanguage;
  dir: "ltr" | "rtl";
  setLanguage: (code: LanguageCode) => boolean;
  t: (key: TranslationKey, fallback?: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  language: "en",
  languageMeta: getLanguageByCode("en"),
  dir: "ltr",
  setLanguage: () => false,
  t: (key, fallback) => translateUiKey("en", key, fallback),
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  // Always render "en" on initial SSR pass for hydration parity; sync saved preference on mount.
  const [language, setLanguageState] = useState<LanguageCode>("en");

  useEffect(() => {
    const saved = getSavedLanguageCode();
    const meta = getLanguageByCode(saved);
    setLanguageState(saved);
    try {
      document.documentElement.lang = meta.code;
      document.documentElement.dir = meta.dir;
    } catch {}

    const onChange = (e: Event) => {
      const next = (e as CustomEvent<{ code?: LanguageCode }>)?.detail?.code;
      if (next) {
        setLanguageState(next);
      }
    };
    window.addEventListener(LANGUAGE_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(LANGUAGE_CHANGED_EVENT, onChange);
  }, []);

  const setLanguage = useCallback((code: LanguageCode): boolean => {
    const ok = saveLanguageCode(code);
    if (ok) setLanguageState(code);
    return ok;
  }, []);

  const t = useCallback(
    (key: TranslationKey, fallback?: string) => translateUiKey(language, key, fallback),
    [language]
  );

  const languageMeta = useMemo(() => getLanguageByCode(language), [language]);

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      languageMeta,
      dir: languageMeta.dir,
      setLanguage,
      t,
    }),
    [language, languageMeta, setLanguage, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
