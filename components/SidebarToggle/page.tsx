'use client';

import { useState, useRef, useEffect } from "react";
import Link from "next/link";
import { Bookmark, ChevronDown, Settings } from "lucide-react";
import { useUser } from "@auth0/nextjs-auth0";
import { useBookmarkSummary } from "@/lib/hooks/useBookmarks";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { LEGAL_POLICY_LINKS } from "@/lib/legalLinks";

import styles from "./page.module.css";

export default function SidebarMenu() {
  const { t } = useI18n();
  const { user, isLoading } = useUser();
  const [showMenu, setShowMenu] = useState(false);
  const [isTermsOpen, setIsTermsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const { unreadCount: bookmarkUnreadCount } = useBookmarkSummary();

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowMenu(false);
        setIsTermsOpen(false);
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
      window.scrollTo({ top: 0, behavior: "auto" });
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
        aria-label={t("header.accountSettings", "Account Settings")}
        title={t("nav.accountMenu", "Account Menu")}
      >
        <Settings size={20} />
      </button>
      {showMenu && (
        <div className={styles.menuButtonGroup}>
          <Link href="/logged-in?view=bookmarks" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "bookmarks")}>
            <span className={styles.bookmarkLabel}>
              <Bookmark size={14} />
              <span>{t("nav.bookmark")}{bookmarkUnreadCount > 0 ? ` (${bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount})` : ""}</span>
            </span>
          </Link>
          <Link href="/logged-in?view=profile" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "profile")}>{t("nav.profile")}</Link>
          <Link href="/logged-in?view=myads" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "myads")}>{t("nav.myAds")}</Link>
          <Link href="/logged-in?view=news" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "news")}>{t("nav.createHighlight")}</Link>
          <Link href="/logged-in?view=adPage" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "adPage")}>{t("nav.createAd")}</Link>
          <Link href="/logged-in?view=monetize" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "monetize")}>{t("nav.monetization")}</Link>
          <Link href="/logged-in?view=agent" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "agent")}>{t("nav.becomeAgent")}</Link>
          <Link href="/logged-in?view=statement" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "statement")}>{t("nav.statement")}</Link>
          <Link href="/logged-in?view=analytics" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "analytics")}>{t("nav.analytics")}</Link>
          <Link href="/logged-in?view=sessions" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "sessions")}>{t("nav.sessionHistory")}</Link>
          <Link href="/logged-in?view=language" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "language")}>{t("nav.language")}</Link>
          <Link href="/logged-in?view=devices" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "devices")}>{t("nav.activeDevices")}</Link>
          <div className={styles.termsMenuWrap} translate="no" lang="en" dir="ltr">
            <button
              type="button"
              className={`${styles.menuButton} ${styles.termsToggleBtn} notranslate`}
              aria-expanded={isTermsOpen}
              onClick={() => setIsTermsOpen((prev) => !prev)}
            >
              <span>Terms</span>
              <ChevronDown
                size={14}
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
                    onClick={() => {
                      setShowMenu(false);
                      setIsTermsOpen(false);
                    }}
                  >
                    {item.label}
                  </Link>
                ))}
              </div>
            )}
          </div>
          <Link href="/logged-in?view=help" className={styles.menuButton} onClick={(e) => handleMenuLinkClick(e, "help")}>{t("header.helpCenter")}</Link>
          <Link href="/user/logout?scope=device&reason=signout" className={styles.menuButton} onClick={() => setShowMenu(false)}>{t("nav.logout")}</Link>
          <Link href="/logged-in?view=deactivate" className={styles.menuButtonDanger} onClick={(e) => handleMenuLinkClick(e, "deactivate")}>{t("nav.deactivate")}</Link>
        </div>
      )}
    </div>
  );
}
