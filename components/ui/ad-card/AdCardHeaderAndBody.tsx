"use client";

import React from "react";
import styles from "../AdCard.module.css";
import Avatar from "../Avatar";
import AdvertiserHoverCard, { type AdvertiserProfileData } from "../AdvertiserHoverCard";
import VerifiedBadge from "../VerifiedBadge";
import AiContentTag from "../AiContentTag";
import AdOptionsMenu, { type AdReportType } from "../AdOptionsMenu";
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
        profile={advertiserProfile}
        customName={effectiveCustomBrandName}
        customHandle={
          isBrandedAdminPost && !ad.custom_sponsor_handle ? undefined : ad.custom_sponsor_handle
        }
        customLogo={effectiveCustomLogo}
        isPlatformPost={isPlatformPost}
        userEmail={ad.user_email}
      >
        <div className={styles.avatar}>
          <Avatar
            src={effectiveCustomLogo || advertiserProfile?.profileImage}
            name={brandName}
            email={ad.user_email}
            size={40}
            alt={brandName}
            gender={advertiserProfile?.gender || (ad as any).gender || null}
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
}) {
  const sponsorBadgeText = (() => {
    if (isMutualTarget || isAlreadyMutual) return "Mutual Ad";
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
          profile={advertiserProfile}
          customName={effectiveCustomBrandName}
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
        />
      </div>
    </div>
  );
}

export function AdCardCopySection({
  ad,
  isPlainPost,
  formattedAdContent,
  canOpenTextReader,
  hasMedia,
  onOpenTextReader,
  onOpenLightboxFirst,
  onReadMoreClick,
}: {
  ad: Ad;
  isPlainPost: boolean;
  formattedAdContent: string;
  canOpenTextReader: boolean;
  hasMedia: boolean;
  onOpenTextReader: () => void;
  onOpenLightboxFirst: () => void;
  onReadMoreClick: () => void;
}) {
  return (
    <>
      {isPlainPost && ad.title && (
        <h4 className={styles.plainAnnouncementTitle}>{ad.title}</h4>
      )}

      {!isPlainPost && ad.ad_type === "product_sales" && (
        <>
          {ad.product_name && <h4 className={styles.productNameTitle}>{ad.product_name}</h4>}
          {ad.ad_content && (
            <p className={styles.productDescriptionText}>
              {ad.ad_content.trim().charAt(0).toUpperCase() + ad.ad_content.trim().slice(1)}
            </p>
          )}
        </>
      )}

      {(isPlainPost || ad.ad_type !== "product_sales") && (
        <p
          className={`${styles.adText} ${
            !isPlainPost && (canOpenTextReader || hasMedia) ? styles.adTextClickable : ""
          }`}
          onClick={(e) => {
            if (isPlainPost) return;
            if (canOpenTextReader) {
              e.stopPropagation();
              onOpenTextReader();
              onReadMoreClick();
            } else if (hasMedia) {
              e.stopPropagation();
              onOpenLightboxFirst();
            }
          }}
          title={
            !isPlainPost
              ? canOpenTextReader
                ? "Click to read full post"
                : hasMedia
                ? "Click to view media"
                : undefined
              : undefined
          }
        >
          {!isPlainPost && formattedAdContent.length > 220
            ? `${formattedAdContent.slice(0, 220)}...`
            : formattedAdContent}
          {!isPlainPost &&
            (formattedAdContent.length > 220 || ad.ad_action_buttons?.includes("read_more")) && (
              <button
                type="button"
                className={styles.inlineReadMoreBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenTextReader();
                  onReadMoreClick();
                }}
              >
                Read more
              </button>
            )}
        </p>
      )}
    </>
  );
}
