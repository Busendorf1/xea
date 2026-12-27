"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { writePendingSharedAdId } from "@/lib/utils/scopedClientStorage";
import Link from "next/link";
import { shouldShowAppBanner } from "@/components/AppDeepLinkBanner";
import AdCard, { type Ad as CardAd } from "@/components/ui/AdCard";
import type { AdvertiserProfileData } from "@/components/ui/AdvertiserHoverCard";
import type { AdReportType } from "@/components/ui/AdOptionsMenu";
import type { Ad as DbAd, AdvertiserProfile } from "@/types/ads";
import { buildAdAppSchemeUrl, buildAdShareUrl, encodeAdBlurbToken } from "@/lib/utils/adShare";
import type { InteractionData } from "@/lib/hooks/useFeedActions";
import styles from "./PublicSharedAdView.module.css";

interface PublicSharedAdViewProps {
  ad?: DbAd | CardAd;
  profile?: AdvertiserProfile | null;
  unavailable?: boolean;
  reason?: "not_found" | "expired" | "invalid_id";
  adId?: string;
}

export default function PublicSharedAdView({
  ad,
  profile,
  unavailable = false,
  reason,
  adId,
}: PublicSharedAdViewProps) {
  const [notice, setNotice] = useState<string | null>(null);
  const [showOpenInApp, setShowOpenInApp] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const checkMobile = () => {
      const ua = navigator.userAgent || "";
      const viewportWidth = typeof window.innerWidth === "number" ? window.innerWidth : undefined;
      const hasFinePointer =
        typeof window.matchMedia === "function"
          ? window.matchMedia("(hover: hover) and (pointer: fine)").matches
          : false;
      setShowOpenInApp(
        shouldShowAppBanner({
          pathname: "/ad",
          userAgent: ua,
          dismissed: false,
          viewportWidth,
          hasFinePointer,
        })
      );
    };
    checkMobile();
    window.addEventListener("resize", checkMobile);
    return () => window.removeEventListener("resize", checkMobile);
  }, []);

  const loginReturnTo = useMemo(() => {
    const subject = ad ? { ...ad, id: ad.id || adId } : adId;
    const maskedToken = subject ? encodeAdBlurbToken(subject) : "";
    if (unavailable || !maskedToken) {
      return "/logged-in?view=feed";
    }
    return `/logged-in?view=feed&sharedAdId=${encodeURIComponent(maskedToken)}`;
  }, [ad, adId, unavailable]);

  const signInHref = useMemo(
    () => `/auth/login?returnTo=${encodeURIComponent(loginReturnTo)}`,
    [loginReturnTo]
  );

  const advertiserProfiles = useMemo<Record<string, AdvertiserProfileData>>(() => {
    if (!ad || !profile) return {};
    const publisherKey =
      (ad as { publisher_key?: string | null }).publisher_key?.trim().toLowerCase() ||
      ad.user_email?.trim().toLowerCase();
    if (!publisherKey) return {};
    return {
      [publisherKey]: {
        email: profile.email || publisherKey,
        username: profile.username,
        firstName: profile.firstName,
        lastName: profile.lastName,
        business_name: profile.business_name,
        profileImage: profile.profileImage,
        gender: profile.gender,
        bio: profile.bio,
        location: profile.location,
        country: profile.country,
        created_at: profile.created_at,
        monetized: profile.monetized,
        is_career: profile.is_career,
        is_affiliate: profile.is_affiliate,
        affiliate_role: profile.affiliate_role,
      },
    };
  }, [ad, profile]);

  const promptSignIn = useCallback((actionLabel: string) => {
    setNotice(`Sign in to ${actionLabel} and earn on Paayh.`);
    return false;
  }, []);

  const handleAdEarn = useCallback(
    async (_ad: CardAd, _interactionData?: InteractionData) => promptSignIn("claim rewards"),
    [promptSignIn]
  );

  const handleAdMutual = useCallback(
    async (_ad: CardAd) => promptSignIn("connect with advertisers"),
    [promptSignIn]
  );

  const handleMarkSeen = useCallback(
    async (_ad: CardAd) => promptSignIn("interact with ads"),
    [promptSignIn]
  );

  const handleDismiss = useCallback(
    (_adId: string, _advertiserEmail?: string, _reportType?: AdReportType) => {
      promptSignIn("manage ad preferences");
    },
    [promptSignIn]
  );

  const handleShare = useCallback(
    async (id: string) => {
      const shareUrl = buildAdShareUrl(ad ? { ...ad, id: ad.id || id } : id);
      if (typeof navigator !== "undefined") {
        if (navigator.share) {
          try {
            await navigator.share({
              title: "Check out this ad on Paayh",
              url: shareUrl,
            });
            return;
          } catch (err: unknown) {
            if (err instanceof Error && err.name === "AbortError") return;
          }
        }
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(shareUrl);
            setNotice("Share link copied to clipboard.");
            return;
          } catch {}
        }
      }
      setNotice("Copy this link: " + shareUrl);
    },
    [ad]
  );

  const appDeepLink = useMemo(() => {
    const subject = ad ? { ...ad, id: ad.id || adId } : adId;
    return subject ? buildAdAppSchemeUrl(subject) : "xea-auth://";
  }, [ad, adId]);

  const persistSharedAdId = () => {
    const targetId = ad?.id || adId;
    if (targetId && typeof window !== "undefined") {
      writePendingSharedAdId(String(targetId));
    }
  };

  return (
    <div className={styles.pageShell}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Link href="/" className={styles.brandLink}>
            Paayh
          </Link>

          <div className={styles.headerActions}>
            {showOpenInApp && !unavailable && ad?.id && (
              <a href={appDeepLink} className={styles.openAppBtn}>
                Open in App
              </a>
            )}
            <a href={signInHref} onClick={persistSharedAdId} className={styles.signInBtn}>
              Sign in
            </a>
          </div>
        </div>
      </header>

      <main className={styles.main}>
        {notice && (
          <div role="status" className={styles.noticeBanner}>
            <span>{notice}</span>
            <a href={signInHref} onClick={persistSharedAdId} className={styles.noticeLink}>
              Sign in
            </a>
          </div>
        )}

        {unavailable || !ad ? (
          <section
            aria-label="Ad unavailable"
            data-testid="shared-ad-unavailable"
            className={styles.unavailableCard}
          >
            <h1 className={styles.unavailableTitle}>This ad is no longer available</h1>
            <p className={styles.unavailableText}>
              {reason === "invalid_id"
                ? "The shared link appears to be invalid or incomplete."
                : "This campaign may have expired, completed, or been paused by the advertiser."}
            </p>
            <div className={styles.unavailableActions}>
              <Link href="/" className={styles.secondaryActionBtn}>
                Go to Paayh
              </Link>
              <a href={signInHref} className={styles.primaryActionBtn}>
                Sign in
              </a>
            </div>
          </section>
        ) : (
          <section aria-label="Shared ad" data-testid="shared-ad-single-view">
            <div className={styles.sharedAdLabel}>Shared Ad</div>
            <AdCard
              ad={ad as CardAd}
              userEmail=""
              advertiserProfiles={advertiserProfiles}
              viewerProfile={null}
              seenAds={[]}
              processingAds={[]}
              onAdEarn={handleAdEarn}
              onAdMutual={handleAdMutual}
              onMarkSeen={handleMarkSeen}
              onShare={handleShare}
              onDismiss={handleDismiss}
            />
          </section>
        )}
      </main>
    </div>
  );
}
