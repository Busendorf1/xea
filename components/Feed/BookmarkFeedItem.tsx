"use client";

import React, { useState } from "react";
import { BookmarkMinus, Pin, PinOff } from "lucide-react";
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
  is_pinned?: boolean;
  pinned_at?: string | null;
  bookmark_message?: {
    id: string;
    message: string;
    created_at: string;
  } | null;
  pitch_request?: BuyerPitchSummary | null;
}

const PIN_ISO_TS_RE =
  /^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:?[0-9]{2})$/;

export function parsePinTimestamp(raw: unknown): { sec: number; micros: number } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = PIN_ISO_TS_RE.exec(trimmed);
  if (m) {
    const [, datePart, timePart, rawFrac = "", rawOffset] = m;
    const normalizedOffset =
      rawOffset === "Z" || rawOffset.includes(":")
        ? rawOffset
        : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
    const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
    if (Number.isNaN(wholeSecMs)) return null;
    const micros = Number((rawFrac || "").slice(0, 6).padEnd(6, "0"));
    return { sec: Math.floor(wholeSecMs / 1000), micros: Number.isFinite(micros) ? micros : 0 };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return { sec: Math.floor(ms / 1000), micros: (ms % 1000) * 1000 };
}

export function isBookmarkEffectivelyPinned(ad: BookmarkedAdRecord | null | undefined): boolean {
  return Boolean(ad?.is_pinned && parsePinTimestamp(ad?.pinned_at) !== null);
}

interface BookmarkPinnedBannerProps {
  rank: number;
  adId: string;
  isPinning: boolean;
  isRemoving?: boolean;
  onTogglePin: (adId: string) => void;
}

export function BookmarkPinnedBanner({
  rank,
  adId,
  isPinning,
  isRemoving = false,
  onTogglePin,
}: BookmarkPinnedBannerProps) {
  const { t } = useI18n();
  const pinnedLabel = t("bookmarks.pinned", "Pinned");
  const unpinLabel = t("bookmarks.unpin", "Unpin");
  return (
    <div className={styles.pinnedCardBanner} data-testid={`bookmark-pinned-rank-${rank}`}>
      <span className={styles.pinnedCardLabel}>
        <Pin size={12} aria-hidden="true" />
        <span>
          {pinnedLabel} #{rank}
        </span>
      </span>
      <button
        type="button"
        disabled={isPinning || isRemoving}
        onClick={() => onTogglePin(adId)}
        className={styles.pinnedCardUnpinBtn}
        aria-label={`${unpinLabel} #${rank}`}
      >
        <PinOff size={12} aria-hidden="true" />
        <span>{isPinning ? t("bookmarks.pinUpdating", "Updating...") : unpinLabel}</span>
      </button>
    </div>
  );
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
  isPinning?: boolean;
  pinRank?: number | null;
  isRequestingPitch?: boolean;
  onTogglePin?: (adId: string) => void;
  onRequestPitch?: (adId: string) => void;
  onRemoveBookmark: (adId: string) => void;
}

export function BookmarkItemFooter({
  ad,
  advertiserProfile = null,
  isRemoving,
  isPinning = false,
  pinRank = null,
  isRequestingPitch = false,
  onTogglePin,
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
  const bookmarkMsg = ad.bookmark_message?.message || "";
  const bookmarkTranslation = useInlineTranslation({
    sourceText: bookmarkMsg,
    scope: "bookmark_message",
  });
  const effectiveBookmarkMsg = bookmarkTranslation.activeTranslation?.text || bookmarkMsg;
  const bookmarkTextDir = bookmarkTranslation.activeTranslation?.dir || "auto";
  const bookmarkTranslateLabel = bookmarkTranslation.isTranslating
    ? t("translate.translating", "Translating...")
    : bookmarkTranslation.activeTranslation
    ? t("translate.showOriginal", "Show original text")
    : language !== "en"
    ? `${t("translate.highlight", "Translate")} (${languageMeta.name})`
    : t("translate.highlight", "Translate");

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
            <p className={styles.commentText} dir={bookmarkTextDir}>
              {effectiveBookmarkMsg}
            </p>
            <div className={styles.pitchActionsRow}>
              <button
                type="button"
                className={styles.pitchTranslateBtn}
                disabled={bookmarkTranslation.isTranslating}
                onClick={() => void bookmarkTranslation.toggleTranslate()}
              >
                {bookmarkTranslateLabel}
              </button>
              {bookmarkTranslation.activeTranslation && (
                <span className={styles.pitchTranslateMeta}>
                  {bookmarkTranslation.activeTranslation.languageName}
                  {bookmarkTranslation.activeTranslation.isBeta ? " (Beta)" : ""}
                </span>
              )}
              {bookmarkTranslation.notice && (
                <span className={styles.pitchTranslateMeta}>{bookmarkTranslation.notice}</span>
              )}
            </div>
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
        {onTogglePin && (() => {
          const effectivelyPinned = isBookmarkEffectivelyPinned(ad);
          return (
            <button
              type="button"
              disabled={isRemoving || isPinning}
              aria-pressed={effectivelyPinned}
              onClick={() => onTogglePin(ad.id)}
              className={`${styles.pinBtn} ${effectivelyPinned ? styles.pinBtnActive : ""}`}
              title={
                effectivelyPinned
                  ? t("bookmarks.unpinTitle", "Unpin this bookmark from the top")
                  : t("bookmarks.pinTitle", "Pin this bookmark to the top (up to 3)")
              }
            >
              {effectivelyPinned ? <PinOff size={13} /> : <Pin size={13} />}
              <span>
                {isPinning
                  ? effectivelyPinned
                    ? t("bookmarks.unpinning", "Unpinning...")
                    : t("bookmarks.pinning", "Pinning...")
                  : effectivelyPinned
                    ? pinRank
                      ? `${t("bookmarks.unpin", "Unpin")} (#${pinRank})`
                      : t("bookmarks.unpin", "Unpin")
                    : t("bookmarks.pin", "Pin")}
              </span>
            </button>
          );
        })()}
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
