"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import {
  MessageCircle,
  Phone,
  Globe,
  Mail,
  Smartphone,
  PlayCircle,
  BookOpen,
  BarChart2,
  Plus,
  Trash2,
} from "lucide-react";
import { AdFormSelections, containsLink } from "./types";
import {
  getAllowedCtaButtons,
  MAX_POLL_OPTIONS,
  MIN_POLL_OPTIONS,
  MAX_POLL_QUESTION_LENGTH,
  MAX_POLL_OPTION_LENGTH,
} from "@/lib/ads/ctaRestrictions";
import baseStyles from "./page.module.css";
import creativeStyles from "./Step3Creative.module.css";
import {
  formatPhoneInputLive,
  normalizePhoneToE164,
  PHONE_FORMAT_HINT,
  PHONE_PLACEHOLDER,
  validatePhoneNumber,
} from "@/lib/utils/phoneFormat";

const styles = { ...baseStyles, ...creativeStyles };

interface Step3ContactButtonsSectionProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  adType: string;
}

interface ButtonMeta {
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  previewLabel: string;
  inputType: string;
  placeholder: string;
}

const BUTTON_META_MAP: Record<string, ButtonMeta> = {
  whatsapp: {
    title: "WhatsApp Direct",
    subtitle: "Direct WhatsApp chat",
    icon: <MessageCircle size={18} />,
    previewLabel: "WhatsApp",
    inputType: "tel",
    placeholder: PHONE_PLACEHOLDER,
  },
  phone: {
    title: "Direct Phone Call",
    subtitle: "Direct phone call",
    icon: <Phone size={18} />,
    previewLabel: "Call Now",
    inputType: "tel",
    placeholder: PHONE_PLACEHOLDER,
  },
  website: {
    title: "External Website",
    subtitle: "External website",
    icon: <Globe size={18} />,
    previewLabel: "Website",
    inputType: "url",
    placeholder: "e.g. https://yourwebsite.com",
  },
  email: {
    title: "Email Inquiry",
    subtitle: "Direct email",
    icon: <Mail size={18} />,
    previewLabel: "Email Us",
    inputType: "email",
    placeholder: "e.g. hello@yourbrand.com",
  },
  ios: {
    title: "Install iOS App",
    subtitle: "Apple App Store",
    icon: <Smartphone size={18} />,
    previewLabel: "App Store",
    inputType: "url",
    placeholder: "e.g. https://apps.apple.com/app/...",
  },
  android: {
    title: "Install Android App",
    subtitle: "Google Play Store",
    icon: <Smartphone size={18} />,
    previewLabel: "Play Store",
    inputType: "url",
    placeholder: "e.g. https://play.google.com/store/apps/details?id=...",
  },
  watch_now: {
    title: "Watch Video",
    subtitle: "Watch video",
    icon: <PlayCircle size={18} />,
    previewLabel: "Watch Now",
    inputType: "url",
    placeholder: "e.g. https://youtube.com/watch?v=...",
  },
  read_more: {
    title: "Read More (Full-Screen Reader)",
    subtitle: "Full-screen reader",
    icon: <BookOpen size={18} />,
    previewLabel: "Read More",
    inputType: "none",
    placeholder: "",
  },
};

