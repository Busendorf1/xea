"use client";

import React, { useEffect, useRef, useState } from "react";
import { Eye, Coins, UserPlus, Phone, Globe, Mail, Video, MessageCircle, Smartphone } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import { useI18n } from "@/lib/i18n/I18nProvider";
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  type ProfileDisplayLike,
} from "../../lib/utils/profileDisplay";
import styles from "../Adreview/page.module.css"; // Your CSS module
import { sanitizeSafeHttpHref } from "@/lib/utils/adShare";

interface AdPreviewCardProps {
  mediaFiles: File[];
  mediaType: "text" | "image" | "video" | "mixed" | "";
  existingMedia?: string;
  actionButtons: string[];
  actionDetails: Record<string, string>;
  adContent: string;
  displayMutualButton?: boolean;
  adType?: string;
  productName?: string;
  productPrice?: string | number;
  productCtaType?: string;
  productCtaLink?: string;
  sponsorLogo?: string | null;
  sponsorName?: string;
  sponsorHandle?: string;
  sponsorEmail?: string | null;
  sponsorGender?: string | null;
  isVerified?: boolean;
  userProfile?: ProfileDisplayLike | null;
}

const AdPreviewCard: React.FC<AdPreviewCardProps> = ({
  mediaFiles = [],
  mediaType = "text",
  existingMedia = "",
  actionButtons = [],
  actionDetails = {},
  adContent = "",
  displayMutualButton = false,
  adType = "",
  productName = "",
  productPrice = "",
  productCtaType = "Buy",
  productCtaLink = "",
  sponsorLogo,
  sponsorName,
  sponsorHandle,
  sponsorEmail,
  sponsorGender,
  isVerified = false,
  userProfile = null,
}) => {
  const { t } = useI18n();
  const [mediaURLs, setMediaURLs] = useState<string[]>([]);
  const [isTextExpanded, setIsTextExpanded] = useState(false);

  useEffect(() => {
    if (mediaFiles && mediaFiles.length > 0) {
      const urls = mediaFiles.map((file) => URL.createObjectURL(file));
      setMediaURLs(urls);

      return () => {
        urls.forEach((url) => URL.revokeObjectURL(url));
      };
    } else if (existingMedia && existingMedia.trim() && existingMedia.toLowerCase() !== "text") {
      setMediaURLs(existingMedia.split(",").map((s) => s.trim()).filter(Boolean));
    } else {
      setMediaURLs([]);
    }
  }, [mediaFiles, existingMedia]);

  const getIcon = (type: string) => {
    switch (type) {
      case "phone":
        return <Phone size={14} />;
      case "whatsapp":
        return <MessageCircle size={14} />;
      case "website":
        return <Globe size={14} />;
      case "email":
        return <Mail size={14} />;
      case "ios":
        return <Smartphone size={14} />;
      case "android":
        return <Smartphone size={14} />;
      case "watch_now":
        return <Video size={14} />;
      default:
        return null;
    }
  };

  const getHref = (type: string) => {
    switch (type) {
      case "phone":
        return `tel:${actionDetails?.[type] || ""}`;
      case "whatsapp":
        return `https://wa.me/${actionDetails?.[type] || ""}`;
      case "email":
        return `mailto:${actionDetails?.[type] || ""}`;
      case "website":
      case "ios":
      case "android":
      case "watch_now": {
        const val = String(actionDetails?.[type] || "").replace(/[\u0000-\u001F\u007F]+/g, "").trim();
        if (!val || val.startsWith("//")) return "#";
        const schemeMatch = val.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
        if (schemeMatch) {
          const scheme = schemeMatch[1].toLowerCase();
          return scheme === "http" || scheme === "https" ? val : "#";
        }
        return `https://${val}`;
      }
      default:
        return "#";
    }
  };

  const formatCurrency = (amount: number | string) => {
    const val = typeof amount === "string" ? parseFloat(amount) : amount;
    return isNaN(val) ? "₦0.00" : "₦" + val.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };

  const isFirstVideo = Boolean(
    mediaFiles[0]
      ? mediaFiles[0].type.startsWith("video/") || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(mediaFiles[0].name)
      : (mediaURLs[0] && /\.(mp4|webm|mov|avi|mkv|3gp|m3u8)$/i.test(mediaURLs[0]))
  );
  const [baseAspectRatio, setBaseAspectRatio] = useState<number>(() => (isFirstVideo ? 16 / 9 : 1.0));
  const mediaContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mediaContainerRef.current) {
      mediaContainerRef.current.style.aspectRatio = `${baseAspectRatio}`;
    }
  }, [baseAspectRatio, mediaURLs.length]);

  const effectiveLogo = resolveUserLogoUrl(sponsorLogo, userProfile);
  const effectiveName = sponsorName || (userProfile ? resolvePublisherDisplayName({ profile: userProfile, email: sponsorEmail }) : undefined);
  const effectiveHandle = sponsorHandle || (userProfile ? resolvePublisherHandle(undefined, userProfile, sponsorEmail) : undefined);
  const effectiveEmail = sponsorEmail || userProfile?.email || null;
  const effectiveGender = sponsorGender || userProfile?.gender || null;
  const effectiveIsVerified = Boolean(
    isVerified ||
      isProfileMonetizedBadgeEligible(
        userProfile
          ? { ...userProfile, email: userProfile.email || effectiveEmail }
          : effectiveEmail
            ? { email: effectiveEmail }
            : null
      )
  );
  const hasSponsorHeader = Boolean(
    effectiveLogo || effectiveName || effectiveHandle || effectiveEmail || effectiveIsVerified
  );

  return (
    <div className={styles.card}>
      {hasSponsorHeader && (
        <div className={styles.previewSponsorHeader}>
          <div className={styles.previewSponsorAvatarRow}>
            <Avatar
              src={effectiveLogo}
              name={effectiveName}
              email={effectiveEmail}
              size={40}
              gender={effectiveGender}
              alt={effectiveName || "Sponsor logo"}
            />
            <div className={styles.previewSponsorMeta}>
              <div className={styles.previewSponsorNameRow}>
                <span className={styles.previewSponsorName}>
                  {effectiveName || "Advertiser"}
                </span>
                {effectiveIsVerified && <VerifiedBadge size={14} title="Verified Account" />}
              </div>
              {effectiveHandle && (
                <span className={styles.previewSponsorHandle}>{effectiveHandle}</span>
              )}
            </div>
          </div>
          <span className={styles.previewSponsorBadge}>{t("ad.sponsored", "Sponsored")}</span>
        </div>
      )}

      {/* Product Name & Description (if product sales) */}
      {adType === "product_sales" && (
        <>
          <h4 className={styles.productNameTitle}>{productName || t("ad.productName", "Product Name")}</h4>
          {adContent && (
            <p className={styles.productDescriptionText}>
              {adContent}
            </p>
          )}
        </>
      )}

      {/* Media Preview (only if there are media URLs) */}
      {mediaURLs.length > 0 && (
        <div
          ref={mediaContainerRef}
          className={`${styles.mediaRowContainer} ${isFirstVideo ? styles.mediaRowVideoDefault : styles.mediaRowSquareDefault}`}
        >
          {mediaURLs.map((url, index) => {
            const file = mediaFiles[index];
            const isItemVideo = file
              ? file.type.startsWith("video/") || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(file.name)
              : /\.(mp4|webm|mov|avi|mkv|3gp|m3u8)$/i.test(url);

            return (
              <div key={`${url}-${index}`} className={styles.mediaRowItem}>
                {isItemVideo ? (
                  <video
                    src={url}
                    autoPlay
                    loop
                    muted
                    controls
                    playsInline
                    onLoadedMetadata={(e) => {
                      if (index === 0) {
                        const v = e.currentTarget;
                        if (v.videoWidth && v.videoHeight) {
                          const rawRatio = v.videoWidth / v.videoHeight;
                          const clamped = Math.min(Math.max(rawRatio, 0.8), 1.777);
                          setBaseAspectRatio(clamped);
                        }
                      }
                    }}
                  />
                ) : (
                  <img
                    src={url}
                    alt={adContent || "Ad Preview"}
                    onLoad={(e) => {
                      if (index === 0) {
                        const img = e.currentTarget;
                        if (img.naturalWidth && img.naturalHeight) {
                          const rawRatio = img.naturalWidth / img.naturalHeight;
                          const clamped = Math.min(Math.max(rawRatio, 0.8), 1.777);
                          setBaseAspectRatio(clamped);
                        }
                      }
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Product Description / Ad Content (if NOT product sales) */}
      {adType !== "product_sales" && (
        <p className={styles.adText}>
          {adContent.length > 240 && !isTextExpanded
            ? `${adContent.slice(0, 240)}... `
            : adContent || t("ad.adCopyTitle", "Ad Message")}
          {adContent.length > 240 && (
            <button
              type="button"
              onClick={() => setIsTextExpanded((prev) => !prev)}
              className={styles.readMoreBtn}
            >
              {isTextExpanded ? t("common.readLess", "Show less") : t("common.readMore", "Read more")}
            </button>
          )}
        </p>
      )}

      {/* Action Bar / Buttons */}
      {adType === "product_sales" ? (
        <div className={styles.productSalesActionBar}>
          {/* Left side: Price & CTA button */}
          <div className={styles.productLeftGroup}>
            <span className={styles.productPriceText}>
              {formatCurrency(productPrice || 0)}
            </span>
            <a
              href={productCtaLink ? sanitizeSafeHttpHref(productCtaLink) : "#"}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.productCtaButton}
            >
              {productCtaType || "Buy"}
            </a>
          </div>

          {/* Middle: Secondary buttons */}
          <div className={styles.productMiddleGroup}>
            {actionButtons.map((type) => (
              <a
                key={`${type}-${actionDetails?.[type] || ""}`}
                href={getHref(type)}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.productActionButton}
                aria-label={`Contact via ${type}`}
                title={type}
              >
                {getIcon(type)}
              </a>
            ))}
          </div>

          {/* Right Group: Live Preview interaction buttons */}
          <div className={styles.productRightGroup}>
            <button className={styles.seenBtn} type="button">
              <Eye size={11} strokeWidth={2} />
              <span>{t("engage.seen", "Seen")}</span>
            </button>
            <button className={styles.earnBtn} type="button" disabled>
              <Coins size={11} strokeWidth={2} />
              <span>{t("engage.earn", "Earn+")}</span>
            </button>
            {displayMutualButton && (
              <button className={styles.mutualBtn} type="button" disabled>
                <UserPlus size={11} strokeWidth={2} />
                <span>{t("engage.mutual", "Mutual+")}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className={styles.actionButtons}>
            {productCtaLink && (
              <a
                href={sanitizeSafeHttpHref(productCtaLink)}
                target="_blank"
                rel="noopener noreferrer"
                className={`${styles.productCtaButton} ${styles.productCtaButtonMargin}`}
              >
                {productCtaType || "Comment"}
              </a>
            )}
            {actionButtons.map((type) => (
              <a
                key={`${type}-${actionDetails?.[type] || ""}`}
                href={getHref(type)}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.iconButton}
                aria-label={`Contact via ${type}`}
                title={type}
              >
                {getIcon(type)}
              </a>
            ))}
          </div>

          {/* Mutual+ Button Preview */}
          {adType !== "product_sales" && displayMutualButton && (
            <div className={styles.mutualPreview}>
              <button className={styles.mutualPreviewBtn} type="button">
                {t("engage.mutual", "Mutual+")}
              </button>
              <span className={styles.mutualPreviewNote}>
                {t("ad.mutualPreviewNote", "Viewers will see this button and can add you as a mutual")}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default AdPreviewCard;
