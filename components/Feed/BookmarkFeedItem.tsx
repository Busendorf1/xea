"use client";

import React, { useState } from "react";
import { BookmarkMinus, Pin } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import type { Ad } from "@/components/ui/AdCard";
import type { AdvertiserProfileData } from "@/components/ui/AdvertiserHoverCard";
import type { BuyerPitchSummary } from "@/lib/bookmarks/pitchService";
import { PITCH_READ_MORE_THRESHOLD } from "@/lib/bookmarks/pitchValidation";
import { useInlineTranslation } from "@/components/ui/useInlineTranslation";
import PitchOptionsMenu from "@/components/ui/PitchOptionsMenu";
import { useI18n } from "@/lib/i18n/I18nProvider";
import {
  isEmailLikeString,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
} from "@/lib/utils/profileDisplay";
import styles from "./BookmarksFeed.module.css";

export interface BookmarkedAdRecord extends Ad {
  bookmarked_at?: string;
  bookmark_message?: {
    id: string;
    message: string;
    created_at: string;
  } | null;
  pitch_request?: BuyerPitchSummary | null;
}

export function formatBookmarkMessageTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    const ms = d.getTime();
    if (Number.isNaN(ms)) return "";
    const diffSec = Math.floor((Date.now() - ms) / 1000);
    if (diffSec >= 0 && diffSec < 60) return "just now";
    if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
    if (diffSec >= 3600 && diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
    if (diffSec >= 86400 && diffSec < 604800) return `${Math.floor(diffSec / 86400)}d`;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

interface BookmarkItemFooterProps {
  ad: BookmarkedAdRecord;
  advertiserProfile?: AdvertiserProfileData | null;
  isRemoving: boolean;
  isRequestingPitch?: boolean;
  onRequestPitch?: (adId: string) => void;
  onRemoveBookmark: (adId: string) => void;
}

export function BookmarkItemFooter({
  ad,
  advertiserProfile = null,
  isRemoving,
  isRequestingPitch = false,
  onRequestPitch,
  onRemoveBookmark,
}: BookmarkItemFooterProps) {
  const { language, languageMeta, t } = useI18n();
  const [pitchExpanded, setPitchExpanded] = useState(false);
  const isPlatformPost = Boolean(
    ad.ad_type === "admin_broadcast" ||
      (ad as { is_platform_post?: boolean }).is_platform_post
  );
  const customBrandRaw = (ad.custom_brand_name || ad.custom_sponsor_name || "")
    .replace(/^@+/, "")
    .trim();
  const customBrandName =
    customBrandRaw && !isEmailLikeString(customBrandRaw) ? customBrandRaw : undefined;
  const brandName =
    customBrandName ||
    resolvePublisherDisplayName({
      customName: customBrandName,
      profile: advertiserProfile,
      fallbackName:
        (ad.custom_sponsor_handle && !isEmailLikeString(ad.custom_sponsor_handle)
          ? ad.custom_sponsor_handle
          : null) ||
        ((ad as { publisher_name?: string }).publisher_name &&
        !isEmailLikeString((ad as { publisher_name?: string }).publisher_name)
          ? (ad as { publisher_name?: string }).publisher_name
          : null) ||
        (ad.product_name && !isEmailLikeString(ad.product_name) ? ad.product_name : null) ||
        (isPlatformPost ? "Paayh" : "Advertiser"),
    })
      .replace(/^@+/, "")
      .trim() ||
    "Advertiser";

  const resolvedHandle =
    resolvePublisherHandle(ad.custom_sponsor_handle, advertiserProfile) ||
    resolvePublisherHandle((ad as { publisher_handle?: string }).publisher_handle, null);
  const cleanedHandle = resolvedHandle.replace(/^@+/, "").trim();
  const brandHandle =
    cleanedHandle &&
    !isEmailLikeString(cleanedHandle) &&
    cleanedHandle.toLowerCase() !== brandName.toLowerCase()
      ? `@${cleanedHandle}`
      : "";

  const avatarSrc =
    ad.custom_logo_url || ad.custom_sponsor_logo || advertiserProfile?.profileImage || null;
  const showVerified = Boolean(
    isPlatformPost ||
      ad.is_admin_post ||
      isProfileMonetizedBadgeEligible(
        advertiserProfile
          ? { ...advertiserProfile, email: advertiserProfile.email || ad.user_email }
          : ad.user_email
          ? { email: ad.user_email }
          : null
      )
  );
  const formattedTime = formatBookmarkMessageTime(ad.bookmark_message?.created_at);
  const pitchReq = ad.pitch_request || null;
  const pitchMsg = pitchReq?.status === "pitched" && pitchReq.pitchMessage ? pitchReq.pitchMessage : "";
  const pitchTranslation = useInlineTranslation({
    sourceText: pitchMsg,
    scope: "pitch_message",
  });
  const effectivePitchMsg = pitchTranslation.activeTranslation?.text || pitchMsg;
  const pitchNeedsToggle = effectivePitchMsg.length > PITCH_READ_MORE_THRESHOLD;
  const displayedPitch =
    pitchNeedsToggle && !pitchExpanded
      ? `${effectivePitchMsg.slice(0, PITCH_READ_MORE_THRESHOLD).trimEnd()}...`
      : effectivePitchMsg;
  const pitchTextDir = pitchTranslation.activeTranslation?.dir || "auto";
  const pitchTime = formatBookmarkMessageTime(pitchReq?.pitchedAt || undefined);
  const pitchBtnLabel = isRequestingPitch
    ? t("bookmarks.requesting", "Requesting...")
    : pitchReq?.status === "pitched"
    ? t("bookmarks.pitched", "Pitched")
    : pitchReq
    ? t("bookmarks.pitchRequested", "Pitch requested")
    : t("bookmarks.pitch", "Pitch");

  return (
    <>
      {ad.bookmark_message?.message && (
        <article className={styles.commentThread} aria-label="Pinned advertiser comment">
          <div className={styles.commentAvatarCol}>
            <Avatar
              src={avatarSrc}
              name={brandName}
              email={ad.user_email}
              size={32}
              shape="circle"
              alt={brandName}
              gender={advertiserProfile?.gender || null}
            />
          </div>
          <div className={styles.commentBodyCol}>
            <div className={styles.commentMetaRow}>
              <span className={styles.commentAuthor}>{brandName}</span>
              {showVerified && <VerifiedBadge size={13} />}
              {brandHandle && <span className={styles.commentHandle}>{brandHandle}</span>}
              {formattedTime && (
                <>
                  <span className={styles.commentDot} aria-hidden="true">
                    ·
                  </span>
                  <time
                    className={styles.commentTime}
                    dateTime={ad.bookmark_message.created_at}
                  >
                    {formattedTime}
                  </time>
                </>
              )}
              <span className={styles.commentPinnedTag}>
                <Pin size={10} />
                <span>{t("bookmarks.pinned", "Pinned")}</span>
              </span>
            </div>
            <p className={styles.commentText}>{ad.bookmark_message.message}</p>
            <p className={styles.commentHint}>
              {t(
                "bookmarks.bookmarkHint",
                "Use the ad action buttons above to connect with this advertiser."
              )}
            </p>
          </div>
        </article>
      )}

      {pitchMsg && (
        <article className={styles.commentThread} aria-label="Personal pitch from advertiser">
          <div className={styles.commentAvatarCol}>
            <Avatar
              src={avatarSrc}
              name={brandName}
              email={ad.user_email}
              size={32}
              shape="circle"
              alt={brandName}
              gender={advertiserProfile?.gender || null}
            />
          </div>
          <div className={styles.commentBodyCol}>
            <div className={styles.commentMetaRow}>
              <span className={styles.commentAuthor}>{brandName}</span>
              {showVerified && <VerifiedBadge size={13} />}
              {pitchTime && (
                <>
                  <span className={styles.commentDot} aria-hidden="true">
                    ·
                  </span>
                  <time className={styles.commentTime} dateTime={pitchReq?.pitchedAt || undefined}>
                    {pitchTime}
                  </time>
                </>
              )}
              <span className={styles.commentPinnedTag}>
                <span>{t("bookmarks.pitchTag", "Pitch")}</span>
              </span>
              <div className={styles.pitchMenuSlot}>
                <PitchOptionsMenu
                  adId={String(ad.id)}
                  allowReport={true}
                  onTranslate={() => void pitchTranslation.toggleTranslate()}
                  isTranslated={Boolean(pitchTranslation.activeTranslation)}
                  isTranslating={pitchTranslation.isTranslating}
                  translateLanguageLabel={language !== "en" ? languageMeta.name : undefined}
                />
              </div>
            </div>
            <p className={styles.commentText} dir={pitchTextDir}>
              {displayedPitch}
            </p>
            {(pitchNeedsToggle || pitchTranslation.activeTranslation || pitchTranslation.notice) && (
              <div className={styles.pitchActionsRow}>
                {pitchNeedsToggle && (
                  <button
                    type="button"
                    className={styles.pitchExpandBtn}
                    onClick={() => setPitchExpanded((prev) => !prev)}
                  >
                    {pitchExpanded
                      ? t("common.readLess", "Read less")
                      : t("common.readMore", "Read more")}
                  </button>
                )}
                {pitchTranslation.activeTranslation && (
                  <span className={styles.pitchTranslateMeta}>
                    {pitchTranslation.activeTranslation.languageName}
                    {pitchTranslation.activeTranslation.isBeta ? " (Beta)" : ""}
                  </span>
                )}
                {pitchTranslation.notice && (
                  <span className={styles.pitchTranslateMeta}>{pitchTranslation.notice}</span>
                )}
              </div>
            )}
            <p className={styles.commentHint}>
              {t(
                "bookmarks.pitchHint",
                "Ready? Send a WhatsApp message, call, or use any action button above."
              )}
            </p>
          </div>
        </article>
      )}

      <div className={styles.itemFooter}>
        {onRequestPitch && ad.allow_bookmark !== false && !ad.is_own_ad && (
          <button
            type="button"
            disabled={isRequestingPitch || Boolean(pitchReq)}
            onClick={() => onRequestPitch(ad.id)}
            className={`${styles.pitchBtn} ${pitchReq ? styles.pitchBtnRequested : ""}`}
          >
            <span>{pitchBtnLabel}</span>
          </button>
        )}
        <button
          type="button"
          disabled={isRemoving}
          onClick={() => onRemoveBookmark(ad.id)}
          className={styles.removeBtn}
        >
          <BookmarkMinus size={13} />
          <span>
            {isRemoving
              ? t("bookmarks.removing", "Removing...")
              : t("bookmarks.remove", "Remove Bookmark")}
          </span>
        </button>
      </div>
    </>
  );
}
