import React from "react";
import Skeleton from "./Skeleton";
import feedStyles from "./FeedSkeleton.module.css";
import styles from "./PageSkeletons.module.css";

/**
 * High-performance Page Skeletons for seamless Suspense fallbacks.
 * Replaces all generic loaders/spinners across page and tab transitions.
 */

export function MonetizeSkeleton() {
  return (
    <div className={styles.container860} aria-busy="true" aria-label="Loading monetization status">
      {/* Header Skeleton */}
      <div className={styles.headerBlock}>
        <Skeleton variant="title" width={220} height={32} />
        <Skeleton variant="text" width="60%" height={16} className={styles.mt8} />
      </div>

      {/* Main Status Hero Card */}
      <div className={styles.heroCard}>
        <div className={styles.heroRow}>
          <div className={styles.heroLead}>
            <Skeleton variant="rect" width={52} height={52} className={styles.radiusCircle} />
            <div>
              <Skeleton variant="title" width={180} height={22} />
              <Skeleton variant="text" width={280} height={14} className={styles.mt6} />
            </div>
          </div>
          <Skeleton variant="rect" width={120} height={36} className={styles.radiusPill} />
        </div>
      </div>

      {/* Progress & Milestone Card */}
      <div className={styles.heroCard}>
        <div className={styles.rowBetweenCenterMb16}>
          <Skeleton variant="title" width={160} height={20} />
          <Skeleton variant="rect" width={60} height={24} className={styles.radius8} />
        </div>
        <Skeleton variant="text" width="90%" height={14} />
        <Skeleton variant="text" width="70%" height={14} className={styles.mt6} />
        <div className={styles.mt20}>
          <Skeleton variant="rect" width="100%" height={10} className={styles.radiusPill} />
        </div>
        <div className={styles.rowBetweenMt12}>
          <Skeleton variant="text" width={100} height={14} />
          <Skeleton variant="text" width={100} height={14} />
        </div>
      </div>

      {/* Policy Card */}
      <div className={styles.policyCard}>
        <Skeleton variant="title" width={140} height={18} />
        <Skeleton variant="text" width="95%" height={13} className={styles.mt8} />
        <Skeleton variant="text" width="85%" height={13} className={styles.mt6} />
      </div>
    </div>
  );
}

export function FormSkeleton() {
  return (
    <div className={styles.container760} aria-busy="true" aria-label="Loading form">
      <Skeleton variant="title" width={240} height={28} />
      <Skeleton variant="text" width="50%" height={16} className={styles.mt8Mb24} />

      <div className={styles.stack20}>
        <div>
          <Skeleton variant="text" width={120} height={14} className={styles.mb8} />
          <Skeleton variant="rect" width="100%" height={46} className={styles.radius10} />
        </div>
        <div>
          <Skeleton variant="text" width={140} height={14} className={styles.mb8} />
          <Skeleton variant="rect" width="100%" height={110} className={styles.radius10} />
        </div>
        <div>
          <Skeleton variant="text" width={110} height={14} className={styles.mb8} />
          <Skeleton variant="rect" width="100%" height={160} className={styles.radius12} />
        </div>
        <div className={styles.formActions}>
          <Skeleton variant="rect" width={100} height={42} className={styles.radius10} />
          <Skeleton variant="rect" width={140} height={42} className={styles.radius10} />
        </div>
      </div>
    </div>
  );
}

