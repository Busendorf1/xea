"use client";

import React, { useEffect, useState } from "react";
import { ArrowLeft, Check, Globe, Lock } from "lucide-react";
import {
  PAAYH_LANGUAGES,
  isSelectableLanguageStatus,
  type LanguageCode,
} from "@/lib/i18n/languages";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./LanguageSelectionPage.module.css";

interface LanguageSelectionPageProps {
  onBackToFeed?: () => void;
}

export default function LanguageSelectionPage({ onBackToFeed }: LanguageSelectionPageProps) {
  const { language, setLanguage, t } = useI18n();
  const [requestedCodes, setRequestedCodes] = useState<Set<string>>(() => new Set());
  const [submittingCode, setSubmittingCode] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/language-request", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (Array.isArray(json?.requestedCodes) && json.requestedCodes.length > 0) {
          setRequestedCodes(new Set(json.requestedCodes));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const handleRequestLanguage = async (code: LanguageCode, name: string) => {
    setSubmittingCode(code);
    setFeedback(null);

    try {
      const res = await fetch("/api/language-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ languageCode: code }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        setRequestedCodes((prev) => new Set([...prev, code]));
        setFeedback(
          json.alreadyRequested
            ? `Your request for ${name} is already counted.`
            : `Requested ${name}. Thank you. Our team tracks counts per language.`
        );
      } else {
        setFeedback(json?.error || `Could not submit request for ${name}. Please try again.`);
      }
    } catch {
      setFeedback(`Network error. Could not submit request for ${name}. Please try again.`);
    } finally {
      setSubmittingCode(null);
    }
  };

  const handleUndoLanguageRequest = async (code: LanguageCode, name: string) => {
    setSubmittingCode(code);
    setFeedback(null);

    try {
      const res = await fetch(`/api/language-request?languageCode=${encodeURIComponent(code)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        setRequestedCodes((prev) => {
          const next = new Set(prev);
          next.delete(code);
          return next;
        });
        setFeedback(`Removed your request for ${name}.`);
      } else {
        setFeedback(json?.error || `Could not undo request for ${name}. Please try again.`);
      }
    } catch {
      setFeedback(`Network error. Could not undo request for ${name}. Please try again.`);
    } finally {
      setSubmittingCode(null);
    }
  };

  return (
    <section className={styles.page} aria-labelledby="language-page-title">
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <Globe size={22} strokeWidth={2} className={styles.titleIcon} />
          <div>
            <h1 id="language-page-title" className={styles.title}>
              {t("language.title")}
            </h1>
            <p className={styles.subtitle}>{t("language.subtitle")}</p>
          </div>
        </div>
        {onBackToFeed && (
          <button type="button" className={styles.backBtn} onClick={onBackToFeed}>
            <ArrowLeft size={14} />
            <span>Back to Feed</span>
          </button>
        )}
      </header>

      <div className={styles.safeguardBox} translate="no" lang="en" dir="ltr">
        <Lock size={14} className={styles.safeguardIcon} />
        <div>
          <strong>English-Only Safeguard:</strong> {t("language.englishNotice")}
        </div>
      </div>

      {feedback && (
        <div className={styles.safeguardBox} role="status">
          <span>{feedback}</span>
        </div>
      )}

      <div className={styles.list}>
        {PAAYH_LANGUAGES.map((lang) => {
          const canSelect = isSelectableLanguageStatus(lang.status);
          const isSelected = language === lang.code;
          const isInterested = requestedCodes.has(lang.code);
          const isBusy = submittingCode === lang.code;

          if (canSelect) {
            return (
              <button
                key={lang.code}
                type="button"
                className={styles.langRow}
                onClick={() => setLanguage(lang.code)}
              >
                <div className={styles.langMeta}>
                  <div className={styles.langName}>
                    {lang.name}{" "}
                    {lang.nativeName !== lang.name ? `(${lang.nativeName})` : ""}
                  </div>
                  <div className={styles.langSub}>
                    {lang.regionLabel} ·{" "}
                    {lang.status === "available"
                      ? "Primary language"
                      : "Offline UI dictionary"}
                  </div>
                </div>
                <div className={styles.badgeGroup}>
                  {lang.status === "beta" && (
                    <span className={styles.neutralBadge}>{t("language.beta")}</span>
                  )}
                  {isSelected && (
                    <span className={styles.activeBadge}>
                      <Check size={12} />
                      <span>{t("language.active")}</span>
                    </span>
                  )}
                </div>
              </button>
            );
          }

          return (
            <div key={lang.code} className={`${styles.langRow} ${styles.langRowSoon}`}>
              <div className={styles.langMeta}>
                <div className={styles.langName}>
                  {lang.name} · {lang.nativeName}
                </div>
                <div className={styles.langSub}>
                  {lang.regionLabel}
                  {lang.dir === "rtl" ? " · Right-to-left" : ""}
                </div>
              </div>
              <div className={styles.badgeGroup}>
                <span className={styles.neutralBadge}>{t("language.comingSoon")}</span>
                <button
                  type="button"
                  disabled={isBusy}
                  aria-label={isInterested ? `Undo request for ${lang.name}` : `Request ${lang.name}`}
                  className={`${styles.interestBtn} ${isInterested ? styles.interestBtnSaved : ""}`}
                  onClick={() =>
                    void (isInterested
                      ? handleUndoLanguageRequest(lang.code, lang.name)
                      : handleRequestLanguage(lang.code, lang.name))
                  }
                >
                  {isBusy
                    ? isInterested
                      ? "Removing..."
                      : "Saving..."
                    : isInterested
                    ? "Undo"
                    : t("language.request")}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <p className={styles.footnote}>
        Core UI labels switch offline using Paayh&apos;s built-in static dictionaries — no
        third-party auto-translate touches your wallet, figures, statements, Terms, or Policies.
        Requests for upcoming languages are counted once per account so our team can prioritize
        future releases.
      </p>
    </section>
  );
}
