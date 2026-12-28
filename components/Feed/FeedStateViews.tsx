"use client";

import React, { useLayoutEffect, useRef } from "react";
import { ArrowRight, MapPin } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./FeedStateViews.module.css";
import { getLocalizedWelcomeMessage } from "@/lib/utils/welcomeMessage";
import { setLocationSkippedForViewer } from "@/lib/utils/scopedClientStorage";
import { PROOF_OF_LOCATION_KEY_PREFIX } from "@/lib/utils/locationHelper";
import { useI18n } from "@/lib/i18n/I18nProvider";

interface PullIndicatorProps {
  pullDistance: number;
  isPullRefreshing: boolean;
  isActivelyPulling: boolean;
}

export const FeedPullIndicator: React.FC<PullIndicatorProps> = ({
  pullDistance,
  isPullRefreshing,
  isActivelyPulling,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const arrowRef = useRef<SVGSVGElement | null>(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el) {
      el.style.setProperty("--pull-y", `${Math.min(pullDistance, 70)}px`);
      el.style.setProperty(
        "--pull-opacity",
        String(isPullRefreshing ? 1 : Math.min(pullDistance / 35, 1))
      );
    }
    const svg = arrowRef.current;
    if (svg) {
      svg.style.setProperty("--pull-rotate", `${Math.min(pullDistance * 4.5, 360)}deg`);
    }
  }, [pullDistance, isPullRefreshing]);

  if (pullDistance <= 0 && !isPullRefreshing) return null;

  return (
    <div
      ref={containerRef}
      className={`${styles.pullIndicator} ${isActivelyPulling ? styles.pullIndicatorActive : ""}`}
      aria-hidden="true"
    >
      <div className={styles.pullBubble}>
        {isPullRefreshing ? (
          <div className={styles.pullSpinner} />
        ) : (
          <svg
            ref={arrowRef}
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`${styles.pullArrow} ${isActivelyPulling ? styles.pullArrowActive : ""}`}
          >
            <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
          </svg>
        )}
      </div>
    </div>
  );
};

export const FeedErrorState: React.FC<{ onRetry: () => void }> = ({ onRetry }) => {
  const { t } = useI18n();
  return (
    <div className={styles.errorContainer}>
      <p className={styles.errorMessage}>{t("feed.loadError", "Unable to load ads right now.")}</p>
      <Button type="button" variant="primary" size="md" onClick={onRetry} className={styles.retryBtn}>
        {t("feed.tryAgain", "Try Again")}
      </Button>
    </div>
  );
};

export const FeedLocationSkippedState: React.FC<{ userEmail?: string | null }> = ({ userEmail }) => {
  const { t } = useI18n();
  return (
    <div className={styles.stateBox}>
      <div className={styles.stateIcon}>
        <MapPin size={22} strokeWidth={1.8} />
      </div>
      <p className={styles.stateTitle}>{t("feed.enableLocationTitle", "Enable location for your feed")}</p>
      <p className={styles.stateSubtitle}>
        {t(
          "feed.enableLocationSubtitle",
          "Offers are matched to your area. Turn on location to start seeing campaigns."
        )}
      </p>
      <Button
        type="button"
        variant="primary"
        size="md"
        onClick={() => {
          if (typeof window !== "undefined") {
            try {
              localStorage.removeItem(`${PROOF_OF_LOCATION_KEY_PREFIX}active`);
              if (userEmail && userEmail.trim()) {
                localStorage.removeItem(
                  `${PROOF_OF_LOCATION_KEY_PREFIX}${userEmail.toLowerCase().trim()}`
                );
              }
              setLocationSkippedForViewer(userEmail, false);
            } catch {}
            window.dispatchEvent(new CustomEvent("paayh:open_location_modal"));
          }
        }}
        className={styles.primaryActionBtn}
      >
        {t("feed.enableLocation", "Enable Location")}
      </Button>
    </div>
  );
};

export const FeedSharedAdBanner: React.FC<{
  onExit: () => void;
}> = ({ onExit }) => {
  const { t } = useI18n();
  return (
    <div data-testid="shared-ad-banner" className={styles.sharedAdBanner}>
      <span className={styles.sharedAdBannerTitle}>{t("feed.viewingSharedAd", "Viewing shared ad")}</span>
      <Button type="button" variant="secondary" size="sm" onClick={onExit} className={styles.sharedAdBannerBtn}>
        {t("feed.browseFullFeed", "Browse full feed")}
      </Button>
    </div>
  );
};

export const FeedSharedAdUnavailableState: React.FC<{
  onBrowseFeed: () => void;
}> = ({ onBrowseFeed }) => {
  const { t } = useI18n();
  return (
    <div data-testid="shared-ad-unavailable" className={styles.stateBoxBordered}>
      <p className={styles.stateTitle}>{t("feed.sharedAdUnavailableTitle", "This ad is no longer available")}</p>
      <p className={styles.stateSubtitleWide}>
        {t(
          "feed.sharedAdUnavailableSubtitle",
          "This shared campaign may have expired, completed, or been paused by the advertiser."
        )}
      </p>
      <Button type="button" variant="primary" size="md" onClick={onBrowseFeed} className={styles.primaryActionBtn}>
        {t("feed.browseFullFeed", "Browse full feed")}
      </Button>
    </div>
  );
};

/**
 * Brandless feed-native welcome item.
 * Styled like a flush feed ad with zero brand header, zero earn/share chrome,
 * and a single "Start Campaign" CTA. Disappears permanently once the user sees
 * their first real ad or post.
 */
export const FeedWelcomeAdItem: React.FC<{
  country?: string | null;
  onStartCampaign: () => void;
}> = ({ country, onStartCampaign }) => {
  const welcome = getLocalizedWelcomeMessage(country);
  return (
    <article data-testid="feed-welcome-item" className={styles.welcomeArticle}>
      <p className={styles.welcomeLead}>{welcome.feedBody}</p>
      <p className={styles.welcomeSecondary}>{welcome.feedBusinessLine}</p>
      <div className={styles.welcomeActions}>
        <Button type="button" variant="primary" size="md" onClick={onStartCampaign} className={styles.welcomeCtaBtn} icon={<ArrowRight size={15} strokeWidth={2} />}>
          {welcome.ctaLabel}
        </Button>
      </div>
    </article>
  );
};

export const FeedEmptyInventoryState: React.FC = () => {
  const { t } = useI18n();
  return (
    <div className={styles.stateBox}>
      <p className={styles.stateTitle}>{t("feed.allCaughtUp", "All caught up")}</p>
      <p className={styles.stateSubtitle}>
        {t("feed.allCaughtUpSubtitle", "New offers matched to your area will appear here.")}
      </p>
    </div>
  );
};

export const FeedScrollTopButton: React.FC<{ visible: boolean; onClick: () => void }> = ({
  visible,
  onClick,
}) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onClick}
      className={`${styles.scrollTopBtn} ${visible ? styles.scrollTopBtnVisible : ""}`}
      aria-label={t("feed.backToTop", "Back to top")}
      title={t("feed.backToTop", "Back to top")}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 19V5" />
        <path d="m5 12 7-7 7 7" />
      </svg>
    </button>
  );
};
