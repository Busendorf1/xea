"use client";

import React from "react";
import { motion } from "framer-motion";
import { AlertCircle, AlertOctagon } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import Button from "@/components/ui/Button";
import styles from "./page.module.css";
import basicStyles from "./NewsBasicSteps.module.css";
import { AdAccountRestriction, HIGHLIGHT_MAX_WORDS, countWords, clampToWords } from "./newsUtils";

export function RestrictedAccountCard({ restriction }: { restriction: AdAccountRestriction }) {
  const getCountdownStr = (untilStr: string | null) => {
    if (!untilStr) return "";
    const diffMs = new Date(untilStr).getTime() - Date.now();
    if (diffMs <= 0) return "Expired";
    const days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
    return `${days} day${days > 1 ? "s" : ""}`;
  };

  return (
    <div translate="no" lang="en" dir="ltr" className={`${basicStyles.disabledAccountCard} notranslate`}>
      <div className={basicStyles.disabledAccountIcon}>
        <AlertOctagon size={26} aria-hidden="true" />
      </div>
      <h2 className={basicStyles.disabledAccountTitle}>
        Advertising &amp; Highlight Account Disabled
      </h2>
      <p className={basicStyles.disabledAccountDesc}>
        {restriction.status === "temp_banned" ? (
          <>
            Your highlight account is temporarily suspended for{" "}
            <strong>{getCountdownStr(restriction.until)}</strong>.
          </>
        ) : restriction.status === "perm_banned" ? (
          <>Your highlight account has been permanently suspended due to policy violations.</>
        ) : (
          <>Your highlight account has been deactivated by administration.</>
        )}
      </p>
      {restriction.reason && (
        <div className={basicStyles.disabledAccountReason}>
          <strong>Reason for decision:</strong> {restriction.reason}
        </div>
      )}
      <p className={basicStyles.disabledAccountNote}>
        If you believe this restriction is an error, you may submit an appeal to our Help Center
        support team.
      </p>
      <a
        href="/help?category=Suspended%20Account&subject=Appeal%20Highlight%20Account%20Suspension"
        className={basicStyles.disabledAccountBtn}
      >
        Appeal via Help Center
      </a>
    </div>
  );
}

export function PendingLimitBanner() {
  const { t } = useI18n();
  return (
    <div className={basicStyles.pendingLimitBanner}>
      <div className={basicStyles.pendingLimitContent}>
        <AlertCircle size={18} className={basicStyles.pendingLimitIcon} />
        <div>
          <strong className={basicStyles.pendingLimitTitle}>{t("ad.queueLimitTitle", "Submission Queue Limit Reached")}</strong>
          <p className={basicStyles.pendingLimitText}>
            {t("hl.pendingLimitBody", "Max 3 highlights in review and max 2 approved unpaid highlights. Pay or delete one in My Ads to submit another.")}
          </p>
        </div>
      </div>
      <a href="/logged-in?view=myads&tab=highlights" className={basicStyles.pendingLimitLink}>
        {t("hl.goToMyAds", "Go to My Ads")} &rarr;
      </a>
    </div>
  );
}

export function NewsStepMedia({
  mediaPreview,
  hasCover,
  onMediaChange,
  onClearMedia,
  onNext,
}: {
  mediaPreview: string | null;
  hasCover: boolean;
  onMediaChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onClearMedia: () => void;
  onNext: () => void;
}) {
  const { t } = useI18n();
  return (
    <motion.div
      key="step-0"
      initial={{ opacity: 0, x: 15 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -15 }}
      transition={{ duration: 0.22 }}
      className={styles.formGroup}
    >
      <div className={basicStyles.infoCallout}>
        <strong className={basicStyles.infoCalloutStrong}>{t("hl.infoTitle", "What are Highlights?")}</strong>{" "}
        {t("hl.infoDesc", "High-impact visual spotlights for product drops, offers, or urgent announcements.")}
      </div>
      <label className={styles.fieldLabel}>{t("highlight.coverImage", "Cover Image (Required)")}</label>
      {mediaPreview ? (
        <div className={basicStyles.mediaPreviewContainer}>
          <img
            src={mediaPreview}
            alt="Cover Preview"
            className={basicStyles.mediaPreviewImage}
            onError={onClearMedia}
          />
          <div className={basicStyles.removeBtnContainer}>
            <button type="button" onClick={onClearMedia} className={basicStyles.removeBtn}>
              {t("highlight.removeImage", "Remove Image")}
            </button>
          </div>
        </div>
      ) : (
        <label className={basicStyles.uploadZone}>
          <input type="file" accept="image/*" onChange={onMediaChange} hidden />
          <p className={basicStyles.uploadTitle}>{t("highlight.uploadCover", "Upload cover image")}</p>
          <p className={basicStyles.uploadSubtext}>
            {t("hl.uploadSubtext", "PNG, JPG, or WEBP up to 8MB (1080p recommended)")}
          </p>
          <span className={basicStyles.uploadBrowseBtn}>{t("highlight.chooseFile", "Choose File")}</span>
        </label>
      )}
      <div className={styles.stepActionsEnd}>
        <Button
          type="button"
          variant="primary"
          size="md"
          disabled={!hasCover}
          onClick={onNext}
          className={styles.primaryNavBtn}
        >
          {t("highlight.continueTitle", "Continue to Title")}
        </Button>
      </div>
    </motion.div>
  );
}

