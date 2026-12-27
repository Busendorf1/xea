"use client";

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreVertical, Languages, Flag, X } from "lucide-react";
import Button from "./Button";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./ad-card/AdOptionsMenu.module.css";

const PITCH_REPORT_REASONS = [
  "Offensive or inappropriate content",
  "Harassment or hate speech",
  "Spam or scam",
  "Link or contact bypass",
  "Other",
] as const;

interface PitchOptionsMenuProps {
  adId: string;
  allowReport?: boolean;
  onTranslate: () => void;
  isTranslated: boolean;
  isTranslating: boolean;
  translateLanguageLabel?: string;
}

export default function PitchOptionsMenu({
  adId,
  allowReport = false,
  onTranslate,
  isTranslated,
  isTranslating,
  translateLanguageLabel,
}: PitchOptionsMenuProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [selectedReason, setSelectedReason] = useState<string>(PITCH_REPORT_REASONS[0]);
  const [details, setDetails] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties | null>(null);

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    if (!open || typeof window === "undefined") {
      setDropdownStyle(null);
      return;
    }

    const computePosition = () => {
      const btn = btnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const viewportH = window.innerHeight || 800;
      const viewportW = window.innerWidth || 400;
      const menuH = dropdownRef.current?.offsetHeight || 110;
      const bottomSafeInset = viewportW <= 768 ? 84 : 20;
      const spaceBelow = viewportH - bottomSafeInset - rect.bottom;
      const spaceAbove = rect.top - 12;
      const openUpward = spaceBelow < menuH && spaceAbove > spaceBelow;
      const rightOffset = Math.max(12, Math.min(viewportW - 224, viewportW - rect.right));

      setDropdownStyle(
        openUpward
          ? {
              position: "fixed",
              bottom: Math.max(bottomSafeInset, viewportH - rect.top + 4),
              right: rightOffset,
              top: "auto",
              marginTop: 0,
              zIndex: 999999,
            }
          : {
              position: "fixed",
              top: Math.max(12, Math.min(viewportH - bottomSafeInset - menuH, rect.bottom + 4)),
              right: rightOffset,
              bottom: "auto",
              marginTop: 0,
              zIndex: 999999,
            }
      );
    };

    computePosition();

    const handleOutside = (e: Event) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !dropdownRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const handleClose = () => setOpen(false);
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };

    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("touchstart", handleOutside, { passive: true });
    window.addEventListener("scroll", handleClose, true);
    window.addEventListener("resize", handleClose);
    window.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("touchstart", handleOutside);
      window.removeEventListener("scroll", handleClose, true);
      window.removeEventListener("resize", handleClose);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [open]);

  useEffect(() => {
    if (!showReportModal || typeof window === "undefined") return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) setShowReportModal(false);
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [showReportModal, submitting]);

  const notify = (msg: string) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: msg } }));
    }
  };

  const handleSubmitReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !adId) return;
    setSubmitting(true);
    setModalError(null);
    try {
      const extra = details.trim();
      const reason = extra
        ? `Pitch report - ${selectedReason}: ${extra}`
        : `Pitch report - ${selectedReason}`;
      const res = await fetch("/api/campaigns/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          adId,
          reportType: "ad",
          reason,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModalError(data?.error || "Unable to submit report right now.");
        return;
      }
      setShowReportModal(false);
      setDetails("");
      notify("Pitch reported. Thank you for helping keep Paayh safe.");
    } catch {
      setModalError("Something went wrong, please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const translateLabel = isTranslating
    ? t("translate.translating", "Translating...")
    : isTranslated
    ? t("translate.showOriginal", "Show original text")
    : translateLanguageLabel
    ? `${t("translate.pitch", "Translate Pitch")} (${translateLanguageLabel})`
    : t("translate.pitch", "Translate Pitch");

  return (
    <div className={styles.threeDotMenuWrapper} ref={menuRef}>
      <button
        ref={btnRef}
        type="button"
        className={styles.threeDotBtn}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        title={t("menu.pitchOptions", "Pitch Options")}
        aria-label={t("menu.pitchOptions", "Pitch Options")}
      >
        <MoreVertical size={15} />
      </button>

      {open &&
        dropdownStyle &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={dropdownRef}
            className={`${styles.adCardDropdown} notranslate`}
            translate="no"
            lang="en"
            dir="ltr"
            style={dropdownStyle}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.dropdownOption}
              disabled={isTranslating}
              onClick={() => {
                setOpen(false);
                onTranslate();
              }}
            >
              <Languages size={14} className={styles.dropdownIconMuted} />
              <span>{translateLabel}</span>
            </button>

            {allowReport && (
              <button
                type="button"
                className={styles.dropdownOption}
                onClick={() => {
                  setOpen(false);
                  setSelectedReason(PITCH_REPORT_REASONS[0]);
                  setDetails("");
                  setModalError(null);
                  setShowReportModal(true);
                }}
              >
                <Flag size={14} className={styles.dropdownIconDanger} />
                <span>{t("menu.reportPitch", "Report Pitch")}</span>
              </button>
            )}
          </div>,
          document.body
        )}

      {showReportModal &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("menu.reportPitch", "Report Pitch")}
            onClick={() => !submitting && setShowReportModal(false)}
            className={`${styles.reportOverlay} notranslate`}
            translate="no"
            lang="en"
            dir="ltr"
          >
            <form
              onSubmit={handleSubmitReport}
              onClick={(e) => e.stopPropagation()}
              className={styles.reportDialog}
            >
              <div className={styles.reportHeader}>
                <div className={styles.reportHeaderTitleGroup}>
                  <Flag size={18} className={styles.reportHeaderIcon} />
                  <h3 className={styles.reportTitle}>
                    {t("menu.reportPitch", "Report Pitch")}
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setShowReportModal(false)}
                  aria-label={t("common.close", "Close")}
                  className={styles.reportCloseBtn}
                >
                  <X size={18} />
                </button>
              </div>

              <p className={styles.reportDescription}>
                Flag this advertiser pitch if it is offensive, harassing, spam, or tries to bypass
                safety rules.
              </p>

              <div className={styles.reportReasonList}>
                {PITCH_REPORT_REASONS.map((reason) => {
                  const active = selectedReason === reason;
                  return (
                    <button
                      key={reason}
                      type="button"
                      disabled={submitting}
                      onClick={() => setSelectedReason(reason)}
                      className={`${styles.reportReasonChip} ${
                        active ? styles.reportReasonChipSelected : ""
                      }`}
                    >
                      {reason}
                    </button>
                  );
                })}
              </div>

              <textarea
                rows={3}
                maxLength={500}
                value={details}
                disabled={submitting}
                onChange={(e) => setDetails(e.target.value)}
                placeholder="Optional details to help moderators review..."
                className={styles.reportTextarea}
              />

              {modalError && (
                <div role="alert" className={styles.reportErrorBanner}>
                  {modalError}
                </div>
              )}

              <div className={styles.reportActions}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={submitting}
                  onClick={() => setShowReportModal(false)}
                  className={styles.reportCancelBtn}
                >
                  {t("common.cancel", "Cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  size="sm"
                  loading={submitting}
                  disabled={submitting}
                  className={styles.reportSubmitBtn}
                >
                  {t("common.submitBlock", "Submit & Block")}
                </Button>
              </div>
            </form>
          </div>,
          document.body
        )}
    </div>
  );
}
