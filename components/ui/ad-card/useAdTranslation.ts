"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { LanguageCode } from "@/lib/i18n/languages";
import {
  buildTranslatableAdPayload,
  requestAdTranslation,
  splitTranslatedAdPayload,
} from "@/lib/i18n/adTranslateClient";

export interface ActiveAdTranslation {
  title?: string;
  body: string;
  targetLang: LanguageCode;
  languageName: string;
  isBeta: boolean;
  dir: "ltr" | "rtl";
  wasTruncated: boolean;
}

interface CachedTranslationEntry extends ActiveAdTranslation {
  cacheKey: string;
}

export function useAdTranslation(params: {
  adId: string;
  adType?: string | null;
  productName?: string | null;
  adContent?: string | null;
  title?: string | null;
  isPlainPost?: boolean;
  showToast: (msg: string) => void;
}) {
  const { adId, adType, productName, adContent, title, isPlainPost, showToast } = params;
  const { language, languageMeta } = useI18n();
  const [isTranslating, setIsTranslating] = useState(false);
  const [isShowing, setIsShowing] = useState(false);
  const [showLanguageModal, setShowLanguageModal] = useState(false);
  const [cachedEntry, setCachedEntry] = useState<CachedTranslationEntry | null>(null);
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const payload = useMemo(
    () =>
      buildTranslatableAdPayload({
        adType,
        productName,
        adContent,
        title,
        isPlainPost,
      }),
    [adType, productName, adContent, title, isPlainPost]
  );

  const cacheKey = useMemo(() => {
    if (!payload) return "";
    return `${adId}:${language}:${payload.combinedText}`;
  }, [adId, language, payload]);

  // Reset display state cleanly whenever the ad card is recycled or app language changes.
  useEffect(() => {
    reqIdRef.current += 1;
    setIsTranslating(false);
    setIsShowing(false);
  }, [adId, language, cacheKey]);

  const activeTranslation: ActiveAdTranslation | null = useMemo(() => {
    if (!isShowing || !cachedEntry) return null;
    if (cachedEntry.cacheKey !== cacheKey || cachedEntry.targetLang !== language) return null;
    return cachedEntry;
  }, [isShowing, cachedEntry, cacheKey, language]);

  const handleShowOriginal = useCallback(() => {
    setIsShowing(false);
  }, []);

  const handleTranslateToggle = useCallback(
    async (opts?: { fromLightbox?: boolean }) => {
      if (isTranslating) return;

      if (activeTranslation) {
        setIsShowing(false);
        return;
      }

      if (!payload) {
        showToast("This ad has no text to translate.");
        return;
      }

      if (cachedEntry && cachedEntry.cacheKey === cacheKey && cachedEntry.targetLang === language) {
        setIsShowing(true);
        if (opts?.fromLightbox) {
          showToast(`Translated to ${languageMeta.name}. Close media view to read.`);
        }
        return;
      }

      const myReqId = ++reqIdRef.current;
      const requestedLang = language;
      const requestedLangName = languageMeta.name;
      const requestedDir = languageMeta.dir;
      const requestedIsBeta = languageMeta.status === "beta";
      const requestedCacheKey = cacheKey;

      setIsTranslating(true);
      try {
        const res = await requestAdTranslation({
          text: payload.combinedText,
          targetLang: requestedLang,
        });
        if (!mountedRef.current || reqIdRef.current !== myReqId) return;

        if (!res.ok) {
          if (requestedLang === "en" && res.status === 503) {
            showToast("Choose a language to translate ads.");
            setShowLanguageModal(true);
            return;
          }
          showToast(res.message);
          return;
        }

        if (res.sameLanguage) {
          if (requestedLang === "en") {
            showToast("Already in English. Choose another language to translate ads.");
            setShowLanguageModal(true);
          } else {
            showToast(`This ad is already in ${requestedLangName}.`);
          }
          return;
        }

        if (res.integrityFallback) {
          showToast("Kept original text to protect figures, links, or references.");
          return;
        }

        const split = splitTranslatedAdPayload(res.translatedText, payload);
        const entry: CachedTranslationEntry = {
          cacheKey: requestedCacheKey,
          targetLang: requestedLang,
          languageName: requestedLangName,
          isBeta: requestedIsBeta,
          dir: requestedDir,
          wasTruncated: payload.wasTruncated,
          title: split.title,
          body: split.body,
        };
        setCachedEntry(entry);
        setIsShowing(true);
        if (opts?.fromLightbox) {
          showToast(`Translated to ${requestedLangName}. Close media view to read.`);
        }
      } finally {
        if (mountedRef.current && reqIdRef.current === myReqId) {
          setIsTranslating(false);
        }
      }
    },
    [isTranslating, language, languageMeta, activeTranslation, payload, cachedEntry, cacheKey, showToast]
  );

  const translateLanguageLabel = language !== "en" ? languageMeta.name : undefined;

  return {
    activeTranslation,
    isTranslating,
    isTranslated: Boolean(activeTranslation),
    translateLanguageLabel,
    handleTranslateToggle,
    handleShowOriginal,
    showLanguageModal,
    setShowLanguageModal,
  };
}
