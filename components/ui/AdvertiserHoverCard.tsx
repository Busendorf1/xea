"use client";

import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, ReactNode } from "react";
import { createPortal } from "react-dom";
import styles from "./AdvertiserHoverCard.module.css";
import Avatar from "./Avatar";
import VerifiedBadge from "./VerifiedBadge";
import RoleStarBadges from "./RoleStarBadges";
import { Calendar, MapPin } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { useInlineTranslation } from "./useInlineTranslation";
import {
  isEmailLikeString,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
} from "../../lib/utils/profileDisplay";

export interface AdvertiserProfileData {
  email?: string;
  business_name?: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  profileImage?: string;
  bio?: string;
  location?: string;
  country?: string;
  monetized?: boolean;
  created_at?: string;
  gender?: string | null;
  is_career?: boolean;
  is_affiliate?: boolean;
  affiliate_role?: string | null;
  isExemptFromBarriersAndInactivity?: boolean;
}

interface AdvertiserHoverCardProps {
  children: ReactNode;
  profile?: AdvertiserProfileData | null;
  customName?: string;
  customHandle?: string;
  customLogo?: string;
  customBio?: string;
  isPlatformPost?: boolean;
  userEmail?: string;
}

export default function AdvertiserHoverCard({
  children,
  profile,
  customName,
  customHandle,
  customLogo,
  customBio,
  isPlatformPost = false,
  userEmail,
}: AdvertiserHoverCardProps) {
  const { language, t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [isLogoZoomed, setIsLogoZoomed] = useState(false);
  const pinnedByClickRef = useRef(false);
  const [revealedRoleLabels, setRevealedRoleLabels] = useState<{
    career?: string;
    affiliate?: string;
  }>({});
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const zoomTimerRef = useRef<NodeJS.Timeout | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const handleAvatarMouseEnter = () => {
    if (typeof window !== "undefined" && window.matchMedia("(hover: none)").matches) {
      return;
    }
    if (zoomTimerRef.current) {
      clearTimeout(zoomTimerRef.current);
      zoomTimerRef.current = null;
    }
    setIsLogoZoomed(true);
  };

  const handleAvatarMouseLeave = () => {
    if (typeof window !== "undefined" && window.matchMedia("(hover: none)").matches) {
      return;
    }
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => {
      setIsLogoZoomed(false);
    }, 90);
  };

  const updatePosition = useCallback(() => {
    if (!wrapperRef.current || typeof window === "undefined") return;
    const rect = wrapperRef.current.getBoundingClientRect();
    const popWidth = popoverRef.current?.offsetWidth || 236;
    const popHeight = popoverRef.current?.offsetHeight || 145;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;

    // Horizontal clamping so popover never overflows viewport
    let left = rect.left;
    if (left + popWidth > vw - margin) {
      left = Math.max(margin, vw - popWidth - margin);
    }
    if (left < margin) {
      left = margin;
    }

    // Vertical placement: prefer below, flip above if it would overflow bottom
    let top = rect.bottom + 6;
    if (top + popHeight > vh - margin) {
      const aboveTop = rect.top - popHeight - 6;
      top = aboveTop >= margin ? aboveTop : Math.max(margin, vh - popHeight - margin);
    }

    setCoords({ top, left });
  }, []);

  const handleMouseEnter = () => {
    if (typeof window !== "undefined" && window.matchMedia("(hover: none)").matches) {
      return;
    }
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    updatePosition();
    setIsOpen(true);
  };

  const handleMouseLeave = () => {
    if (typeof window !== "undefined" && window.matchMedia("(hover: none)").matches) {
      return;
    }
    if (pinnedByClickRef.current) {
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (!pinnedByClickRef.current) {
        setIsOpen(false);
        setIsLogoZoomed(false);
      }
    }, 180);
  };

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    updatePosition();
    if (isOpen && !pinnedByClickRef.current) {
      pinnedByClickRef.current = true;
      setIsOpen(true);
      return;
    }
    if (isOpen) {
      pinnedByClickRef.current = false;
      setIsLogoZoomed(false);
      setIsOpen(false);
      return;
    }
    pinnedByClickRef.current = true;
    setIsOpen(true);
  };

  useEffect(() => {
    setRevealedRoleLabels({});
  }, [profile?.email, profile?.is_career, profile?.is_affiliate, profile?.affiliate_role]);

  useEffect(() => {
    if (!isOpen) {
      setRevealedRoleLabels({});
      return;
    }
    updatePosition();
    const raf = requestAnimationFrame(updatePosition);

    const handleOutsideClick = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (
        wrapperRef.current &&
        !wrapperRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        pinnedByClickRef.current = false;
        setIsOpen(false);
        setIsLogoZoomed(false);
      }
    };

    const handleScrollOrResize = () => {
      updatePosition();
    };

    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("touchstart", handleOutsideClick, { passive: true });
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("touchstart", handleOutsideClick);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
    };
  }, [isOpen, updatePosition]);

  // Determine display values (never expose lastName, email addresses, or leading '@' on bold name)
  const displayName = resolvePublisherDisplayName({
    customName,
    profile: isPlatformPost ? null : profile,
    fallbackName: isPlatformPost ? "Paayh" : t("advertiser.fallbackName", "Advertiser"),
  });

  const handleText = (() => {
    if (isPlatformPost) {
      return resolvePublisherHandle(customHandle, null) || "@paayh";
    }
    const resolved = resolvePublisherHandle(customHandle, profile);
    if (resolved) return resolved;
    if (
      profile?.firstName &&
      !/^enc:v[12]:/.test(profile.firstName) &&
      !isEmailLikeString(profile.firstName)
    ) {
      const cleanFirst = profile.firstName.trim().replace(/^@+/, "").toLowerCase().replace(/\s+/g, "");
      if (cleanFirst && !isEmailLikeString(cleanFirst)) {
        return `@${cleanFirst}`;
      }
    }
    return "";
  })();

  const cleanCustomLogo = typeof customLogo === "string" ? customLogo.trim() : "";
  const avatarSrc = cleanCustomLogo || (isPlatformPost ? null : profile?.profileImage || null);

  const rawUserBio = (() => {
    if (customBio && customBio.trim() !== "") return customBio.trim();
    if (!isPlatformPost && profile?.bio && profile.bio.trim() !== "") return profile.bio.trim();
    return "";
  })();

  const bioText =
    rawUserBio ||
    (isPlatformPost
      ? t(
          "advertiser.platformBio",
          "The decentralized attention & reward network. Get paid for your attention on high-value campaigns."
        )
      : "");

  const bioTranslation = useInlineTranslation({
    sourceText: rawUserBio,
    scope: "advertiser_bio",
  });

  const bioTranslateLabel = bioTranslation.isTranslating
    ? t("translate.translating", "Translating...")
    : bioTranslation.activeTranslation
    ? t("translate.showOriginal", "Show original text")
    : t("translate.highlight", "Translate");

  const effectiveProfile = isPlatformPost ? null : profile;

  const locationText = (() => {
    if (!effectiveProfile) return null;
    const parts = [effectiveProfile.location, effectiveProfile.country].filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : null;
  })();

  const joinedText = (() => {
    if (effectiveProfile?.created_at) {
      try {
        const d = new Date(effectiveProfile.created_at);
        return `${t("advertiser.joined", "Joined")} ${d.toLocaleString("default", { month: "short", year: "numeric" })}`;
      } catch {}
    }
    return null;
  })();

  const handleRoleBadgeClick = useCallback(
    (roleKey: "career" | "affiliate", label: string) => {
      setRevealedRoleLabels((prev) => ({
        ...prev,
        [roleKey]: prev[roleKey] ? undefined : label,
      }));
      requestAnimationFrame(updatePosition);
    },
    [updatePosition]
  );

  const isVerified =
    isPlatformPost ||
    isProfileMonetizedBadgeEligible(
      profile ? { ...profile, email: profile.email || userEmail } : userEmail ? { email: userEmail } : null
    );

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el || !isOpen) return;
    el.style.setProperty("--popover-top", `${coords.top}px`);
    el.style.setProperty("--popover-left", `${coords.left}px`);
  }, [coords.top, coords.left, isOpen]);

  const popoverNode =
    isOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popoverRef}
            className={styles.hoverCardPopover}
            translate="no"
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header with Expandable Logo inside the Modal (Hover on Desktop / Click on Mobile) */}
            <div className={`${styles.popoverHeader} notranslate`} translate="no" dir="ltr">
              <div
                className={`${styles.popoverAvatar} ${isLogoZoomed ? styles.popoverAvatarZoomed : ""}`}
                onMouseEnter={handleAvatarMouseEnter}
                onMouseLeave={handleAvatarMouseLeave}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (zoomTimerRef.current) {
                    clearTimeout(zoomTimerRef.current);
                    zoomTimerRef.current = null;
                  }
                  setIsLogoZoomed((prev) => !prev);
                }}
                title={t("advertiser.viewLogo", "View logo")}
                role="button"
                tabIndex={0}
              >
                <Avatar
                  src={avatarSrc}
                  name={displayName}
                  email={effectiveProfile?.email}
                  size={88}
                  alt={displayName}
                  gender={effectiveProfile?.gender}
                  shape="rounded-rect"
                />
              </div>
              <div className={styles.popoverNames}>
                <div className={styles.popoverDisplayNameRow}>
                  <span className={styles.popoverDisplayName}>{displayName}</span>
                  {isVerified && (
                    <VerifiedBadge
                      size={14}
                      title={t("advertiser.verifiedAccount", "Verified Account")}
                    />
                  )}
                  {effectiveProfile && (
                    <RoleStarBadges
                      email={effectiveProfile.email}
                      isCareer={effectiveProfile.is_career}
                      isAffiliate={effectiveProfile.is_affiliate}
                      affiliateRole={effectiveProfile.affiliate_role}
                      size={14}
                      variant="compact"
                      suppressTooltip
                      onBadgeClick={handleRoleBadgeClick}
                    />
                  )}
                </div>
                <div className={styles.popoverHandle} dir="ltr">{handleText}</div>
              </div>
            </div>

            {/* Bounded inline role badges revealed when Career / Affiliate stars are clicked */}
            {(revealedRoleLabels.career || revealedRoleLabels.affiliate) && (
              <div className={`${styles.revealedRolesRow} notranslate`} translate="no" lang="en" dir="ltr">
                {revealedRoleLabels.career && (
                  <span className={`${styles.revealedRolePill} ${styles.revealedRolePillCareer}`}>
                    <span>{revealedRoleLabels.career}</span>
                  </span>
                )}
                {revealedRoleLabels.affiliate && (
                  <span className={`${styles.revealedRolePill} ${styles.revealedRolePillAffiliate}`}>
                    <span>{revealedRoleLabels.affiliate}</span>
                  </span>
                )}
              </div>
            )}

            {/* User Bio Section */}
            <div className={styles.popoverBio} translate="yes" dir="auto">
              {bioTranslation.activeTranslation ? (
                <span dir={bioTranslation.activeTranslation.dir}>
                  {bioTranslation.activeTranslation.text}
                </span>
              ) : bioText ? (
                bioText
              ) : (
                <span className={styles.emptyBio} translate="no">
                  {t("advertiser.noBio", "No bio provided.")}
                </span>
              )}
            </div>
            {rawUserBio && (language !== "en" || bioTranslation.activeTranslation || bioTranslation.notice) && (
              <div className={`${styles.bioTranslateRow} notranslate`} translate="no">
                <button
                  type="button"
                  className={styles.bioTranslateBtn}
                  disabled={bioTranslation.isTranslating}
                  onClick={(e) => {
                    e.stopPropagation();
                    void bioTranslation.toggleTranslate();
                  }}
                >
                  {bioTranslateLabel}
                </button>
                {bioTranslation.notice && (
                  <span className={styles.bioTranslateNotice}>{bioTranslation.notice}</span>
                )}
              </div>
            )}

            {/* Metadata Footer */}
            {(locationText || joinedText) && (
              <div className={`${styles.popoverMetaRow} notranslate`} translate="no" lang="en" dir="ltr">
                {locationText && (
                  <div className={styles.metaItem}>
                    <MapPin size={12} />
                    <span>{locationText}</span>
                  </div>
                )}
                {joinedText && (
                  <div className={styles.metaItem}>
                    <Calendar size={12} />
                    <span>{joinedText}</span>
                  </div>
                )}
              </div>
            )}
          </div>,
          document.body
        )
      : null;

  return (
    <div
      ref={wrapperRef}
      className={`${styles.hoverCardWrapper} ${isOpen ? styles.hoverCardWrapperOpen : ""}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={handleClick}
    >
      {children}
      {popoverNode}
    </div>
  );
}
