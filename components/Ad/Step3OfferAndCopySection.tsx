"use client";

import React, { useState } from "react";
import { Upload, X, Loader2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { uploadAdminMediaAsset } from "@/components/AdminDashboardClient/adminDirectUploadHelper";

import CustomSelect from "@/components/ui/CustomSelect";
import {
  AdFormSelections,
  getCtaIcon,
  containsLink,
} from "./types";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import { getCurrencyConfig } from "@/lib/utils/currency";
import baseStyles from "./page.module.css";
import creativeStyles from "./Step3Creative.module.css";

const styles = { ...baseStyles, ...creativeStyles };

interface Step3OfferAndCopySectionProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  adType: string;
  isAdmin: boolean;
  country?: string | null;
}

const PRODUCT_CTA_OPTIONS = [
  "None",
  "Buy",
  "Shop",
  "Order",
  "Book",
  "Reserve",
  "Apply",
  "Comment",
  "Join",
  "Learn More",
  "Visit Website",
  "Custom",
];

const ENGAGEMENT_CTA_OPTIONS = [
  "None",
  "Comment",
  "Vote",
  "Donate",
  "Volunteer",
  "Book",
  "Reserve",
  "Apply",
  "Order",
  "Buy",
  "Shop",
  "Join",
  "Learn More",
  "Visit Website",
  "Custom",
];

const PRESET_CTA_SET = new Set([
  ...PRODUCT_CTA_OPTIONS.filter((c) => c !== "Custom"),
  ...ENGAGEMENT_CTA_OPTIONS.filter((c) => c !== "Custom"),
]);

function clampToMaxWords(rawText: string, maxWords: number) {
  const regex = /\S+/g;
  let match: RegExpExecArray | null;
  let count = 0;
  let cutIndex = rawText.length;
  let exceeded = false;

  while ((match = regex.exec(rawText)) !== null) {
    count++;
    if (count === maxWords) {
      cutIndex = match.index + match[0].length;
    } else if (count > maxWords) {
      exceeded = true;
      break;
    }
  }

  if (exceeded) {
    return { text: rawText.slice(0, cutIndex), wordCount: maxWords };
  }
  if (count === maxWords && rawText.length > cutIndex + 1) {
    return { text: rawText.slice(0, cutIndex + 1), wordCount: maxWords };
  }
  return { text: rawText, wordCount: count };
}

