"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  User,
  TrendingUp,
  Compass,
  FileText,
  UserCheck,
  Users,
  Wallet,
  LineChart,
  Bookmark,
  Rss,
  MonitorSmartphone,
  History,
  Globe,
  ScrollText,
  ChevronDown,
  LogOut,
  MessageCircle,
  Trash2,
} from "lucide-react";
import styles from "./page.module.css";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { TranslationKey } from "@/lib/i18n/dictionaries";
import { LEGAL_POLICY_LINKS } from "@/lib/legalLinks";

interface AccountNavLinksProps {
  onSelectTab: (tab: string) => void;
  activeCenterView?: "feed" | "bookmarks";
  bookmarkUnreadCount?: number;
}

const NAV_ITEMS: ReadonlyArray<{ tab: string; labelKey: TranslationKey; Icon: typeof User }> = [
  { tab: "profile", labelKey: "nav.profile", Icon: User },
  { tab: "myads", labelKey: "nav.myAds", Icon: TrendingUp },
  { tab: "adPage", labelKey: "nav.createAd", Icon: FileText },
  { tab: "news", labelKey: "nav.createHighlight", Icon: Compass },
  { tab: "monetize", labelKey: "nav.monetization", Icon: UserCheck },
  { tab: "agent", labelKey: "nav.becomeAgent", Icon: Users },
  { tab: "statement", labelKey: "nav.statement", Icon: Wallet },
  { tab: "analytics", labelKey: "nav.analytics", Icon: LineChart },
  { tab: "sessions", labelKey: "nav.sessionHistory", Icon: History },
] as const;

/** Account navigation links rendered in both the desktop drawer and mobile profile drawer. */
export default function AccountNavLinks({
  onSelectTab,
  activeCenterView = "feed",
  bookmarkUnreadCount = 0,
}: AccountNavLinksProps) {
  const { t } = useI18n();
  const [isTermsOpen, setIsTermsOpen] = useState(false);
  const handleMenuLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, tab: string) => {
    if (
      typeof window !== "undefined" &&
      (window.location.pathname === "/logged-in" || window.location.pathname === "/user/logged-in")
    ) {
      e.preventDefault();
    }
    onSelectTab(tab);
  };

  const isBookmarksActive = activeCenterView === "bookmarks";

  return (
    <nav className={styles.menuButtonGroup} aria-label="Account navigation">
      <Link
        href={isBookmarksActive ? "/logged-in?view=feed" : "/logged-in?view=bookmarks"}
        onClick={(e) => handleMenuLinkClick(e, isBookmarksActive ? "feed" : "bookmarks")}
        className={`${styles.menuButton} ${isBookmarksActive ? styles.menuButtonActive : ""}`}
      >
        {isBookmarksActive ? <Rss size={20} strokeWidth={2} /> : <Bookmark size={20} strokeWidth={2} />}
        <span>{isBookmarksActive ? t("nav.feed") : t("nav.bookmark")}</span>
        {!isBookmarksActive && bookmarkUnreadCount > 0 && (
          <span className={styles.navBookmarkBadge}>
            {bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount}
          </span>
        )}
      </Link>
      {NAV_ITEMS.map(({ tab, labelKey, Icon }) => (
        <Link
          key={tab}
          href={`/logged-in?view=${tab}`}
          onClick={(e) => handleMenuLinkClick(e, tab)}
          className={styles.menuButton}
        >
          <Icon size={20} strokeWidth={2} />
          <span>{t(labelKey)}</span>
        </Link>
      ))}
      <div className={styles.menuDivider} role="separator" />
      <Link
        href="/logged-in?view=language"
        onClick={(e) => handleMenuLinkClick(e, "language")}
        className={styles.menuButton}
      >
        <Globe size={20} strokeWidth={2} />
        <span>{t("nav.language")}</span>
      </Link>
      <Link
        href="/logged-in?view=devices"
        onClick={(e) => handleMenuLinkClick(e, "devices")}
        className={styles.menuButton}
      >
        <MonitorSmartphone size={20} strokeWidth={2} />
        <span>{t("nav.activeDevices")}</span>
      </Link>
      <div className={styles.termsMenuWrap} translate="no" lang="en" dir="ltr">
        <button
          type="button"
          onClick={() => setIsTermsOpen((prev) => !prev)}
          aria-expanded={isTermsOpen}
          className={`${styles.menuButton} ${styles.termsToggleBtn} notranslate`}
        >
          <ScrollText size={20} strokeWidth={2} />
          <span>Terms</span>
          <ChevronDown
            size={16}
            strokeWidth={2}
            className={`${styles.termsChevron} ${isTermsOpen ? styles.termsChevronOpen : ""}`}
          />
        </button>
        {isTermsOpen && (
          <div className={styles.termsSubmenu} role="group" aria-label="Terms and policies">
            {LEGAL_POLICY_LINKS.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className={`${styles.termsSubLink} notranslate`}
                translate="no"
                lang="en"
              >
                {item.label}
              </Link>
            ))}
          </div>
        )}
      </div>
      <Link
        href="/logged-in?view=help"
        onClick={(e) => handleMenuLinkClick(e, "help")}
        className={styles.menuButton}
      >
        <MessageCircle size={20} strokeWidth={2} />
        <span>{t("header.helpCenter")}</span>
      </Link>
      <Link href="/user/logout?scope=device&reason=signout" className={styles.menuButton}>
        <LogOut size={20} strokeWidth={2} />
        <span>{t("nav.logout")}</span>
      </Link>
      <Link
        href="/logged-in?view=deactivate"
        onClick={(e) => handleMenuLinkClick(e, "deactivate")}
        className={styles.menuButtonDanger}
      >
        <Trash2 size={20} strokeWidth={2} />
        <span>{t("nav.deactivate")}</span>
      </Link>
    </nav>
  );
}
