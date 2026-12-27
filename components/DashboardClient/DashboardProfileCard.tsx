"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { motion, AnimatePresence } from "framer-motion";
import { MapPin, Clock } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import RoleStarBadges from "@/components/ui/RoleStarBadges";
import { AgentProfileStats } from "@/components/AgentSystem/AgentSystem";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { isExemptFromBarriersAndInactivity, isAdminEmail } from "@/lib/adminHelper";
import { getProfileEditCooldownState } from "@/lib/utils/profileCooldown";
import { UserProfile } from "./types";
import { useI18n } from "@/lib/i18n/I18nProvider";
import Skeleton from "@/components/ui/Skeleton";
import profileStyles from "./DashboardProfile.module.css";
import atwStyles from "./DashboardProfileAtw.module.css";

const styles = { ...profileStyles, ...atwStyles };

export function ProfileCardSkeleton() {
  return (
    <div className={styles.profileCard} aria-busy="true" aria-label="Loading profile details">
      <div className={styles.profileBanner}>
        <Skeleton variant="rect" width="100%" height={85} />
      </div>
      <div className={styles.avatarRow}>
        <div className={styles.profileImgContainer}>
          <Skeleton variant="avatar" width={70} height={70} className={styles.skeletonCircle} />
        </div>
        <Skeleton variant="rect" width={90} height={32} className={styles.skeletonPill} />
      </div>

      <div className={styles.profileInfo}>
        <div className={styles.skeletonNameRow}>
          <Skeleton variant="title" width={140} height={20} />
          <Skeleton variant="rect" width={18} height={18} className={styles.skeletonCircle} />
        </div>
        <div className={styles.skeletonMt6}>
          <Skeleton variant="text" width={90} height={14} />
        </div>

        <div className={styles.skeletonMt12}>
          <Skeleton variant="text" width="90%" height={13} />
          <Skeleton variant="text" width="60%" height={13} className={styles.skeletonMt4} />
        </div>

        <div className={`${styles.profileMetaRow} ${styles.skeletonMt14}`}>
          <Skeleton variant="text" width={110} height={14} />
          <Skeleton variant="text" width={90} height={14} />
        </div>

        <div className={`${styles.profileStatsRow} ${styles.skeletonMt14}`}>
          <Skeleton variant="text" width={60} height={16} />
          <span className={styles.profileStatDot}>·</span>
          <Skeleton variant="text" width={60} height={16} />
          <span className={styles.profileStatDot}>·</span>
          <Skeleton variant="text" width={55} height={16} />
          <span className={styles.profileStatDot}>·</span>
          <Skeleton variant="text" width={70} height={16} />
        </div>

        <div className={`${styles.renewalSection} ${styles.skeletonMt16}`}>
          <div className={styles.monetizeProgressHeader}>
            <Skeleton variant="text" width={130} height={13} />
            <Skeleton variant="text" width={80} height={13} />
          </div>
          <div className={`${styles.monetizeProgressTrack} ${styles.skeletonMt8}`}>
            <Skeleton variant="rect" width="100%" height={6} className={styles.skeletonPill} />
          </div>
          <div className={styles.skeletonMt8}>
            <Skeleton variant="text" width="70%" height={12} />
          </div>
        </div>
      </div>
    </div>
  );
}

interface DashboardProfileCardProps {
  user?: UserProfile | null;
  formatCurrency: (amount: number | string) => string;
  onSelectTab: (tab: string) => void;
  isLoading?: boolean;
}

const stripLeadingAt = (value?: string | null): string =>
  String(value || "")
    .trim()
    .replace(/^@+/, "");

