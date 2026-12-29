"use client";

import React from "react";
import styles from "../AdCard.module.css";
import Avatar from "../Avatar";
import AdvertiserHoverCard, { type AdvertiserProfileData } from "../AdvertiserHoverCard";
import VerifiedBadge from "../VerifiedBadge";
import AiContentTag from "../AiContentTag";
import AdOptionsMenu, { type AdReportType } from "../AdOptionsMenu";
import type { ActiveAdTranslation } from "./useAdTranslation";
import { isProfileMonetizedBadgeEligible } from "@/lib/utils/profileDisplay";
import type { Ad } from "../AdCard";

export function AdCardAvatarCol({
  ad,
  advertiserProfile,
  effectiveCustomBrandName,
  effectiveCustomLogo,
  brandName,
  isBrandedAdminPost,
  isPlatformPost,
}: {
  ad: Ad;
  advertiserProfile: AdvertiserProfileData | null;
  effectiveCustomBrandName?: string;
  effectiveCustomLogo?: string;
  brandName: string;
  isBrandedAdminPost: boolean;
  isPlatformPost: boolean;
}) {
  return (
    <div className={styles.avatarCol}>
      <AdvertiserHoverCard
        profile={isPlatformPost ? null : advertiserProfile}
        customName={effectiveCustomBrandName || (isPlatformPost ? brandName : undefined)}
        customHandle={
          isBrandedAdminPost && !ad.custom_sponsor_handle ? undefined : ad.custom_sponsor_handle
        }
        customLogo={effectiveCustomLogo}
        isPlatformPost={isPlatformPost}
        userEmail={ad.user_email}
      >
        <div className={styles.avatar}>
          <Avatar
            src={effectiveCustomLogo || (isPlatformPost ? undefined : advertiserProfile?.profileImage)}
            name={brandName}
            email={isPlatformPost ? undefined : ad.user_email}
            size={40}
            alt={brandName}
            gender={isPlatformPost ? null : advertiserProfile?.gender || (ad as any).gender || null}
          />
        </div>
      </AdvertiserHoverCard>
    </div>
  );
}

export function AdCardHeaderRow({
  ad,
  advertiserProfile,
  effectiveCustomBrandName,
  effectiveCustomLogo,
  brandName,
  brandHandle,
  isBrandedAdminPost,
  isPlatformPost,
  isMutualTarget,
  isAlreadyMutual,
  showThreeDotMenu,
  onToggleMenu,
  onDismiss,
  onShowToast,
  onTranslate,
  isTranslated,
  isTranslating,
  translateLanguageLabel,
}: {
  ad: Ad;
  advertiserProfile: AdvertiserProfileData | null;
  effectiveCustomBrandName?: string;
  effectiveCustomLogo?: string;
  brandName: string;
  brandHandle: string;
  isBrandedAdminPost: boolean;
  isPlatformPost: boolean;
  isMutualTarget: boolean;
  isAlreadyMutual: boolean;
  showThreeDotMenu: boolean;
  onToggleMenu: (show: boolean) => void;
  onDismiss: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  onShowToast: (msg: string) => void;
  onTranslate?: () => void;
  isTranslated?: boolean;
  isTranslating?: boolean;
  translateLanguageLabel?: string;
}) {
  const sponsorBadgeText = (() => {
    if (!isPlatformPost && (isMutualTarget || isAlreadyMutual)) return "Mutual Ad";
    const category = (
      ad.ad_type ||
      (Array.isArray(ad.industry) ? ad.industry[0] : ad.industry) ||
      ""
    ).toLowerCase();
    if (category === "politics") return "Politics Ad";
    if (category === "creators_and_artist") return "Creators & Artist Ad";
    if (category === "religion") return "Religious Ad";
    return "Ad";
  })();

  const showVerified = Boolean(
    isPlatformPost ||
      isProfileMonetizedBadgeEligible(
        advertiserProfile
          ? { ...advertiserProfile, email: advertiserProfile.email || ad.user_email }
          : ad.user_email
          ? { email: ad.user_email }
          : null
      )
  );

  return (
    <div className={styles.tweetHeader}>
      <div className={styles.headerLeft}>
        <AdvertiserHoverCard
          profile={isPlatformPost ? null : advertiserProfile}
          customName={effectiveCustomBrandName || (isPlatformPost ? brandName : undefined)}
          customHandle={
            isBrandedAdminPost && !ad.custom_sponsor_handle ? undefined : ad.custom_sponsor_handle
          }
          customLogo={effectiveCustomLogo}
          isPlatformPost={isPlatformPost}
          userEmail={ad.user_email}
        >
          <div className={styles.sponsorNameWrapper}>
            <span className={styles.sponsorName}>{brandName}</span>
            {showVerified && <VerifiedBadge size={14} title="Verified Account" />}
            {brandHandle && <span className={styles.sponsorHandle}>{brandHandle}</span>}
          </div>
        </AdvertiserHoverCard>
        {(ad.is_ai_content || (ad as any).is_ai || (ad as any).isAiContent) && <AiContentTag />}
      </div>

      <div className={styles.headerRightContainer}>
        <span className={styles.sponsorLabel}>{sponsorBadgeText}</span>
        <AdOptionsMenu
          adId={ad.id}
          advertiserEmail={ad.publisher_key || ad.user_email}
          showThreeDotMenu={showThreeDotMenu}
          onToggleMenu={onToggleMenu}
          onDismiss={onDismiss}
          onShowToast={onShowToast}
          onTranslate={onTranslate}
          isTranslated={isTranslated}
          isTranslating={isTranslating}
          translateLanguageLabel={translateLanguageLabel}
        />
      </div>
    </div>
  );
}