export function PublicationsSkeleton() {
  return (
    <div className={styles.container860} aria-busy="true" aria-label="Loading publications">
      <div className={styles.rowBetweenCenterMb24}>
        <Skeleton variant="title" width={180} height={30} />
        <Skeleton variant="rect" width={160} height={38} className={styles.radiusPill} />
      </div>

      <div className={styles.tabsRow}>
        <Skeleton variant="rect" width={90} height={32} className={styles.radius8} />
        <Skeleton variant="rect" width={90} height={32} className={styles.radius8} />
        <Skeleton variant="rect" width={90} height={32} className={styles.radius8} />
      </div>

      <div className={styles.stack16}>
        {[1, 2, 3].map((n) => (
          <div key={n} className={styles.publicationCard}>
            <div className={styles.rowBetween}>
              <Skeleton variant="title" width={140} height={18} />
              <Skeleton variant="rect" width={70} height={22} className={styles.radius6} />
            </div>
            <Skeleton variant="text" width="85%" height={14} />
            <div className={styles.metaRow}>
              <Skeleton variant="text" width={80} height={12} />
              <Skeleton variant="text" width={80} height={12} />
              <Skeleton variant="text" width={80} height={12} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function StatementSkeleton() {
  return (
    <div className={styles.container960} aria-busy="true" aria-label="Loading statement history">
      {/* Header & Balance Skeleton */}
      <div className={styles.rowBetweenCenterWrapMb24}>
        <div>
          <Skeleton variant="title" width={220} height={28} />
          <Skeleton variant="text" width={160} height={14} className={styles.mt6} />
        </div>
        <Skeleton variant="rect" width={110} height={36} className={styles.radiusPill} />
      </div>

      {/* 4 Stat Cards Grid */}
      <div className={styles.statsGrid}>
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className={styles.statCard}>
            <Skeleton variant="rect" width={32} height={32} className={styles.radius8Mb12} />
            <Skeleton variant="text" width={90} height={13} className={styles.mb6} />
            <Skeleton variant="title" width={130} height={22} />
          </div>
        ))}
      </div>

      {/* Filter Tabs Skeleton */}
      <div className={styles.filterTabsScroll}>
        {[80, 100, 90, 85, 95].map((w, idx) => (
          <Skeleton key={idx} variant="rect" width={w} height={32} className={styles.radius8Shrink0} />
        ))}
      </div>

      {/* Statement Transaction Rows */}
      <div className={styles.stack12}>
        {[1, 2, 3, 4, 5].map((row) => (
          <div key={row} className={styles.statementRowCard}>
            <div className={styles.statementRowLead}>
              <Skeleton variant="rect" width={38} height={38} className={styles.radius10} />
              <div>
                <Skeleton variant="title" width={140} height={16} />
                <Skeleton variant="text" width={100} height={12} className={styles.mt6} />
              </div>
            </div>
            <div className={styles.statementRowTrail}>
              <Skeleton variant="title" width={90} height={18} />
              <Skeleton variant="rect" width={60} height={18} className={styles.radius6} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ProfileSkeleton() {
  return (
    <div className={styles.container760} aria-busy="true" aria-label="Loading profile">
      {/* Banner & Avatar */}
      <Skeleton variant="rect" width="100%" height={120} className={styles.profileBanner} />
      <div className={styles.profileAvatarWrap}>
        <Skeleton variant="avatar" width={80} height={80} className={styles.profileAvatar} />
      </div>
      <Skeleton variant="title" width={200} height={24} className={styles.mb8} />
      <Skeleton variant="text" width={120} height={14} className={styles.mb16} />
      <Skeleton variant="text" width="80%" height={14} className={styles.mb24} />

      <div className={styles.stack16}>
        {[1, 2, 3].map((n) => (
          <div key={n} className={styles.profileFieldsRow}>
            <Skeleton variant="rect" width="50%" height={44} className={styles.radius10} />
            <Skeleton variant="rect" width="50%" height={44} className={styles.radius10} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function FeedPageSkeleton() {
  return (
    <div className={feedStyles.feedSkeletonContainer} aria-busy="true" aria-label="Loading page">
      {[1, 2, 3].map((index) => (
        <div key={index} className={feedStyles.cardSkeleton}>
          <div className={styles.feedCardHeader}>
            <Skeleton variant="avatar" width={42} height={42} className={styles.radiusCircle} />
            <div className={styles.feedCardHeaderMeta}>
              <Skeleton variant="title" width={120} height={16} />
              <Skeleton variant="text" width={80} height={12} />
            </div>
            <Skeleton variant="rect" width={64} height={24} className={styles.radiusPill} />
          </div>
          <Skeleton variant="text" width="94%" height={14} className={styles.mb6} />
          <Skeleton variant="text" width="82%" height={14} className={styles.mb12} />
          <Skeleton variant="rect" width="100%" height={240} className={styles.radius12Mb12} />
          <div className={styles.rowBetweenCenter}>
            <div className={styles.feedCardActionsLead}>
              <Skeleton variant="rect" width={32} height={32} className={styles.radius8} />
              <Skeleton variant="rect" width={32} height={32} className={styles.radius8} />
              <Skeleton variant="rect" width={32} height={32} className={styles.radius8} />
            </div>
            <Skeleton variant="rect" width={90} height={32} className={styles.radiusPill} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function GeneralPageSkeleton() {
  return (
    <div className={styles.container960Wide} aria-busy="true" aria-label="Loading">
      <Skeleton variant="title" width={260} height={32} className={styles.mb12} />
      <Skeleton variant="text" width="55%" height={16} className={styles.mb28} />
      <FeedPageSkeleton />
    </div>
  );
}
