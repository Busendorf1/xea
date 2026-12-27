"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { useUser } from "@auth0/nextjs-auth0";
import { Sun, Moon, Bookmark } from "lucide-react";
import { useBookmarkSummary } from "@/lib/hooks/useBookmarks";
import { decodeSharedAdParam } from "@/lib/utils/adShare";
import { writePendingSharedAdId } from "@/lib/utils/scopedClientStorage";
import { useTheme } from "../ThemeProvider";
import { useI18n } from "@/lib/i18n/I18nProvider";
import SidebarMenu from "../SidebarToggle/page";
import SignInModal from "@/components/ui/SignInModal";
import styles from "../HeaderJoin/page.module.css";

function persistActiveTab(tab: "feed" | "bookmarks") {
  try {
    sessionStorage.setItem("paayh_active_tab", tab);
    document.cookie = `paayh_active_tab=${tab}; path=/; max-age=604800; SameSite=Lax`;
    window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab } }));
  } catch {
    // Ignore storage/cookie errors in restricted WebViews
  }
}

export default function HeaderJoin() {
  const { t } = useI18n();
  const [menuActive, setMenuActive] = useState(false);
  const [isSmallScreen, setIsSmallScreen] = useState(false);
  const [isSignInOpen, setIsSignInOpen] = useState(false);
  const { user, isLoading } = useUser();
  const { theme, setTheme, isHydrated } = useTheme();
  const [showHeader, setShowHeader] = useState(true);
  const headerRef = useRef<HTMLElement>(null);
  const { unreadCount: bookmarkUnreadCount } = useBookmarkSummary();

  // Close hamburger dropdown on click outside or Escape
  useEffect(() => {
    if (!menuActive) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setMenuActive(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuActive(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuActive]);

  // Detect screen size and scroll position to hide header banner on mobile scroll down
  useEffect(() => {
    const handleResize = () => {
      setIsSmallScreen(window.innerWidth <= 991);
    };

    handleResize();
    window.addEventListener("resize", handleResize);

    let lastScrollPos = 0;
    const handleScroll = () => {
      const isMobile = window.innerWidth <= 768;
      if (!isMobile) {
        setShowHeader(true);
        return;
      }
      const currentScroll = window.scrollY;
      if (currentScroll > lastScrollPos && currentScroll > 25) {
        setShowHeader(false);
      } else if (currentScroll < lastScrollPos || currentScroll <= 15) {
        setShowHeader(true);
      }
      lastScrollPos = currentScroll;
    };

    window.addEventListener("scroll", handleScroll, { passive: true });

    try {
      const urlParams = new URLSearchParams(window.location.search);
      const rawParam =
        urlParams.get("Earn Ads by Paayh") ||
        urlParams.get("blurb") ||
        urlParams.get("adId");
      const decodedId = decodeSharedAdParam(rawParam);
      if (decodedId) {
        writePendingSharedAdId(decodedId);
      }
    } catch {
      // Ignore invalid query parameters or storage restrictions
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll);
    };
  }, []);

  const toggleMenu = () => {
    if (isSmallScreen) {
      setMenuActive((prev) => !prev);
    }
  };

  const renderThemeSwitcher = () => {
    const cycleTheme = () => {
      setTheme(theme === "white" ? "dark" : "white");
    };

    return (
      <div className={styles.themeSwitcher}>
        <button
          type="button"
          onClick={cycleTheme}
          className={`${styles.themeBtn} ${styles.themeBtnActive}`}
          title={
            !isHydrated
              ? "Toggle Theme"
              : theme === "white"
                ? "Switch to Dark Mode"
                : "Switch to Light Mode"
          }
          aria-label="Toggle Theme"
        >
          {isHydrated ? (
            theme === "white" ? <Sun size={15} /> : <Moon size={15} />
          ) : (
            <span style={{ display: "inline-block", width: 15, height: 15 }} aria-hidden="true" />
          )}
        </button>
      </div>
    );
  };

  return (
    <header ref={headerRef} className={`${styles.header} ${showHeader ? "" : styles.headerHidden}`}>
      <Link
        href={user ? "/logged-in" : "/"}
        onClick={() => {
          if (user) {
            persistActiveTab("feed");
          }
        }}
      >
        <div className={styles.name}>
          <p className={styles.baggyt}>Paayh</p>
          <span className={styles.bag}>{t("header.tagline", "Your feeds are ads")}</span>
        </div>
      </Link>
      {isSmallScreen ? (
        <>
          <div className={styles.mobileActions}>
            {renderThemeSwitcher()}
            {!isLoading && !user && (
              <div className={styles.create}>
                <button type="button" onClick={() => setIsSignInOpen(true)} className={styles.signInBtn}>
                  Sign In
                </button>
              </div>
            )}
            {!isLoading && user && <SidebarMenu />}
            <div className={styles.menu}>
              <button
                type="button"
                className={styles.hamburger}
                onClick={toggleMenu}
                aria-label="Toggle Navigation Menu"
                aria-expanded={menuActive}
                aria-controls="header-join-mobile-menu"
              >
                <span className={styles.bar} aria-hidden="true"></span>
                <span className={styles.bar} aria-hidden="true"></span>
                <span className={styles.bar} aria-hidden="true"></span>
              </button>
            </div>
          </div>
          <nav
            id="header-join-mobile-menu"
            aria-label="Mobile navigation"
            className={`${styles.end} ${menuActive ? styles.showMenu : ""} ${styles.mobileDropdown}`}
          >
            <div className={styles.create}>
              <Link
                href={user ? "/logged-in?view=feed" : "/"}
                onClick={() => {
                  setMenuActive(false);
                  if (user) {
                    persistActiveTab("feed");
                  }
                }}
              >
                Home
              </Link>
            </div>
            {!isLoading && user && (
              <div className={styles.create}>
                <Link
                  href="/logged-in?view=bookmarks"
                  onClick={() => {
                    setMenuActive(false);
                    persistActiveTab("bookmarks");
                  }}
                  className={styles.bookmarkLinkMobile}
                >
                  <Bookmark size={14} strokeWidth={2} />
                  <span>
                    Bookmark{bookmarkUnreadCount > 0 ? ` (${bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount})` : ""}
                  </span>
                </Link>
              </div>
            )}
            <div className={styles.create}>
              <Link href="/privacy" onClick={() => setMenuActive(false)}>Policies</Link>
            </div>
            <div className={styles.create}>
              <Link href="/faq" onClick={() => setMenuActive(false)}>Faq</Link>
            </div>
            {!isLoading && !user && (
              <div className={styles.create}>
                <button
                  type="button"
                  onClick={() => {
                    setMenuActive(false);
                    setIsSignInOpen(true);
                  }}
                  className={styles.signInBtn}
                >
                  Sign In
                </button>
              </div>
            )}
          </nav>
        </>
      ) : (
        <nav className={styles.end} aria-label="Primary navigation">
          <div className={styles.create}>
            <Link
              href={user ? "/logged-in?view=feed" : "/"}
              onClick={() => {
                if (user) {
                  persistActiveTab("feed");
                }
              }}
            >
              Home
            </Link>
          </div>
          {!isLoading && user && (
            <div className={styles.create}>
              <Link
                href="/logged-in?view=bookmarks"
                onClick={() => {
                  persistActiveTab("bookmarks");
                }}
                className={styles.bookmarkLinkDesktop}
              >
                <Bookmark size={14} strokeWidth={2} />
                <span>
                  Bookmark{bookmarkUnreadCount > 0 ? ` (${bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount})` : ""}
                </span>
              </Link>
            </div>
          )}
          <div className={styles.create}>
            <Link href="/privacy">Policies</Link>
          </div>
          <div className={styles.create}>
            <Link href="/faq">Faq</Link>
          </div>
          {!isLoading && user && <SidebarMenu />}
          {renderThemeSwitcher()}
        </nav>
      )}
      <SignInModal isOpen={isSignInOpen} onClose={() => setIsSignInOpen(false)} />
    </header>
  );
}