export default function Step3OfferAndCopySection({
  formSelections,
  setFormSelections,
  adType,
  isAdmin,
  country,
}: Step3OfferAndCopySectionProps) {
  const { t } = useI18n();
  const [uploadingSponsorLogo, setUploadingSponsorLogo] = useState(false);
  const currencyConfig = getCurrencyConfig(country);

  const handleSponsorLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    inputEl.value = "";
    if (!file) return;
    const isImage =
      file.type.startsWith("image/") ||
      /\.(jpg|jpeg|png|webp|gif|svg)$/i.test(file.name);
    if (!isImage) {
      showAppleAlert("Please select a valid image file for the logo.", "warning");
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      showAppleAlert("Logo image must be smaller than 8 MB.", "warning");
      return;
    }
    setUploadingSponsorLogo(true);
    try {
      const uploadedUrl = await uploadAdminMediaAsset(
        file,
        "ad-media",
        `${Date.now()}_sponsor_logo`
      );
      if (!uploadedUrl) throw new Error("Logo upload returned an empty URL.");
      setFormSelections((prev) => ({ ...prev, customSponsorLogo: uploadedUrl }));
    } catch (err: any) {
      showAppleAlert(err?.message || "Failed to upload custom logo.", "warning");
    } finally {
      setUploadingSponsorLogo(false);
    }
  };

  const isWebsiteLinkAllowed = isCtaButtonAllowedForCategory(adType, "website");
  const isLongFormAllowed =
    adType !== "product_sales" &&
    isCtaButtonAllowedForCategory(adType, "read_more") &&
    (formSelections.adMediaType === "text" ||
      formSelections.adActionButtons.includes("read_more"));

  const wordMatches = formSelections.adContent.trim().match(/\S+/g);
  const wordCount = wordMatches ? wordMatches.length : 0;
  const charLimit = adType === "product_sales" ? 200 : 220;

  return (
    <>
      {isAdmin && (
        <div className={`${styles.modernSectionCard} ${styles.adminPrivilegeCard}`}>
          <div className={`${styles.modernSectionHeader} ${styles.adminPrivilegeHeader}`}>
            <span className={`${styles.modernSectionTitle} ${styles.adminPrivilegeTitle}`}>
               Admin Privilege: Custom Branding
            </span>
            <span className={`${styles.modernSectionBadge} ${styles.adminPrivilegeBadge}`}>
              Free Publishing Active
            </span>
          </div>
          <div className={styles.modernSectionBody}>
            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>Custom Brand Name (Optional)</label>
              <input
                type="text"
                maxLength={60}
                placeholder="e.g. Paayh, Admin, Team (blank = Paayh)"
                value={formSelections.customSponsorName}
                onChange={(e) => setFormSelections((prev) => ({ ...prev, customSponsorName: e.target.value }))}
                className={styles.inputBox}
              />
            </div>
            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>Custom Handle (Optional)</label>
              <input
                type="text"
                maxLength={60}
                placeholder="e.g. @paayh (optional)"
                value={formSelections.customSponsorHandle}
                onChange={(e) => setFormSelections((prev) => ({ ...prev, customSponsorHandle: e.target.value }))}
                className={styles.inputBox}
              />
            </div>
            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>Custom Logo (Upload or URL)</label>
              <div className={styles.sponsorLogoRow}>
                <label
                  className={`${styles.sponsorLogoUploadBtn} ${
                    uploadingSponsorLogo ? styles.sponsorLogoUploadBtnDisabled : ""
                  }`}
                >
                  {uploadingSponsorLogo ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Upload size={14} />
                  )}
                  <span>{uploadingSponsorLogo ? "Uploading..." : "Choose Logo Image..."}</span>
                  <input
                    type="file"
                    accept="image/*"
                    disabled={uploadingSponsorLogo}
                    onChange={handleSponsorLogoUpload}
                    className={styles.hiddenFileInput}
                  />
                </label>
                {formSelections.customSponsorLogo?.trim() && (
                  <div className={styles.sponsorLogoPreviewWrap}>
                    <img
                      src={formSelections.customSponsorLogo.trim()}
                      alt="Custom sponsor logo preview"
                      className={styles.sponsorLogoPreviewImg}
                    />
                    <button
                      type="button"
                      onClick={() => setFormSelections((prev) => ({ ...prev, customSponsorLogo: "" }))}
                      className={styles.sponsorLogoClearBtn}
                    >
                      <X size={13} /> Clear
                    </button>
                  </div>
                )}
              </div>
              <input
                type="text"
                placeholder="https://... (or upload image above)"
                value={formSelections.customSponsorLogo || ""}
                onChange={(e) => setFormSelections((prev) => ({ ...prev, customSponsorLogo: e.target.value }))}
                className={styles.inputBox}
              />
            </div>
          </div>
        </div>
      )}

      {adType === "product_sales" ? (
        <div className={styles.modernSectionCard}>
          <div className={styles.modernSectionHeader}>
            <span className={styles.modernSectionTitle}>{t("ad.productOffer", "Product Offer")}</span>
            <span className={styles.modernSectionBadge}>{formSelections.productCtaType || "Buy"}</span>
          </div>
          <div className={styles.modernSectionBody}>
            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>
                {t("ad.productName", "Product Name")}{" "}
                <span className={styles.charCount}>{formSelections.productName.length}/80</span>
              </label>
              <input
                type="text"
                maxLength={80}
                value={formSelections.productName}
                placeholder={t("ad.productNamePlaceholder", "Enter product name (max 80 characters)")}
                onChange={(e) =>
                  setFormSelections((prev) => ({
                    ...prev,
                    productName: e.target.value,
                  }))
                }
                className={styles.inputBox}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>
                {t("ad.productPriceLabel", "Product Price")} ({currencyConfig.symbol})
              </label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={formSelections.productPrice}
                placeholder={
                  currencyConfig.code === "USD"
                    ? "Enter product price in USD"
                    : t("ad.productPricePlaceholder", "Enter product price in Naira")
                }
                onChange={(e) =>
                  setFormSelections((prev) => ({
                    ...prev,
                    productPrice: e.target.value,
                  }))
                }
                className={`${styles.inputBox} ${styles.priceCompactInput}`}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>{t("ad.actionButton", "Action Button")}</label>
              <CustomSelect
                value={
                  formSelections.productCtaType && !PRESET_CTA_SET.has(formSelections.productCtaType)
                    ? "Custom"
                    : formSelections.productCtaType || "Buy"
                }
                onChange={(val) =>
                  setFormSelections((prev) => ({
                    ...prev,
                    productCtaType: val === "Custom" ? "" : val,
                    ...(val === "None" ? { productCtaLink: "" } : {}),
                  }))
                }
                options={PRODUCT_CTA_OPTIONS.map((cta) => ({
                  value: cta,
                  label: cta,
                  icon: getCtaIcon(cta),
                }))}
                placeholder={t("ad.selectPrimaryCta", "Select Primary CTA")}
              />
              {(formSelections.productCtaType === "" ||
                (formSelections.productCtaType && !PRESET_CTA_SET.has(formSelections.productCtaType))) && (
                <div className={styles.customCtaInputWrap}>
                  <input
                    type="text"
                    maxLength={10}
                    value={formSelections.productCtaType}
                    placeholder={t("ad.customBtnPlaceholder", "Custom button label (max 10 chars)")}
                    onChange={(e) =>
                      setFormSelections((prev) => ({
                        ...prev,
                        productCtaType: e.target.value.slice(0, 10),
                      }))
                    }
                    className={styles.inputBox}
                  />
                  <span className={styles.inputHelperText}>
                    {(formSelections.productCtaType || "").length}/10 {t("ad.charsUnit", "chars")}
                  </span>
                </div>
              )}
              {formSelections.productCtaType !== "None" && (
                <div className={styles.ctaPreviewRow}>
                  <span className={styles.ctaPreviewLabel}>{t("form.preview", "Preview:")}</span>
                  <span className={styles.ctaPreviewBtn}>
                    {getCtaIcon(formSelections.productCtaType || "Buy")}
                    <span>{formSelections.productCtaType || "Buy"}</span>
                  </span>
                </div>
              )}
            </div>

            {formSelections.productCtaType !== "None" && (
            <div className={styles.formGroup}>
              <div className={styles.ctaLabelRow}>
                <label className={styles.fieldLabelBold}>{t("ad.targetUrl", "Target URL (https://)")}</label>
              </div>
              <input
                type="text"
                value={formSelections.productCtaLink}
                placeholder={t("ad.targetUrlPlaceholder", "https://yourwebsite.com/product-page")}
                onChange={(e) =>
                  setFormSelections((prev) => ({
                    ...prev,
                    productCtaLink: e.target.value,
                  }))
                }
                className={`${styles.inputBox} ${
                  formSelections.productCtaLink && !formSelections.productCtaLink.startsWith("https://")
                    ? styles.inputError
                    : ""
                }`}
              />
              {formSelections.productCtaLink && !formSelections.productCtaLink.startsWith("https://") && (
                <p className={styles.error}>{t("ad.httpsError", "The link must be a secure link starting with https://")}</p>
              )}
            </div>
            )}
          </div>
        </div>
      ) : isWebsiteLinkAllowed ? (
        <div className={styles.modernSectionCard}>
          <div className={styles.modernSectionHeader}>
            <span className={styles.modernSectionTitle}>{t("ad.callToAction", "Call to Action")}</span>
            <span className={styles.modernSectionBadge}>{formSelections.productCtaType || "Comment"}</span>
          </div>
          <div className={styles.modernSectionBody}>
            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>{t("ad.buttonType", "Button Type")}</label>
              <CustomSelect
                value={
                  formSelections.productCtaType && !PRESET_CTA_SET.has(formSelections.productCtaType)
                    ? "Custom"
                    : formSelections.productCtaType || "Comment"
                }
                onChange={(val) =>
                  setFormSelections((prev) => ({
                    ...prev,
                    productCtaType: val === "Custom" ? "" : val,
                    ...(val === "None" ? { productCtaLink: "" } : {}),
                  }))
                }
                options={ENGAGEMENT_CTA_OPTIONS.map((cta) => ({
                  value: cta,
                  label: cta,
                  icon: getCtaIcon(cta),
                }))}
                placeholder={t("ad.selectEngagementCta", "Select Engagement Action")}
              />
              {(formSelections.productCtaType === "" ||
                (formSelections.productCtaType && !PRESET_CTA_SET.has(formSelections.productCtaType))) && (
                <div className={styles.customCtaInputWrap}>
                  <input
                    type="text"
                    maxLength={10}
                    value={formSelections.productCtaType}
                    placeholder={t("ad.customBtnPlaceholder", "Custom button label (max 10 chars)")}
                    onChange={(e) =>
                      setFormSelections((prev) => ({
                        ...prev,
                        productCtaType: e.target.value.slice(0, 10),
                      }))
                    }
                    className={styles.inputBox}
                  />
                  <span className={styles.inputHelperText}>
                    {(formSelections.productCtaType || "").length}/10 {t("ad.charsUnit", "chars")}
                  </span>
                </div>
              )}
              {formSelections.productCtaType !== "None" && (
                <div className={styles.ctaPreviewRow}>
                  <span className={styles.ctaPreviewLabel}>{t("form.preview", "Preview:")}</span>
                  <span className={styles.ctaPreviewBtn}>
                    {getCtaIcon(formSelections.productCtaType || "Comment")}
                    <span>{formSelections.productCtaType || "Comment"}</span>
                  </span>
                </div>
              )}
            </div>

            {formSelections.productCtaType !== "None" && (
            <div className={styles.formGroup}>
              <label className={styles.fieldLabelBold}>
                {t("ad.ctaLinkLabel", "CTA Target Link (WhatsApp, Chat App, Email or Website)")}
              </label>
              <input
                type="text"
                value={formSelections.productCtaLink}
                placeholder="e.g. https://wa.me/234... or https://chat.whatsapp.com/... or https://yourlink.com"
                onChange={(e) =>
                  setFormSelections((prev) => ({
                    ...prev,
                    productCtaLink: e.target.value,
                  }))
                }
                className={`${styles.inputBox} ${
                  formSelections.productCtaLink &&
                  !formSelections.productCtaLink.startsWith("https://") &&
                  !formSelections.productCtaLink.startsWith("http://") &&
                  !formSelections.productCtaLink.startsWith("mailto:")
                    ? styles.inputError
                    : ""
                }`}
              />
              <span className={styles.inputHelperText}>{t("ad.ctaLinkHelper", "Destination link for viewers who tap this button.")}</span>
              {formSelections.productCtaLink &&
                !formSelections.productCtaLink.startsWith("https://") &&
                !formSelections.productCtaLink.startsWith("http://") &&
                !formSelections.productCtaLink.startsWith("mailto:") && (
                  <p className={styles.error}>
                    {t("ad.httpsError", "Please enter a valid link starting with https:// or mailto:")}
                  </p>
                )}
            </div>
            )}
          </div>
        </div>
      ) : null}

      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>
            {adType === "product_sales"
              ? t("ad.productDescTitle", "Product Description")
              : t("ad.adCopyTitle", "Ad Message Copy")}
          </span>
          <span className={styles.modernSectionBadge}>
            {isLongFormAllowed
              ? `${wordCount.toLocaleString()} / 1,500 ${t("ad.wordsUnit", "words")}`
              : `${formSelections.adContent.length} / ${charLimit} ${t("ad.charsUnit", "chars")}`}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <div className={styles.formGroup}>
            <div className={styles.textareaContainerWithCounter}>
              <textarea
                maxLength={isLongFormAllowed ? undefined : charLimit}
                rows={isLongFormAllowed ? 5 : 3}
                value={formSelections.adContent}
                placeholder={
                  adType === "product_sales"
                    ? t("ad.productDescPlaceholder", "Write product description here (no links allowed)")
                    : t("ad.adCopyPlaceholder", "Ad message here")
                }
                onChange={(e) => {
                  let nextVal = e.target.value;
                  if (isLongFormAllowed) {
                    const clamped = clampToMaxWords(nextVal, 1500);
                    nextVal = clamped.text;
                  } else if (nextVal.length > charLimit) {
                    nextVal = nextVal.slice(0, charLimit);
                  }
                  setFormSelections((prev) => ({
                    ...prev,
                    adContent: nextVal,
                  }));
                }}
                className={`${styles.inputBox} ${styles.textareaAutoResize} ${
                  containsLink(formSelections.adContent) ? styles.inputError : ""
                }`}
              />
            </div>
            <div className={styles.copyMeterTrack} aria-hidden="true">
              <div
                className={`${styles.copyMeterFill} ${
                  containsLink(formSelections.adContent) ||
                  (isLongFormAllowed ? wordCount >= 1450 : formSelections.adContent.length >= charLimit - 10)
                    ? styles.copyMeterFillWarn
                    : ""
                }`}
                style={{
                  width: `${Math.min(
                    100,
                    isLongFormAllowed
                      ? (wordCount / 1500) * 100
                      : (formSelections.adContent.length / charLimit) * 100
                  )}%`,
                }}
              />
            </div>
            {containsLink(formSelections.adContent) && (
              <p className={styles.error}>{t("ad.noLinksError", "Links are not allowed in the ad content.")}</p>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