export default function DashboardProfileCard({
  user,
  formatCurrency,
  onSelectTab,
  isLoading = false,
}: DashboardProfileCardProps) {
  const { t } = useI18n();
  const [showAtwTooltip, setShowAtwTooltip] = useState(false);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const clicksCountEarly = Number(user?.monetization_clicks ?? 0);
  const progressPctEarly = Math.min(100, Math.round((clicksCountEarly / 500) * 100));

  useEffect(() => {
    if (progressFillRef.current) {
      progressFillRef.current.style.width = `${progressPctEarly}%`;
    }
  }, [progressPctEarly]);
  // Keep initial SSR/hydration render deterministic; set live clock on mount.
  const [cooldownNowMs, setCooldownNowMs] = useState<number | null>(null);
  const [liveLastUpdated, setLiveLastUpdated] = useState<string | null | undefined>(user?.lastUpdated);
  const [liveHasUpdated, setLiveHasUpdated] = useState<boolean | undefined>(user?.has_updated_profile);

  useEffect(() => {
    setCooldownNowMs(Date.now());
  }, []);

  useEffect(() => {
    setLiveLastUpdated(user?.lastUpdated);
    setLiveHasUpdated(user?.has_updated_profile);
  }, [user?.lastUpdated, user?.has_updated_profile]);

  useEffect(() => {
    const onProfileUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<{ lastUpdated?: string; has_updated_profile?: boolean }>)?.detail;
      if (detail?.lastUpdated) setLiveLastUpdated(detail.lastUpdated);
      if (typeof detail?.has_updated_profile === "boolean") {
        setLiveHasUpdated(detail.has_updated_profile);
      }
      setCooldownNowMs(Date.now());
    };
    window.addEventListener("paayh:profile-updated", onProfileUpdated);
    return () => window.removeEventListener("paayh:profile-updated", onProfileUpdated);
  }, []);

  const isAdminUser = Boolean((user as any)?.is_admin || (user as any)?.role === "admin" || isAdminEmail(user?.email));
  const editCooldown =
    cooldownNowMs === null
      ? getProfileEditCooldownState({
          hasUpdatedProfile: false,
          lastUpdated: null,
          isAdmin: isAdminUser,
          nowMs: 0,
        })
      : getProfileEditCooldownState({
          hasUpdatedProfile: liveHasUpdated ?? user?.has_updated_profile,
          lastUpdated: liveLastUpdated ?? user?.lastUpdated,
          isAdmin: isAdminUser,
          nowMs: cooldownNowMs,
        });

  useEffect(() => {
    if (!editCooldown.isLocked || !editCooldown.nextAvailableMs) return;

    const remaining = editCooldown.msRemaining;
    // Tick every 1s inside the final hour (or under 1 day for live UI accuracy), otherwise every 60s.
    const intervalMs = remaining <= 60 * 60 * 1000 ? 1000 : 60 * 1000;
    const interval = setInterval(() => {
      setCooldownNowMs(Date.now());
    }, intervalMs);

    // Exact wake-up at exhaustion when within 24 hours so Edit unlocks without delay
    let expiryTimeout: ReturnType<typeof setTimeout> | null = null;
    if (remaining <= 24 * 60 * 60 * 1000) {
      expiryTimeout = setTimeout(() => {
        setCooldownNowMs(Date.now());
      }, Math.max(50, remaining + 50));
    }

    return () => {
      clearInterval(interval);
      if (expiryTimeout) clearTimeout(expiryTimeout);
    };
  }, [editCooldown.isLocked, editCooldown.nextAvailableMs, editCooldown.msRemaining]);

  if (isLoading || !user || !user.email) {
    return <ProfileCardSkeleton />;
  }

  const clicksCount = Number(user.monetization_clicks ?? 0);
  const isExempt = isExemptFromBarriersAndInactivity(user.email, user);
  const rawMonetized = user.monetized as unknown;
  const dbMonetized =
    rawMonetized === true ||
    rawMonetized === 1 ||
    (typeof rawMonetized === "string" &&
      ["true", "yes", "1", "t"].includes(rawMonetized.trim().toLowerCase()));
  const isMonetized = Boolean(
    !user.has_cancelled_monetization &&
      (isExempt || dbMonetized || clicksCount >= 500)
  );
  const progressPct = Math.min(100, Math.round((clicksCount / 500) * 100));

  const ago = (() => {
    if (!user.lastUpdated) return "Recently";
    const diffMs = Date.now() - new Date(user.lastUpdated).getTime();
    if (isNaN(diffMs) || diffMs < 0) return "Recently";
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(user.lastUpdated).toLocaleDateString();
  })();

  // ATW Tier & Balance Holding Cap calculations (driven by live 500-click steps & Unlimited for admins)
  const tierDetails = computeAtwTierDetails(clicksCount, user.atw_tier, isExempt);
  const balanceCap = tierDetails.holdingCap;
  const currentBal = Number(user.balance ?? 0);
  const ratio = tierDetails.isUnlimited
    ? 0
    : Math.min(1, Math.max(0, currentBal / (balanceCap || 30000)));
  const pct = tierDetails.isUnlimited ? 0 : Math.round(ratio * 100);

  let stateColor = "var(--foreground)";
  let stateColorClass = styles.stateColorNormal;
  if (!isExempt) {
    if (ratio >= 0.9) {
      stateColor = "#ef4444";
      stateColorClass = styles.stateColorDanger;
    } else if (ratio >= 0.6) {
      stateColor = "var(--text-muted)";
      stateColorClass = styles.stateColorWarn;
    }
  }

  // Circular gauge geometry
  const radius = 7;
  const circ = 2 * Math.PI * radius;
  const strokeOffset = circ - ratio * circ;

  return (
    <div className={styles.profileCard}>
      <div className={styles.profileBanner}></div>
      <div className={styles.avatarRow}>
        <div className={styles.profileImgContainer}>
          <Avatar
            src={user.profileImage}
            name={
              stripLeadingAt(user.business_name) ||
              `${stripLeadingAt(user.firstName)} ${stripLeadingAt(user.lastName)}`.trim() ||
              stripLeadingAt(user.username)
            }
            email={user.email}
            size={70}
            alt="Profile picture"
            gender={user.gender}
          />
        </div>
        <Link
          href="/logged-in"
          onClick={() => onSelectTab("profile")}
          className={`${styles.editProfileBtn} ${editCooldown.isLocked ? styles.editProfileBtnLocked : ""}`}
          title={
            editCooldown.isLocked && editCooldown.detailedLabel
              ? `Profile edit cooldown: ${editCooldown.detailedLabel}`
              : "Edit profile"
          }
          aria-label={
            editCooldown.isLocked && editCooldown.detailedLabel
              ? `Edit profile (${editCooldown.detailedLabel})`
              : "Edit profile"
          }
        >
          <span>{t("profile.editProfile", "Edit profile")}</span>
          {editCooldown.isLocked && editCooldown.buttonCountdownLabel && (
            <span className={styles.editProfileCountdownBadge}>
              {editCooldown.buttonCountdownLabel}
            </span>
          )}
        </Link>
      </div>

      <div className={styles.profileInfo}>
          <h4 className={styles.profileName}>
            <span>
              {user.business_name && user.business_name.trim() !== ""
                ? stripLeadingAt(user.business_name)
                : user.firstName && user.lastName
                ? `${stripLeadingAt(user.firstName)} ${stripLeadingAt(user.lastName)}`.trim()
                : stripLeadingAt(user.firstName) ||
                  stripLeadingAt(user.username) ||
                  stripLeadingAt((user.email || "").split("@")[0]) ||
                  "User"}
            </span>
            {isMonetized && <VerifiedBadge size={19} title="Verified Partner" />}
            <RoleStarBadges
              email={user.email}
              isCareer={user.is_career}
              isAffiliate={user.is_affiliate}
              affiliateRole={user.affiliate_role}
              size={17}
            />
          </h4>
        <p className={styles.usernameText}>@{stripLeadingAt(user.username) || stripLeadingAt((user.email || "").split("@")[0]) || "user"}</p>

        {user.business_name && user.business_name.trim() !== "" && (
          <p className={styles.representativeBadge}>
            {t("profile.representative", "Representative:")} <strong>{user.firstName} {user.lastName}</strong>
          </p>
        )}

        <p className={styles.profileBio}>{user.bio || t("profile.noBio", "No bio set yet.")}</p>

        {/* X / Bluesky Horizontal Metadata Row (Location + Last Updated) */}
        <div className={styles.profileMetaRow}>
          {user.country && user.country !== "PLACEHOLDER" && (
            <div className={styles.detailItem}>
              <MapPin size={14} strokeWidth={2} className={styles.detailIcon} />
              <span>
                {user.state ? `${user.state}, ` : ""}
                {user.country}
              </span>
            </div>
          )}
          <div className={styles.detailItem}>
            <Clock size={14} strokeWidth={2} className={styles.detailIcon} />
            <span>{t("profile.updated", "Updated")} {ago}</span>
          </div>
        </div>

        {/* X / Bluesky Bold Social Stats & Badges Row (Mutuals · Invites · Agent · ATW Tier Gauge · Monetized) */}
        <div className={styles.profileStatsRow}>
          <AgentProfileStats
            mutualCount={user.mutual_count}
            formatCurrency={formatCurrency}
            onSelectTab={onSelectTab}
            userEmail={user.email}
          />

          <span className={styles.profileStatDot}>·</span>

          {/* ATW Level + Interactive Circular Gauge & Tooltip */}
          <div className={`${styles.profileStatItem} ${styles.detailItemCenter}`}>
            <strong className={styles.atwTierCode}>{tierDetails.tierCode}</strong>
            <span className={styles.profileStatLabel}>{t("profile.tier", "Tier")}</span>

            <div
              className={styles.atwGaugeContainer}
              onMouseEnter={() => setShowAtwTooltip(true)}
              onMouseLeave={() => setShowAtwTooltip(false)}
              onClick={() => setShowAtwTooltip((prev) => !prev)}
              title={
                tierDetails.isUnlimited
                  ? "ATW Capacity: Unlimited"
                  : `ATW Capacity: ${pct}%`
              }
              role="button"
              tabIndex={0}
              aria-label={`Withdrawal limit gauge: ${
                tierDetails.isUnlimited ? "Unlimited" : `${pct}% capacity`
              }`}
            >
              <div className={styles.atwGaugeWrapper}>
                <svg className={styles.atwGaugeSvg} width="20" height="20" viewBox="0 0 20 20">
                  <circle className={styles.atwGaugeTrack} cx="10" cy="10" r={radius} strokeWidth="2.4" fill="none" />
                  <motion.circle
                    className={styles.atwGaugeFill}
                    cx="10"
                    cy="10"
                    r={radius}
                    strokeWidth="2.4"
                    fill="none"
                    stroke={stateColor}
                    strokeDasharray={circ}
                    initial={{ strokeDashoffset: circ }}
                    animate={{ strokeDashoffset: strokeOffset }}
                    transition={{ duration: 0.8, ease: "easeOut" }}
                    strokeLinecap="round"
                  />
                </svg>
              </div>
            </div>
          </div>

          <AnimatePresence>
            {showAtwTooltip && (
              <motion.div
                initial={{ opacity: 0, y: 6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 4, scale: 0.98 }}
                transition={{ duration: 0.18 }}
                className={styles.atwTooltipBox}
                onMouseEnter={() => setShowAtwTooltip(true)}
                onMouseLeave={() => setShowAtwTooltip(false)}
                onClick={(e) => e.stopPropagation()}
              >
                <div className={styles.atwTooltipHeader}>
                  <span>ATW Holding Capacity</span>
                  <span className={`${styles.atwPct} ${stateColorClass}`}>
                    {tierDetails.isUnlimited ? "Unlimited" : `${pct}%`}
                  </span>
                </div>
                <p className={styles.atwTooltipText}>
                  {tierDetails.isUnlimited
                    ? "Holding limit: Unlimited (Unlimited Tier)."
                    : `Holding limit: ${formatCurrency(balanceCap)} (${tierDetails.tierCode} • ${clicksCount} clicks).`}
                </p>
                <span className={`${styles.atwTooltipHint} ${stateColorClass}`}>
                  {tierDetails.isUnlimited
                    ? "Unlimited holding balance cap active."
                    : ratio >= 0.9
                    ? "Max holding reached! Please withdraw your funds."
                    : ratio >= 0.6
                    ? "Balance is filling up. Prepare to withdraw soon."
                    : "Safe holding balance."}
                </span>
              </motion.div>
            )}
          </AnimatePresence>

          {!user.has_cancelled_monetization && isMonetized ? (
            <>
              <span className={styles.profileStatDot}>·</span>
              <div className={styles.profileStatItem}>
                <VerifiedBadge
                  size={14}
                  color="var(--text-muted)"
                  checkColor="var(--background, #ffffff)"
                  title="Monetized Account"
                />
                <strong className={styles.profileStatValue}>{t("profile.monetized", "Monetized")}</strong>
              </div>
            </>
          ) : null}
        </div>

        {typeof user.monetization_clicks !== "number" ? (
          <div className={styles.renewalSection} aria-busy="true">
            <div className={styles.monetizeProgressHeader}>
              <Skeleton variant="text" width={130} height={13} />
              <Skeleton variant="text" width={75} height={13} />
            </div>
            <div className={`${styles.monetizeProgressTrack} ${styles.skeletonMt8}`}>
              <Skeleton variant="rect" width="100%" height={6} className={styles.skeletonPill} />
            </div>
          </div>
        ) : user.has_cancelled_monetization ? (
          <div className={styles.renewalSection}>
            <p className={styles.monetizeProgressNote}>
              You have voluntarily opted out of monetization. Your wallet balance is preserved. You can reapply anytime.
            </p>
            <Link
              href="/logged-in"
              onClick={() => onSelectTab("monetize")}
              className={`${styles.renewBtn} ${styles.monetizeProgressLink}`}
            >
              {t("profile.reapplyMonetization", "Reapply in Monetization Hub")}
            </Link>
          </div>
        ) : !isMonetized && (
          <div className={styles.renewalSection}>
            <div className={styles.monetizeProgressHeader}>
              <span>{t("profile.monetizationProgress", "Monetization Progress")}</span>
              <span className={styles.monetizeProgressValue}>{clicksCount} / 500 clicks</span>
            </div>
            <div className={styles.monetizeProgressTrack}>
              <div ref={progressFillRef} className={styles.monetizeProgressFill} />
            </div>
            <p className={styles.monetizeProgressNote}>
              {Math.max(0, 500 - clicksCount)} clicks remaining to unlock monetization.
            </p>
            <Link
              href="/logged-in"
              onClick={() => onSelectTab("monetize")}
              className={`${styles.renewBtn} ${styles.monetizeProgressLink}`}
            >
              {t("profile.viewMonetizationDetails", "View Monetization Details")}
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
