'use client';

import { useState, useRef, useEffect } from "react";
import Link from "next/link";
import { Bookmark, Settings } from "lucide-react";
import { useUser } from "@auth0/nextjs-auth0";
import { useBookmarkSummary } from "@/lib/hooks/useBookmarks";

import styles from "./page.module.css";

export default function SidebarMenu() {
  const { user, isLoading } = useUser();
  const [showMenu, setShowMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const { unreadCount: bookmarkUnreadCount } = useBookmarkSummary();

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowMenu(false);
      }
    };
    if (showMenu) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [showMenu]);

  const selectTab = (tab: string) => {
    sessionStorage.setItem("paayh_active_tab", tab);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab } }));
    }
    setShowMenu(false);
  };

  const handleMenuLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, tab: string) => {
    if (
      typeof window !== "undefined" &&
      (window.location.pathname === "/logged-in" || window.location.pathname === "/user/logged-in")
    ) {
      e.preventDefault();
    }
    selectTab(tab);
  };

  if (isLoading || !user) {
    return null;
  }

  return (
    <div className={styles.accountMenuContainer} ref={menuRef}>
      <button 
        type="button"
        onClick={() => setShowMenu(!showMenu)} 
        className={styles.toggleBtn}
        aria-label="Account Settings"
        title="Account Menu"
      >
        <Settings size={20} />
      </button>
      {showMenu && (
        <div className={styles.menuButtonGroup}>
          <Link href="/logged-in?view=bookmarks" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "bookmarks")}>
            <span className={styles.bookmarkLabel}>
              <Bookmark size={14} />
              <span>Bookmark{bookmarkUnreadCount > 0 ? ` (${bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount})` : ""}</span>
            </span>
          </Link>
          <Link href="/logged-in?view=profile" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "profile")}>Profile</Link>
          <Link href="/logged-in?view=myads" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "myads")}>My Ads</Link>
          <Link href="/logged-in?view=news" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "news")}>Create Highlight</Link>
          <Link href="/logged-in?view=adPage" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "adPage")}>Create Ad</Link>
          <Link href="/logged-in?view=monetize" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "monetize")}>Monetization</Link>
          <Link href="/logged-in?view=agent" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "agent")}>Become an Agent</Link>
          <Link href="/logged-in?view=statement" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "statement")}>Statement</Link>
          <Link href="/logged-in?view=analytics" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "analytics")}>Analytics</Link>
          <Link href="/user/logout" className={styles.menuButton} onClick={() => setShowMenu(false)}>Logout</Link>
          <Link href="/logged-in?view=deactivate" className={styles.menuButtonDanger} onClick={(e) => handleMenuLinkClick(e, "deactivate")}>Deactivate Account</Link>
        </div>
      )}
    </div>
  );
}
