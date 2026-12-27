import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreVertical, Flag, UserX, EyeOff, Languages, X } from "lucide-react";
import Button from "./Button";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./ad-card/AdOptionsMenu.module.css";

export type AdReportType = "ad" | "advertiser" | "dont_show";

const REPORT_REASONS = [
  "Misleading or scam",
  "Inappropriate or offensive content",
  "Spam or repetitive",
  "Harassment or hate speech",
  "Other",
] as const;

interface AdOptionsMenuProps {
  adId: string;
  advertiserEmail?: string;
  showThreeDotMenu: boolean;
  onToggleMenu: (show: boolean) => void;
  onDismiss?: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  onShowToast?: (msg: string) => void;
  onTranslate?: () => void;
  isTranslated?: boolean;
  isTranslating?: boolean;
  translateLanguageLabel?: string;
}

const AdOptionsMenu: React.FC<AdOptionsMenuProps> = ({
  adId,
  advertiserEmail,
  showThreeDotMenu,
  onToggleMenu,
  onDismiss,
  onShowToast,
  onTranslate,
  isTranslated = false,
  isTranslating = false,
  translateLanguageLabel,
}) => {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties | null>(null);
  const [submittingType, setSubmittingType] = useState<AdReportType | null>(null);
  const [modalReportType, setModalReportType] = useState<"ad" | "advertiser" | null>(null);
  const [selectedReason, setSelectedReason] = useState<string>(REPORT_REASONS[0]);
  const [customDetails, setCustomDetails] = useState<string>("");
  const [modalError, setModalError] = useState<string | null>(null);

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    if (!showThreeDotMenu || typeof window === "undefined") {
      setDropdownStyle(null);
      return;
    }

    const computePosition = () => {
      const btn = triggerBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const viewportH = window.innerHeight || 800;
      const viewportW = window.innerWidth || 400;
      const measuredMenuHeight = dropdownRef.current?.offsetHeight || 216;
      const bottomSafeInset = viewportW <= 768 ? 84 : 20;
      const spaceBelow = viewportH - bottomSafeInset - rect.bottom;
      const spaceAbove = rect.top - 12;
      const openUpward = spaceBelow < measuredMenuHeight && spaceAbove > spaceBelow;
      const rightOffset = Math.max(12, Math.min(viewportW - 224, viewportW - rect.right));

      if (openUpward) {
        setDropdownStyle({
          position: "fixed",
          bottom: Math.max(bottomSafeInset, viewportH - rect.top + 4),
          right: rightOffset,
          top: "auto",
          marginTop: 0,
          zIndex: 999999,
        });
      } else {
        setDropdownStyle({
          position: "fixed",
          top: Math.max(12, Math.min(viewportH - bottomSafeInset - measuredMenuHeight, rect.bottom + 4)),
          right: rightOffset,
          bottom: "auto",
          marginTop: 0,
          zIndex: 999999,
        });
      }
    };

    computePosition();

    const handleOutsidePointer = (e: Event) => {
      const target = e.target as Node;
      const insideTrigger = menuRef.current?.contains(target);
      const insideDropdown = dropdownRef.current?.contains(target);
      if (!insideTrigger && !insideDropdown) {
        onToggleMenu(false);
      }
    };
    const handleScrollOrResize = () => {
      onToggleMenu(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleMenu(false);
    };

    document.addEventListener("mousedown", handleOutsidePointer);
    document.addEventListener("touchstart", handleOutsidePointer, { passive: true });
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleOutsidePointer);
      document.removeEventListener("touchstart", handleOutsidePointer);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [showThreeDotMenu, onToggleMenu]);

  useEffect(() => {
    if (!modalReportType || typeof window === "undefined") return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submittingType) {
        setModalReportType(null);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [modalReportType, submittingType]);

  const notifyUser = (msg: string) => {
    if (onShowToast) {
      onShowToast(msg);
      return;
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: msg } }));
    }
  };

  const submitReport = async (reportType: AdReportType, reason?: string) => {
    if (submittingType) return false;

    setSubmittingType(reportType);
    setModalError(null);
    try {
      const response = await fetch("/api/campaigns/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          adId,
          reportType,
          ...(reason ? { reason } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const errMsg = data?.error || "Unable to complete that action right now.";
        if (modalReportType) {
          setModalError(errMsg);
        } else {
          onToggleMenu(false);
          notifyUser(errMsg);
        }
        return false;
      }

      onToggleMenu(false);
      setModalReportType(null);
      setCustomDetails("");
      onDismiss?.(adId, advertiserEmail, reportType);

      if (reportType === "dont_show") {
        notifyUser("Ad hidden from your feed.");
      } else if (reportType === "advertiser") {
        notifyUser("Advertiser blocked and reported. Thank you for helping keep Paayh safe.");
      } else {
        notifyUser("Ad blocked and reported. Thank you for helping keep Paayh safe.");
      }
      return true;
    } catch {
      const errMsg = "Something went wrong, please try again.";
      if (modalReportType) {
        setModalError(errMsg);
      } else {
        onToggleMenu(false);
        notifyUser(errMsg);
      }
      return false;
    } finally {
      setSubmittingType(null);
    }
  };

  const handleOpenReportModal = (type: "ad" | "advertiser") => {
    onToggleMenu(false);
    setSelectedReason(REPORT_REASONS[0]);
    setCustomDetails("");
    setModalError(null);
    setModalReportType(type);
  };

  const handleConfirmModalReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalReportType || submittingType) return;
    const trimmed = customDetails.trim();
    const combinedReason = trimmed ? `${selectedReason}: ${trimmed}` : selectedReason;
    await submitReport(modalReportType, combinedReason);
  };

  return (
    <div className={styles.threeDotMenuWrapper} ref={menuRef}>
      <button
        ref={triggerBtnRef}
        type="button"
        className={styles.threeDotBtn}
        onClick={(e) => {
          e.stopPropagation();
          onToggleMenu(!showThreeDotMenu);
        }}
        title={t("menu.adOptions", "Ad Options")}
        aria-label={t("menu.adOptions", "Ad Options")}
      >
        <MoreVertical size={15} />
      </button>

      {showThreeDotMenu &&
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
            {onTranslate && (
              <button
                type="button"
                className={styles.dropdownOption}
                disabled={submittingType !== null || isTranslating}
                onClick={() => {
                  onToggleMenu(false);
                  onTranslate();
                }}
              >
                <Languages size={14} className={styles.dropdownIconMuted} />
                <span>
                  {isTranslating
                    ? t("translate.translating", "Translating...")
                    : isTranslated
                    ? t("translate.showOriginal", "Show original text")
                    : translateLanguageLabel
                    ? `${t("translate.ad", "Translate Ad")} (${translateLanguageLabel})`
                    : t("translate.ad", "Translate Ad")}
                </span>
              </button>
            )}

            <button
              type="button"
              className={styles.dropdownOption}
              disabled={submittingType !== null}
              onClick={() => handleOpenReportModal("ad")}
            >
              <Flag size={14} className={styles.dropdownIconDanger} />
              <span>{t("menu.reportAd", "Block & report Ad")}</span>
            </button>

            <button
              type="button"
              className={styles.dropdownOption}
              disabled={submittingType !== null}
              onClick={() => handleOpenReportModal("advertiser")}
            >
              <UserX size={14} className={styles.dropdownIconDanger} />
              <span>{t("menu.reportAdvertiser", "Block & report Advertiser")}</span>
            </button>

            <button
              type="button"
              className={styles.dropdownOption}
              disabled={submittingType !== null}
              onClick={() => void submitReport("dont_show")}
            >
              <EyeOff size={14} className={styles.dropdownIconMuted} />
              <span>
                {submittingType === "dont_show"
                  ? "Hiding Ad..."
                  : t("menu.dontShow", "Don\u2019t show this Ad again")}
              </span>
            </button>
          </div>,
          document.body
        )}

      {modalReportType &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={
              modalReportType === "advertiser"
                ? "Block and report advertiser"
                : "Block and report ad"
            }
            onClick={() => !submittingType && setModalReportType(null)}
            className={`${styles.reportOverlay} notranslate`}
            translate="no"
            lang="en"
            dir="ltr"
          >
            <form
              onSubmit={handleConfirmModalReport}
              onClick={(e) => e.stopPropagation()}
              className={styles.reportDialog}
            >
              <div className={styles.reportHeader}>
                <div className={styles.reportHeaderTitleGroup}>
                  {modalReportType === "advertiser" ? (
                    <UserX size={18} className={styles.reportHeaderIcon} />
                  ) : (
                    <Flag size={18} className={styles.reportHeaderIcon} />
                  )}
                  <h3 className={styles.reportTitle}>
                    {modalReportType === "advertiser"
                      ? "Block & Report Advertiser"
                      : "Block & Report Ad"}
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={Boolean(submittingType)}
                  onClick={() => setModalReportType(null)}
                  aria-label="Close report dialog"
                  className={styles.reportCloseBtn}
                >
                  <X size={18} />
                </button>
              </div>

              <p className={styles.reportDescription}>
                {modalReportType === "advertiser"
                  ? "This advertiser and their ads will be blocked from your feed immediately and flagged for moderation review."
                  : "This ad will be hidden from your feed immediately and flagged for moderation review."}
              </p>

              <div className={styles.reportReasonList}>
                {REPORT_REASONS.map((reason) => {
                  const active = selectedReason === reason;
                  return (
                    <button
                      key={reason}
                      type="button"
                      disabled={Boolean(submittingType)}
                      onClick={() => setSelectedReason(reason)}
                      className={`${styles.reportReasonChip} ${active ? styles.reportReasonChipSelected : ""}`}
                    >
                      {reason}
                    </button>
                  );
                })}
              </div>

              <textarea
                rows={3}
                maxLength={500}
                value={customDetails}
                disabled={Boolean(submittingType)}
                onChange={(e) => setCustomDetails(e.target.value)}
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
                  disabled={Boolean(submittingType)}
                  onClick={() => setModalReportType(null)}
                  className={styles.reportCancelBtn}
                >
                  {t("common.cancel", "Cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  size="sm"
                  loading={Boolean(submittingType)}
                  disabled={Boolean(submittingType)}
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
};

export default React.memo(AdOptionsMenu);