export function AdCardCopySection({
  ad,
  isPlainPost,
  formattedAdContent,
  activeTranslation,
  onShowOriginalTranslation,
  canOpenTextReader,
  hasMedia,
  onOpenTextReader,
  onOpenLightboxFirst,
  onReadMoreClick,
}: {
  ad: Ad;
  isPlainPost: boolean;
  formattedAdContent: string;
  activeTranslation?: ActiveAdTranslation | null;
  onShowOriginalTranslation?: () => void;
  canOpenTextReader: boolean;
  hasMedia: boolean;
  onOpenTextReader: () => void;
  onOpenLightboxFirst: () => void;
  onReadMoreClick: (e?: React.MouseEvent) => void;
}) {
  const displayBody = activeTranslation
    ? activeTranslation.body
    : formattedAdContent;
  const displayProductTitle =
    !isPlainPost && ad.ad_type === "product_sales"
      ? activeTranslation
        ? activeTranslation.title
        : ad.product_name
      : undefined;
  const effectiveCanOpenTextReader =
    canOpenTextReader ||
    Boolean(!isPlainPost && ad.ad_type !== "product_sales" && displayBody.length > 220);
  const displayProductBody =
    !isPlainPost && ad.ad_type === "product_sales"
      ? activeTranslation
        ? activeTranslation.body
        : ad.ad_content
        ? ad.ad_content.trim().charAt(0).toUpperCase() + ad.ad_content.trim().slice(1)
        : ""
      : "";
  const copyLang = activeTranslation ? activeTranslation.targetLang : undefined;
  const copyDir = activeTranslation ? activeTranslation.dir : undefined;
  const copyTranslateAttr = activeTranslation ? "no" : undefined;

  return (
    <>
      {isPlainPost && ad.title && (
        <h4 className={styles.plainAnnouncementTitle}>{ad.title}</h4>
      )}

      {!isPlainPost && ad.ad_type === "product_sales" && (
        <>
          {displayProductTitle && (
            <h4
              className={styles.productNameTitle}
              lang={copyLang}
              dir={copyDir}
              translate={copyTranslateAttr}
            >
              {displayProductTitle}
            </h4>
          )}
          {displayProductBody && (
            <p
              className={styles.productDescriptionText}
              lang={copyLang}
              dir={copyDir}
              translate={copyTranslateAttr}
            >
              {displayProductBody}
            </p>
          )}
        </>
      )}

      {(isPlainPost || ad.ad_type !== "product_sales") && (
        <p
          className={`${styles.adText} ${
            !isPlainPost && (effectiveCanOpenTextReader || hasMedia) ? styles.adTextClickable : ""
          }`}
          lang={copyLang}
          dir={copyDir}
          translate={copyTranslateAttr}
          onClick={(e) => {
            if (isPlainPost) return;
            if (effectiveCanOpenTextReader) {
              e.stopPropagation();
              onOpenTextReader();
              onReadMoreClick(e);
            } else if (hasMedia) {
              e.stopPropagation();
              onOpenLightboxFirst();
            }
          }}
          title={
            !isPlainPost
              ? effectiveCanOpenTextReader
                ? "Click to read full post"
                : hasMedia
                ? "Click to view media"
                : undefined
              : undefined
          }
        >
          {!isPlainPost && displayBody.length > 220
            ? `${displayBody.slice(0, 220)}...`
            : displayBody}
          {!isPlainPost &&
            (displayBody.length > 220 || ad.ad_action_buttons?.includes("read_more")) && (
              <button
                type="button"
                className={styles.inlineReadMoreBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenTextReader();
                  onReadMoreClick(e);
                }}
              >
                Read more
              </button>
            )}
        </p>
      )}

      {!isPlainPost && activeTranslation && (
        <div className={styles.translationMetaBar} translate="no" lang="en" dir="ltr">
          <span>
            Translated to {activeTranslation.languageName}
            {activeTranslation.isBeta ? " (Beta)" : ""}
            {activeTranslation.wasTruncated ? " · First 1,500 chars" : ""}
          </span>
          {onShowOriginalTranslation && (
            <button
              type="button"
              className={styles.translationToggleBtn}
              onClick={(e) => {
                e.stopPropagation();
                onShowOriginalTranslation();
              }}
            >
              Show original
            </button>
          )}
        </div>
      )}
    </>
  );
}
