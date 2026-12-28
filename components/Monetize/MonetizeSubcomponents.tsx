"use client";

import React from "react";
import { AlertTriangle, AlertCircle, X } from "lucide-react";
import Skeleton from "@/components/ui/Skeleton";
import Button from "@/components/ui/Button";
import WalletPinField from "@/components/ui/WalletPinField";
import { useI18n } from "@/lib/i18n/I18nProvider";
import pageStyles from "./page.module.css";
import subStyles from "./MonetizeSubcomponents.module.css";

export function MonetizeLoadingSkeleton() {
  return (
    <div className={pageStyles.container} aria-busy="true" aria-label="Loading monetization status">
      <main className={pageStyles.main}>
        <div className={pageStyles.header}>
          <Skeleton variant="title" width={180} height={32} />
          <div className={subStyles.skeletonHeaderSub}>
            <Skeleton variant="text" width="75%" height={16} />
          </div>
        </div>

        <div className={pageStyles.contentGrid}>
          <div className={`${pageStyles.statusCard} ${subStyles.skeletonStatusCard}`}>
            <div className={pageStyles.statusHeaderRow}>
              <div className={subStyles.skeletonStatusRow}>
                <Skeleton
                  variant="rect"
                  width={44}
                  height={44}
                  className={subStyles.skeletonCircle}
                />
                <div>
                  <Skeleton variant="title" width={220} height={20} />
                  <div className={subStyles.skeletonMt6}>
                    <Skeleton variant="text" width={280} height={14} />
                  </div>
                </div>
              </div>
              <Skeleton
                variant="rect"
                width={90}
                height={28}
                className={subStyles.skeletonPill}
              />
            </div>
          </div>

          <div className={`${pageStyles.progressGrid} ${subStyles.skeletonProgressGrid}`}>
            <div className={pageStyles.progressCard}>
              <div className={pageStyles.progressHeaderRow}>
                <Skeleton variant="title" width={240} height={20} />
                <Skeleton
                  variant="rect"
                  width={52}
                  height={24}
                  className={subStyles.skeletonRadius8}
                />
              </div>
              <div className={subStyles.skeletonMt16}>
                <Skeleton variant="text" width="92%" height={14} />
                <Skeleton
                  variant="text"
                  width="65%"
                  height={14}
                  className={subStyles.skeletonMt6}
                />
              </div>
              <div className={`${pageStyles.metricsGrid} ${subStyles.skeletonMt20}`}>
                <div className={pageStyles.metricBox}>
                  <Skeleton variant="text" width={75} height={12} />
                  <div className={subStyles.skeletonMt6}>
                    <Skeleton variant="title" width={95} height={22} />
                  </div>
                </div>
                <div className={pageStyles.metricBox}>
                  <Skeleton variant="text" width={75} height={12} />
                  <div className={subStyles.skeletonMt6}>
                    <Skeleton variant="title" width={95} height={22} />
                  </div>
                </div>
              </div>
              <div className={`${pageStyles.progressBarWrapper} ${subStyles.skeletonMt20}`}>
                <Skeleton
                  variant="rect"
                  width="100%"
                  height={10}
                  className={subStyles.skeletonPill}
                />
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

interface MonetizeCancelModalProps {
  confirmEmailInput: string;
  setConfirmEmailInput: (val: string) => void;
  pinInput: string;
  setPinInput: (val: string) => void;
  pinError: string;
  hasPinOverride: boolean | null;
  onPinSetupSuccess: () => void;
  holdProgress: number;
  isSubmittingCancel: boolean;
  cancelError: string;
  setCancelError: (err: string) => void;
  startHold: () => void;
  cancelHold: () => void;
  onClose: () => void;
  onExecuteCancel: (payload: {
    confirmEmail?: string;
    holdConfirmed?: boolean;
    pin?: string;
  }) => Promise<void>;
}

export function MonetizeCancelModal({
  confirmEmailInput,
  setConfirmEmailInput,
  pinInput,
  setPinInput,
  pinError,
  hasPinOverride,
  onPinSetupSuccess,
  holdProgress,
  isSubmittingCancel,
  cancelError,
  setCancelError,
  startHold,
  cancelHold,
  onClose,
  onExecuteCancel,
}: MonetizeCancelModalProps) {
  const { t } = useI18n();
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (holdProgress / 100) * circumference;
  const hasValidPin = /^\d{4}$/.test(pinInput.trim());

  return (
    <div className={subStyles.modalOverlay}>
      <div className={subStyles.modalCard}>
        <div className={subStyles.modalHeader}>
          <h3 className={subStyles.modalTitle}>
            <AlertTriangle size={20} color="var(--danger)" />
            {t("monetize.cancelTitle", "Confirm Cancellation")}
          </h3>
          <button
            onClick={onClose}
            disabled={isSubmittingCancel}
            className={subStyles.modalCloseBtn}
            aria-label={t("common.close", "Close modal")}
          >
            <X size={18} />
          </button>
        </div>
        <p className={subStyles.modalText}>
          {t(
            "monetize.cancelBody",
            "Are you sure you want to cancel your monetization? Your wallet balance is fully preserved and remains available for withdrawal."
          )}
        </p>

        <div className={subStyles.modalPinWrap}>
          <WalletPinField
            id="monetize-cancel-wallet-pin"
            value={pinInput}
            onChange={setPinInput}
            disabled={isSubmittingCancel}
            error={pinError || null}
            label="4-Digit Wallet PIN"
            hint="Enter your 4-digit Wallet PIN to authorize cancelling monetization. Your wallet balance stays preserved."
            setupSubtitle="Set a 4-digit Wallet PIN once to authorize cancelling monetization and protect your wallet."
            setupSuccessText="Wallet PIN created! You can confirm cancellation now."
            hasPinOverride={hasPinOverride}
            onSetupSuccess={onPinSetupSuccess}
          />
        </div>

        <div className={subStyles.modalFieldGroup}>
          <label className={subStyles.modalLabel}>
            {t("monetize.cancelConfirmLabel", "Type your email or username to confirm:")}
          </label>
          <input
            type="text"
            placeholder={t("monetize.cancelConfirmPlaceholder", "Enter Email or Username")}
            value={confirmEmailInput}
            disabled={isSubmittingCancel}
            onChange={(e) => {
              setConfirmEmailInput(e.target.value);
              if (cancelError) setCancelError("");
            }}
            className={subStyles.modalInput}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>

        <div className={subStyles.modalOrDivider}>
          <span>{t("monetize.or", "OR")}</span>
        </div>

        <div className={subStyles.holdBtnWrap}>
          <button
            type="button"
            onMouseDown={startHold}
            onMouseUp={cancelHold}
            onMouseLeave={cancelHold}
            onTouchStart={startHold}
            onTouchEnd={cancelHold}
            onTouchCancel={cancelHold}
            onBlur={cancelHold}
            disabled={isSubmittingCancel || !hasValidPin}
            className={subStyles.holdCancelBtn}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" className={subStyles.holdRingSvg}>
              <circle
                cx="12"
                cy="12"
                r={radius}
                stroke="rgba(239,68,68,0.25)"
                strokeWidth="2.5"
                fill="none"
              />
              <circle
                cx="12"
                cy="12"
                r={radius}
                stroke="var(--danger)"
                strokeWidth="2.5"
                fill="none"
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
                strokeLinecap="round"
              />
            </svg>
            <span>
              {holdProgress > 0
                ? t("monetize.holdToConfirm", "Hold to confirm...")
                : t("monetize.holdToCancel", "Hold 2s to Cancel")}
            </span>
          </button>
        </div>

        {cancelError && (
          <div className={subStyles.modalError} role="alert">
            <AlertCircle size={16} color="var(--danger)" />
            <span>{cancelError}</span>
          </div>
        )}

        <div className={subStyles.modalFooter}>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={isSubmittingCancel}
            onClick={onClose}
            className={subStyles.modalCancelBtn}
          >
            {t("monetize.notNow", "Not now")}
          </Button>

          <Button
            type="button"
            variant="danger"
            size="md"
            loading={isSubmittingCancel}
            disabled={isSubmittingCancel || !confirmEmailInput.trim() || !hasValidPin}
            onClick={async () => {
              const input = confirmEmailInput.trim();
              if (!input) {
                setCancelError("Please enter your email or username.");
                return;
              }
              await onExecuteCancel({ confirmEmail: input, pin: pinInput.trim() });
            }}
            className={subStyles.modalConfirmBtn}
          >
            {t("monetize.confirmWithInput", "Confirm with Input")}
          </Button>
        </div>
      </div>
    </div>
  );
}