export default function Step3ContactButtonsSection({
  formSelections,
  setFormSelections,
  adType,
}: Step3ContactButtonsSectionProps) {
  const { t } = useI18n();
  const allowedSet = new Set<string>(getAllowedCtaButtons(adType));
  const hasPrimaryCta =
    allowedSet.has("website") &&
    (Boolean(formSelections.productCtaLink?.trim()) || adType === "product_sales");
  const candidateButtons: string[] = ["whatsapp", "phone", "website", "email"];
  if (adType === "business" || adType === "government") {
    candidateButtons.push("ios", "android");
  }
  if (
    adType === "business" ||
    adType === "government" ||
    formSelections.adMediaType === "video"
  ) {
    candidateButtons.push("watch_now");
  }
  if (adType !== "product_sales") {
    candidateButtons.push("read_more");
  }
  const baseButtons = candidateButtons.filter((btn) => allowedSet.has(btn));
  const isPollEnabled = formSelections.adActionButtons.includes("poll");
  const selectedAllowedCount = formSelections.adActionButtons.filter(
    (btn) => btn !== "poll" && allowedSet.has(btn)
  ).length;
  const maxButtons = Math.min(hasPrimaryCta ? 2 : 3, baseButtons.length);

  const pollOptions =
    Array.isArray(formSelections.pollOptions) && formSelections.pollOptions.length >= MIN_POLL_OPTIONS
      ? formSelections.pollOptions.slice(0, MAX_POLL_OPTIONS)
      : ["", ""];

  const handleTogglePoll = () => {
    setFormSelections((prev) => {
      const hasPollNow = prev.adActionButtons.includes("poll");
      const nextButtons = hasPollNow
        ? prev.adActionButtons.filter((b) => b !== "poll")
        : [...prev.adActionButtons, "poll" as const];
      const ensuredOptions =
        Array.isArray(prev.pollOptions) && prev.pollOptions.length >= MIN_POLL_OPTIONS
          ? prev.pollOptions.slice(0, MAX_POLL_OPTIONS)
          : ["", ""];
      return {
        ...prev,
        adActionButtons: nextButtons,
        pollOptions: ensuredOptions,
      };
    });
  };

  const handlePollOptionChange = (index: number, value: string) => {
    setFormSelections((prev) => {
      const current =
        Array.isArray(prev.pollOptions) && prev.pollOptions.length >= MIN_POLL_OPTIONS
          ? [...prev.pollOptions.slice(0, MAX_POLL_OPTIONS)]
          : ["", ""];
      current[index] = value.slice(0, MAX_POLL_OPTION_LENGTH);
      return { ...prev, pollOptions: current };
    });
  };

  const handleAddPollOption = () => {
    setFormSelections((prev) => {
      const current =
        Array.isArray(prev.pollOptions) && prev.pollOptions.length >= MIN_POLL_OPTIONS
          ? [...prev.pollOptions]
          : ["", ""];
      if (current.length >= MAX_POLL_OPTIONS) return prev;
      return { ...prev, pollOptions: [...current, ""] };
    });
  };

  const handleRemovePollOption = (index: number) => {
    setFormSelections((prev) => {
      const current =
        Array.isArray(prev.pollOptions) && prev.pollOptions.length >= MIN_POLL_OPTIONS
          ? [...prev.pollOptions]
          : ["", ""];
      if (current.length <= MIN_POLL_OPTIONS) return prev;
      current.splice(index, 1);
      return { ...prev, pollOptions: current };
    });
  };

  return (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>{t("ad.contactPollCtas", "Contact & Poll CTAs")}</span>
        <span className={styles.modernSectionBadge}>
          {selectedAllowedCount}/{maxButtons} {isPollEnabled ? "+ Poll" : ""}
        </span>
      </div>
      <div className={styles.modernSectionBody}>
        {adType === "individual" && (
          <p className={styles.actionSubHint}>
            {t("ad.ctaSubIndividual", "Individual ads allow Phone, WhatsApp, and Poll CTAs (website and email links are not allowed).")}
          </p>
        )}
        {adType === "creators_and_artist" && (
          <p className={styles.actionSubHint}>
            {t("ad.ctaSubCreators", "Creators and Artist ads allow Phone, WhatsApp, Email, and Poll CTAs (website links are not allowed).")}
          </p>
        )}
        {hasPrimaryCta && adType !== "individual" && adType !== "creators_and_artist" && (
          <p className={styles.actionSubHint}>
            {formatUiTemplate(t("ad.ctaSubMax", "Max {max} action buttons for mobile layout (plus optional Poll CTA)."), { max: maxButtons })}
          </p>
        )}

        <div className={styles.actionMeterRow}>
          <span className={styles.actionMeterText}>{t("ad.interactiveFeedCtas", "Interactive Feed CTAs")}</span>
          <span className={styles.actionMeterBadge}>
            {formatUiTemplate(t("ad.selectedOfMax", "{count} of {max} Selected"), { count: selectedAllowedCount, max: maxButtons })}
            {selectedAllowedCount >= maxButtons && ` ${t("ad.maxLimit", "(Max Limit)")}`}
          </span>
        </div>

        <div className={styles.actionDeckGrid}>
          {baseButtons.map((type) => {
            const isSelected = formSelections.adActionButtons.includes(type as any);
            const isLimitReached =
              !isSelected && selectedAllowedCount >= maxButtons;
            const meta = BUTTON_META_MAP[type] || {
              title: type.toUpperCase().replace("_", " "),
              subtitle: "Custom interactive action",
              icon: <Globe size={18} />,
              previewLabel: type,
              inputType: "text",
              placeholder: "",
            };
            const localizedMeta = (() => {
              switch (type) {
                case "whatsapp": return { title: t("ad.ctaWhatsappTitle", meta.title), subtitle: t("ad.ctaWhatsappSub", meta.subtitle) };
                case "phone": return { title: t("ad.ctaPhoneTitle", meta.title), subtitle: t("ad.ctaPhoneSub", meta.subtitle) };
                case "website": return { title: t("ad.ctaWebsiteTitle", meta.title), subtitle: t("ad.ctaWebsiteSub", meta.subtitle) };
                case "email": return { title: t("ad.ctaEmailTitle", meta.title), subtitle: t("ad.ctaEmailSub", meta.subtitle) };
                case "ios": return { title: t("ad.ctaIosTitle", meta.title), subtitle: t("ad.ctaIosSub", meta.subtitle) };
                case "android": return { title: t("ad.ctaAndroidTitle", meta.title), subtitle: t("ad.ctaAndroidSub", meta.subtitle) };
                case "watch_now": return { title: t("ad.ctaWatchTitle", meta.title), subtitle: t("ad.ctaWatchSub", meta.subtitle) };
                case "read_more": return { title: t("ad.ctaReadMoreTitle", meta.title), subtitle: t("ad.ctaReadMoreSub", meta.subtitle) };
                default: return { title: meta.title, subtitle: meta.subtitle };
              }
            })();

            const isEmail = type === "email";
            const isPhoneField = type === "phone" || type === "whatsapp";
            const value =
              type !== "read_more"
                ? formSelections.actionDetails[
                    type as keyof typeof formSelections.actionDetails
                  ] || ""
                : "";
            const isEmailInvalid = isEmail && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
            const phoneValidation =
              isPhoneField && value
                ? validatePhoneNumber(value, formSelections.country, { required: false })
                : null;
            const isPhoneInvalid = Boolean(phoneValidation && !phoneValidation.ok);

            const toggleButton = () => {
              if (isLimitReached) return;
              setFormSelections((prev) => {
                const hadPoll = prev.adActionButtons.includes("poll");
                const updated = prev.adActionButtons.filter(
                  (btn) => btn !== "poll" && allowedSet.has(btn)
                );
                if (!isSelected && updated.length < maxButtons) {
                  updated.push(type as any);
                } else if (isSelected) {
                  const idx = updated.indexOf(type as any);
                  if (idx !== -1) updated.splice(idx, 1);
                }
                if (hadPoll) {
                  updated.push("poll");
                }
                return {
                  ...prev,
                  adActionButtons: updated,
                };
              });
            };

            return (
              <div
                key={type}
                className={`${styles.actionCard} ${isSelected ? styles.actionCardActive : ""} ${
                  isLimitReached ? styles.actionCardDisabled : ""
                }`}
              >
                <div
                  role="button"
                  tabIndex={isLimitReached && !isSelected ? -1 : 0}
                  aria-pressed={isSelected}
                  aria-disabled={isLimitReached && !isSelected}
                  aria-label={`Toggle ${meta.title}`}
                  className={styles.actionCardHeader}
                  onClick={toggleButton}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleButton();
                    }
                  }}
                >
                  <div className={styles.actionIconWrapper}>{meta.icon}</div>

                  <div className={styles.actionTextCol}>
                    <div className={styles.actionCardTitle}>
                      <span>{localizedMeta.title}</span>
                    </div>
                    <span className={styles.actionCardSubtitle}>{localizedMeta.subtitle}</span>
                  </div>

                  <div
                    className={`${styles.actionToggleSwitch} ${
                      isSelected ? styles.actionToggleSwitchActive : ""
                    }`}
                  >
                    <motion.span
                      layout
                      transition={{ type: "spring", stiffness: 500, damping: 30 }}
                      className={`${styles.actionToggleThumb} ${
                        isSelected ? styles.actionToggleThumbActive : ""
                      }`}
                    />
                  </div>
                </div>

                {isSelected && (
                  <div className={styles.actionConfigDrawer}>
                    {type !== "read_more" && (
                      <div className={styles.actionInputContainer}>
                        <span className={styles.actionInputLeadingIcon}>{meta.icon}</span>
                        <input
                          type={isEmail ? "email" : isPhoneField ? "tel" : meta.inputType}
                          inputMode={isPhoneField ? "tel" : undefined}
                          autoComplete={isPhoneField ? "tel" : undefined}
                          maxLength={isPhoneField ? 16 : undefined}
                          placeholder={meta.placeholder}
                          value={value}
                          onChange={(e) => {
                            const nextVal = isPhoneField
                              ? formatPhoneInputLive(e.target.value)
                              : e.target.value;
                            setFormSelections((prev) => ({
                              ...prev,
                              actionDetails: {
                                ...prev.actionDetails,
                                [type]: nextVal,
                              },
                            }));
                          }}
                          onBlur={() => {
                            if (!isPhoneField || !value) return;
                            const normalized = normalizePhoneToE164(value, formSelections.country);
                            if (normalized && normalized !== value) {
                              setFormSelections((prev) => ({
                                ...prev,
                                actionDetails: {
                                  ...prev.actionDetails,
                                  [type]: normalized,
                                },
                              }));
                            }
                          }}
                          className={`${styles.inputBox} ${styles.actionInputStyled} ${
                            isEmailInvalid || isPhoneInvalid ? styles.inputError : ""
                          }`}
                        />
                      </div>
                    )}

                    {isPhoneField && !isPhoneInvalid && (
                      <p style={{ fontSize: "0.74rem", color: "var(--text-muted)", margin: "4px 0 0" }}>
                        {PHONE_FORMAT_HINT}
                      </p>
                    )}

                    <div className={styles.actionPreviewChip}>
                      <span>{t("form.preview", "Preview:")}</span>
                      <span className={styles.actionPreviewButton}>
                        {meta.icon}
                        <span>{meta.previewLabel}</span>
                      </span>
                    </div>

                    {isEmailInvalid && (
                      <p className={styles.error}>{t("ad.invalidEmail", "Please enter a valid email address.")}</p>
                    )}
                    {isPhoneInvalid && phoneValidation && !phoneValidation.ok && (
                      <p className={styles.error}>{phoneValidation.error}</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Interactive Poll CTA (Available across ALL Ad Categories, 2–5 options max) */}
        <div
          className={`${styles.actionCard} ${styles.actionCardSpacedTop} ${
            isPollEnabled ? styles.actionCardActive : ""
          }`}
        >
          <div
            role="button"
            tabIndex={0}
            aria-pressed={isPollEnabled}
            aria-label="Toggle Interactive Poll CTA"
            className={styles.actionCardHeader}
            onClick={handleTogglePoll}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                handleTogglePoll();
              }
            }}
          >
            <div className={styles.actionIconWrapper}>
              <BarChart2 size={18} />
            </div>

            <div className={styles.actionTextCol}>
              <div className={styles.actionCardTitle}>
                <span>{t("ad.pollTitle", "Interactive Poll CTA")}</span>
              </div>
              <span className={styles.actionCardSubtitle}>
                {formatUiTemplate(
                  t("ad.pollSub", "Ask viewers a question ({min}–{max} options max, live vote percentages)"),
                  { min: MIN_POLL_OPTIONS, max: MAX_POLL_OPTIONS }
                )}
              </span>
            </div>

            <div
              className={`${styles.actionToggleSwitch} ${
                isPollEnabled ? styles.actionToggleSwitchActive : ""
              }`}
            >
              <motion.span
                layout
                transition={{ type: "spring", stiffness: 500, damping: 30 }}
                className={`${styles.actionToggleThumb} ${
                  isPollEnabled ? styles.actionToggleThumbActive : ""
                }`}
              />
            </div>
          </div>

          {isPollEnabled && (
            <div className={styles.actionConfigDrawer}>
              <div className={`${styles.formGroup} ${styles.pollFormGroupSpaced}`}>
                <label className={styles.fieldLabelBold}>
                  {t("ad.pollQuestion", "Poll Question")}{" "}
                  <span className={styles.charCount}>
                    {(formSelections.pollQuestion || "").length}/{MAX_POLL_QUESTION_LENGTH}
                  </span>
                </label>
                <input
                  type="text"
                  maxLength={MAX_POLL_QUESTION_LENGTH}
                  placeholder={t("ad.pollQuestionPlaceholder", "e.g. Which feature would you love us to launch next?")}
                  value={formSelections.pollQuestion || ""}
                  onChange={(e) =>
                    setFormSelections((prev) => ({
                      ...prev,
                      pollQuestion: e.target.value.slice(0, MAX_POLL_QUESTION_LENGTH),
                    }))
                  }
                  className={`${styles.inputBox} ${
                    containsLink(formSelections.pollQuestion || "") ? styles.inputError : ""
                  }`}
                />
                {containsLink(formSelections.pollQuestion || "") && (
                  <p className={styles.error}>{t("ad.noLinksError", "Links are not allowed in the poll question.")}</p>
                )}
              </div>

              <div className={`${styles.formGroup} ${styles.pollFormGroupCompact}`}>
                <label className={styles.fieldLabelBold}>
                  {t("ad.pollOptions", "Poll Options")} ({pollOptions.length}/{MAX_POLL_OPTIONS})
                </label>
                <div className={styles.pollOptionsStack}>
                  {pollOptions.map((optVal, idx) => {
                    const hasOptLink = containsLink(optVal);
                    return (
                      <div key={`poll-builder-opt-${idx}`} className={styles.pollOptionEditRow}>
                        <input
                          type="text"
                          maxLength={MAX_POLL_OPTION_LENGTH}
                          placeholder={`${formatUiTemplate(t("ad.pollOptionPlaceholder", "Option {num}"), { num: idx + 1 })} (max ${MAX_POLL_OPTION_LENGTH})`}
                          value={optVal}
                          onChange={(e) => handlePollOptionChange(idx, e.target.value)}
                          className={`${styles.inputBox} ${hasOptLink ? styles.inputError : ""}`}
                        />
                        {pollOptions.length > MIN_POLL_OPTIONS && (
                          <button
                            type="button"
                            className={styles.pollOptionRemoveBtn}
                            onClick={() => handleRemovePollOption(idx)}
                            aria-label={`Remove option ${idx + 1}`}
                            title={t("form.removeFile", "Remove option")}
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className={styles.pollActionsRow}>
                  <button
                    type="button"
                    className={styles.pollAddOptionBtn}
                    onClick={handleAddPollOption}
                    disabled={pollOptions.length >= MAX_POLL_OPTIONS}
                  >
                    <Plus size={14} />
                    <span>
                      {pollOptions.length >= MAX_POLL_OPTIONS
                        ? formatUiTemplate(t("ad.pollMaxReached", "Maximum {max} options reached"), { max: MAX_POLL_OPTIONS })
                        : t("ad.pollAddOption", "Add Option")}
                    </span>
                  </button>
                  <span className={styles.inputHelperText}>
                    {t("ad.pollVoteHint", "Viewers see \"Vote to earn\" until they vote.")}
                  </span>
                </div>
                <div
                  data-testid="poll-frequency-guidance"
                  className={styles.pollFrequencyGuidance}
                >
                  <span className={`${styles.inputHelperText} ${styles.pollFrequencyGuidanceText}`}>
                    {t(
                      "ad.pollFreqGuide",
                      "Each person votes once. Keep frequency at 1x to reach more unique voters, unless you want repeat reminders."
                    )}
                  </span>
                  {Number(formSelections.userFrequencyCap || 1) > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setFormSelections((prev) => ({
                          ...prev,
                          userFrequencyCap: 1,
                        }))
                      }
                      className={styles.pollUseOneXBtn}
                    >
                      {t("ad.pollUseOneX", "Use 1x")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
