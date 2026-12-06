"use client";

import React from "react";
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
  LogOut,
  Trash2,
} from "lucide-react";
import styles from "./page.module.css";

interface AccountNavLinksProps {
  onSelectTab: (tab: string) => void;
  activeCenterView?: "feed" | "bookmarks";
  bookmarkUnreadCount?: number;
}

const NAV_ITEMS = [
  { tab: "profile", label: "Profile", Icon: User },
  { tab: "myads", label: "My Ads", Icon: TrendingUp },
  { tab: "adPage", label: "Create Ad", Icon: FileText },
  { tab: "news", label: "Create Highlight", Icon: Compass },
  { tab: "monetize", label: "Monetization", Icon: UserCheck },
  { tab: "agent", label: "Become an Agent", Icon: Users },
  { tab: "statement", label: "Statement", Icon: Wallet },
  { tab: "analytics", label: "Analytics", Icon: LineChart },
] as const;

/** Account navigation links rendered in both the desktop drawer and mobile profile drawer. */
export default function AccountNavLinks({
  onSelectTab,
  activeCenterView = "feed",
  bookmarkUnreadCount = 0,
}: AccountNavLinksProps) {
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
        <span>{isBookmarksActive ? "Feed" : "Bookmark"}</span>
        {!isBookmarksActive && bookmarkUnreadCount > 0 && (
          <span className={styles.navBookmarkBadge}>
            {bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount}
          </span>
        )}
      </Link>
      {NAV_ITEMS.map(({ tab, label, Icon }) => (
        <Link
          key={tab}
          href={`/logged-in?view=${tab}`}
          onClick={(e) => handleMenuLinkClick(e, tab)}
          className={styles.menuButton}
        >
          <Icon size={20} strokeWidth={2} />
          <span>{label}</span>
        </Link>
      ))}
      <div className={styles.menuDivider} role="separator" />
      <Link href="/user/logout" className={styles.menuButton}>
        <LogOut size={20} strokeWidth={2} />
        <span>Log out</span>
      </Link>
      <Link
        href="/logged-in?view=deactivate"
        onClick={(e) => handleMenuLinkClick(e, "deactivate")}
        className={styles.menuButtonDanger}
      >
        <Trash2 size={20} strokeWidth={2} />
        <span>Deactivate account</span>
      </Link>
    </nav>
  );
}
