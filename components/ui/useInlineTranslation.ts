"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { LanguageCode } from "@/lib/i18n/languages";
import { requestAdTranslation } from "@/lib/i18n/adTranslateClient";

export interface InlineTranslationState {
  text: string;
  targetLang: LanguageCode;
  languageName: string;
  dir: "ltr" | "rtl";
  isBeta: boolean;
}

/**
 * Lightweight on-demand inline translator for Highlights and Pitch messages.
 * Uses the user's app language setting (`paayh_language`) and server-side auto-detection
 * so non-English content can also translate into English.
 */
export function useInlineTranslation(params: {
  sourceText: string;
  scope:
    | "highlight_content"
    | "pitch_message"
    | "bookmark_message"
    | "notification_content"
    | "advertiser_bio";
}) {
  const { sourceText, scope } = params;
  const { language, languageMeta } = useI18n();
  const cleanSource = useMemo(() => String(sourceText || "").trim(), [sourceText]);
  const cacheKey = `${scope}:${language}:${cleanSource}`;

  const [isTranslating, setIsTranslating] = useState(false);
  const [isShowing, setIsShowing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [cached, setCached] = useState<(InlineTranslationState & { key: string }) | null>(null);
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    reqIdRef.current += 1;
    setIsTranslating(false);
    setIsShowing(false);
    setNotice(null);
  }, [cacheKey]);

  const activeTranslation: InlineTranslationState | null =
    isShowing && cached && cached.key === cacheKey && cached.targetLang === language
      ? {
          text: cached.text,
          targetLang: cached.targetLang,
          languageName: cached.languageName,
          dir: cached.dir,
          isBeta: cached.isBeta,
        }
      : null;

  const toggleTranslate = useCallback(async () => {
    if (isTranslating || !cleanSource) return;
    setNotice(null);

    if (activeTranslation) {
      setIsShowing(false);
      return;
    }

    if (cached && cached.key === cacheKey && cached.targetLang === language) {
      setIsShowing(true);
      return;
    }

    const myReqId = ++reqIdRef.current;
    const requestedLang = language;
    const requestedLangName = languageMeta.name;
    const requestedDir = languageMeta.dir;
    const requestedIsBeta = languageMeta.status === "beta";
    const requestedKey = cacheKey;

    setIsTranslating(true);
    try {
      const res = await requestAdTranslation({
        text: cleanSource,
        targetLang: requestedLang,
        scope,
      });
      if (!mountedRef.current || reqIdRef.current !== myReqId) return;

      if (!res.ok) {
        setNotice(res.message);
        return;
      }
      if (res.sameLanguage) {
        setNotice(`Already in ${requestedLangName}.`);
        return;
      }
      if (res.integrityFallback) {
        setNotice("Kept original text to protect figures, links, or references.");
        return;
      }
      setCached({
        key: requestedKey,
        text: res.translatedText,
        targetLang: requestedLang,
        languageName: requestedLangName,
        dir: requestedDir,
        isBeta: requestedIsBeta,
      });
      setIsShowing(true);
    } finally {
      if (mountedRef.current && reqIdRef.current === myReqId) {
        setIsTranslating(false);
      }
    }
  }, [isTranslating, cleanSource, activeTranslation, cached, cacheKey, language, languageMeta, scope]);

  const buttonLabel = isTranslating
    ? "Translating..."
    : activeTranslation
    ? "Show original"
    : language !== "en"
    ? `Translate (${languageMeta.name})`
    : "Translate";

  return {
    activeTranslation,
    isTranslating,
    notice,
    buttonLabel,
    toggleTranslate,
  };
}