export function NewsStepTitle({
  title,
  setTitle,
  onBack,
  onNext,
}: {
  title: string;
  setTitle: (v: string) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const { t } = useI18n();
  const titleCounterClass =
    title.length >= 80
      ? `${basicStyles.charCounter} ${basicStyles.charCounterLimit}`
      : title.length >= 68
      ? `${basicStyles.charCounter} ${basicStyles.charCounterWarn}`
      : basicStyles.charCounter;

  return (
    <motion.div
      key="step-1"
      initial={{ opacity: 0, x: 15 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -15 }}
      transition={{ duration: 0.22 }}
      className={styles.formGroup}
    >
      <div className={basicStyles.fieldLabelRow}>
        <label className={styles.fieldLabel}>{t("highlight.titleLabel", "Highlight Title")}</label>
        <span className={titleCounterClass}>{title.length} / 80</span>
      </div>
      <input
        type="text"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={t("highlight.titleLabel", "Title")}
        className={styles.inputBox}
        maxLength={80}
      />
      <div className={styles.stepActionsBetween}>
        <motion.button
          type="button"
          whileTap={{ scale: 0.97 }}
          onClick={onBack}
          className={styles.secondaryNavBtn}
        >
          {t("common.back", "Back")}
        </motion.button>
        <motion.button
          type="button"
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.01 }}
          disabled={title.trim().length < 3}
          onClick={onNext}
          className={styles.primaryNavBtn}
        >
          {t("highlight.continueContent", "Continue to Content")}
        </motion.button>
      </div>
    </motion.div>
  );
}

export function NewsStepContent({
  content,
  setContent,
  clearError,
  setError,
  onBack,
  onNext,
}: {
  content: string;
  setContent: (v: string) => void;
  clearError: () => void;
  setError: (msg: string) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const { t } = useI18n();
  const words = countWords(content);
  const wordCounterClass =
    words >= HIGHLIGHT_MAX_WORDS
      ? `${basicStyles.charCounter} ${basicStyles.charCounterLimit}`
      : words >= 42
      ? `${basicStyles.charCounter} ${basicStyles.charCounterWarn}`
      : basicStyles.charCounter;

  return (
    <motion.div
      key="step-2"
      initial={{ opacity: 0, x: 15 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -15 }}
      transition={{ duration: 0.22 }}
      className={styles.formGroup}
    >
      <div className={basicStyles.fieldLabelRow}>
        <label className={styles.fieldLabel}>{t("highlight.detailsLabel", "Highlight Details & Story")}</label>
        <span className={wordCounterClass}>
          {words} / {HIGHLIGHT_MAX_WORDS} {t("ad.wordsUnit", "words")}
        </span>
      </div>
      <textarea
        value={content}
        onChange={(e) => {
          setContent(clampToWords(e.target.value, HIGHLIGHT_MAX_WORDS));
          clearError();
        }}
        placeholder={t("hl.contentPlaceholder", "Share the key details of your highlight (max 50 words)...")}
        className={styles.textareaBox}
        rows={4}
      />
      {content.trim().length > 0 && content.trim().length < 10 && (
        <span className={basicStyles.minLengthHint}>
          {formatUiTemplate(t("hl.minLenHint", "Minimum characters needed: {count}"), {
            count: 10 - content.trim().length,
          })}
        </span>
      )}
      <div className={styles.stepActionsBetween}>
        <motion.button
          type="button"
          whileTap={{ scale: 0.97 }}
          onClick={onBack}
          className={styles.secondaryNavBtn}
        >
          {t("common.back", "Back")}
        </motion.button>
        <motion.button
          type="button"
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.01 }}
          disabled={content.trim().length < 10}
          onClick={() => {
            if (content.trim().length < 10) {
              setError("Content must be at least 10 characters.");
              return;
            }
            clearError();
            onNext();
          }}
          className={styles.primaryNavBtn}
        >
          {t("highlight.continueTargeting", "Continue to Targeting")}
        </motion.button>
      </div>
    </motion.div>
  );
}
