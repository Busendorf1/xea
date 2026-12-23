"use client";

import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Globe, Lock, X } from "lucide-react";
import {
  PAAYH_LANGUAGES,
  isSelectableLanguageStatus,
  type LanguageCode,
} from "@/lib/i18n/languages";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./LanguageSelectionModal.module.css";

interface LanguageSelectionModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function LanguageSelectionModal({
  isOpen,
  onClose,
}: LanguageSelectionModalProps) {
  const { language, setLanguage, t } = useI18n();
  const [requestedCodes, setRequestedCodes] = useState<Set<string>>(() => new Set());
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    fetch("/api/language-request", { credentials: "same-origin", cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (Array.isArray(json?.requestedCodes)) {
          setRequestedCodes(new Set(json.requestedCodes));
        }
      })
      .catch(() => {});
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !mounted || typeof document === "undefined") return null;

  return createPortal(
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby="language-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.modal}>
        <div className={styles.header}>
          <div className={styles.titleWrap}>
            <Globe size={20} strokeWidth={2} />
            <div>
              <h2 id="language-modal-title" className={styles.title}>
                {t("language.title")}
              </h2>
              <p className={styles.subtitle}>{t("language.subtitle")}</p>
            </div>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="Close language selector"
          >
            <X size={16} />
          </button>
        </div>

        <div className={styles.body}>
          {PAAYH_LANGUAGES.map((lang) => {
            const canSelect = isSelectableLanguageStatus(lang.status);
            const isSelected = language === lang.code;
            const isInterested = requestedCodes.has(lang.code);
            const isBusy = busyCode === lang.code;

            if (canSelect) {
              return (
                <button
                  key={lang.code}
                  type="button"
                  className={`${styles.langRow} ${isSelected ? styles.langRowActive : ""}`}
                  onClick={() => {
                    setLanguage(lang.code);
                  }}
                >
                  <div>
                    <div className={styles.langName}>
                      {lang.name}{" "}
                      {lang.nativeName !== lang.name ? `(${lang.nativeName})` : ""}
                    </div>
                    <div className={styles.langSub}>
                      {lang.regionLabel} · {lang.status === "available" ? "Primary language" : "Offline UI dictionary"}
                    </div>
                  </div>
                  <div className={styles.soonGroup}>
                    {lang.status === "beta" && (
                      <span className={styles.soonBadge}>{t("language.beta")}</span>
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
                <div>
                  <div className={styles.langName}>
                    {lang.name} · {lang.nativeName}
                  </div>
                  <div className={styles.langSub}>
                    {lang.regionLabel}
                    {lang.dir === "rtl" ? " · Right-to-left" : ""}
                  </div>
                </div>
                <div className={styles.soonGroup}>
                  <span className={styles.soonBadge}>{t("language.comingSoon")}</span>
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-label={isInterested ? `Undo request for ${lang.name}` : `Request ${lang.name}`}
                    className={`${styles.interestBtn} ${isInterested ? styles.interestBtnSaved : ""}`}
                    onClick={() => {
                      setBusyCode(lang.code);
                      const req = isInterested
                        ? fetch(`/api/language-request?languageCode=${encodeURIComponent(lang.code)}`, {
                            method: "DELETE",
                            credentials: "same-origin",
                          })
                        : fetch("/api/language-request", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            credentials: "same-origin",
                            body: JSON.stringify({ languageCode: lang.code }),
                          });
                      req
                        .then((r) => {
                          if (!r.ok) return;
                          setRequestedCodes((prev) => {
                            const next = new Set(prev);
                            if (isInterested) next.delete(lang.code);
                            else next.add(lang.code);
                            return next;
                          });
                        })
                        .catch(() => {})
                        .finally(() => setBusyCode(null));
                    }}
                  >
                    {isBusy ? (isInterested ? "Removing..." : "Saving...") : isInterested ? "Undo" : t("language.request")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <p className={styles.infoBox} translate="no">
          <Lock size={12} className={styles.infoLockIcon} />
          <strong>English-Only Safeguard:</strong> {t("language.englishNotice")}
        </p>

        <div className={styles.footer}>
          <button type="button" className={styles.doneBtn} onClick={onClose}>
            {t("common.done")}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
