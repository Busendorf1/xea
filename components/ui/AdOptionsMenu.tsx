import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreVertical, ShieldAlert, UserX, EyeOff, X } from "lucide-react";
import styles from "./AdCard.module.css";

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
}

const AdOptionsMenu: React.FC<AdOptionsMenuProps> = ({
  adId,
  advertiserEmail,
  showThreeDotMenu,
  onToggleMenu,
  onDismiss,
  onShowToast,
}) => {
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
      const measuredMenuHeight = dropdownRef.current?.offsetHeight || 176;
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
        title="Ad Options"
        aria-label="Ad options menu"
      >
        <MoreVertical size={15} />
      </button>

      {showThreeDotMenu &&
        dropdownStyle &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={dropdownRef}
            className={styles.adCardDropdown}
            style={dropdownStyle}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.dropdownOption}
              disabled={submittingType !== null}
              onClick={() => handleOpenReportModal("ad")}
            >
              <ShieldAlert size={14} className={styles.dropdownIconDanger} />
              <span>Block &amp; report Ad</span>
            </button>

            <button
              type="button"
              className={styles.dropdownOption}
              disabled={submittingType !== null}
              onClick={() => handleOpenReportModal("advertiser")}
            >
              <UserX size={14} className={styles.dropdownIconDanger} />
              <span>Block &amp; report Advertiser</span>
            </button>

            <button
              type="button"
              className={styles.dropdownOption}
              disabled={submittingType !== null}
              onClick={() => void submitReport("dont_show")}
            >
              <EyeOff size={14} className={styles.dropdownIconMuted} />
              <span>{submittingType === "dont_show" ? "Hiding Ad..." : "Don\u2019t show this Ad again"}</span>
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
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 1000000,
              background: "rgba(0, 0, 0, 0.65)",
              backdropFilter: "blur(6px)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "16px",
            }}
          >
            <form
              onSubmit={handleConfirmModalReport}
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%",
                maxWidth: "430px",
                borderRadius: "16px",
                background: "var(--card-bg, #111827)",
                border: "1px solid var(--card-border, rgba(148, 163, 184, 0.25))",
                color: "var(--foreground, #f8fafc)",
                padding: "20px",
                boxShadow: "0 20px 50px rgba(0, 0, 0, 0.4)",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  {modalReportType === "advertiser" ? (
                    <UserX size={18} color="#ef4444" />
                  ) : (
                    <ShieldAlert size={18} color="#ef4444" />
                  )}
                  <h3 style={{ margin: 0, fontSize: "1rem", fontWeight: 700 }}>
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
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--text-muted, #94a3b8)",
                    cursor: "pointer",
                    padding: "4px",
                    display: "inline-flex",
                  }}
                >
                  <X size={18} />
                </button>
              </div>

              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted, #94a3b8)", lineHeight: 1.45 }}>
                {modalReportType === "advertiser"
                  ? "This advertiser and their ads will be blocked from your feed immediately and flagged for moderation review."
                  : "This ad will be hidden from your feed immediately and flagged for moderation review."}
              </p>

              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {REPORT_REASONS.map((reason) => {
                  const active = selectedReason === reason;
                  return (
                    <button
                      key={reason}
                      type="button"
                      disabled={Boolean(submittingType)}
                      onClick={() => setSelectedReason(reason)}
                      style={{
                        padding: "6px 10px",
                        borderRadius: "999px",
                        fontSize: "0.76rem",
                        fontWeight: 600,
                        cursor: "pointer",
                        border: active
                          ? "1px solid #ef4444"
                          : "1px solid var(--card-border, rgba(148, 163, 184, 0.25))",
                        background: active ? "rgba(239, 68, 68, 0.14)" : "transparent",
                        color: active ? "#ef4444" : "var(--foreground)",
                      }}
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
                style={{
                  width: "100%",
                  borderRadius: "10px",
                  border: "1px solid var(--card-border, rgba(148, 163, 184, 0.25))",
                  background: "var(--input-bg, transparent)",
                  color: "var(--foreground)",
                  padding: "10px 12px",
                  fontSize: "0.84rem",
                  resize: "vertical",
                  boxSizing: "border-box",
                }}
              />

              {modalError && (
                <div
                  role="alert"
                  style={{
                    fontSize: "0.8rem",
                    color: "#ef4444",
                    background: "rgba(239, 68, 68, 0.1)",
                    border: "1px solid rgba(239, 68, 68, 0.3)",
                    borderRadius: "8px",
                    padding: "8px 10px",
                  }}
                >
                  {modalError}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" }}>
                <button
                  type="button"
                  disabled={Boolean(submittingType)}
                  onClick={() => setModalReportType(null)}
                  style={{
                    padding: "8px 14px",
                    borderRadius: "8px",
                    border: "1px solid var(--card-border, rgba(148, 163, 184, 0.25))",
                    background: "transparent",
                    color: "var(--foreground)",
                    fontSize: "0.84rem",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={Boolean(submittingType)}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "8px",
                    border: "none",
                    background: "#ef4444",
                    color: "#ffffff",
                    fontSize: "0.84rem",
                    fontWeight: 600,
                    cursor: submittingType ? "not-allowed" : "pointer",
                    opacity: submittingType ? 0.7 : 1,
                  }}
                >
                  {submittingType ? "Submitting..." : "Submit & Block"}
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}
    </div>
  );
};

export default React.memo(AdOptionsMenu);
