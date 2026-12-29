"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useUser } from "@auth0/nextjs-auth0";
import { Sun, Moon, Bell, ArrowUpRight, ArrowDownLeft, Wallet, CheckCircle2, Trash2 } from "lucide-react";
import baseStyles from "../Header/page.module.css";
import notifStyles from "../Header/notifications.module.css";
import { useTheme } from "../ThemeProvider";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { NotificationTranslateControl } from "@/components/ui/NotificationTranslateControl";
import { decodeSharedAdParam } from "@/lib/utils/adShare";
import { clearClientAuthCaches } from "@/lib/utils/clientLogout";
import { writePendingSharedAdId } from "@/lib/utils/scopedClientStorage";
import SidebarMenu from "@/components/SidebarToggle/page";
import SignInModal from "@/components/ui/SignInModal";

const styles = { ...baseStyles, ...notifStyles };

const STATIC_PUBLIC_PATHS = new Set([
  "/",
  "/about",
  "/advert",
  "/advertiser-guidelines",
  "/business-update",
  "/careers",
  "/cookies",
  "/faq",
  "/help",
  "/privacy",
  "/terms",
  "/modal",
]);

interface NotificationItem {
  id: string;
  title?: string;
  message?: string;
  read?: boolean;
  created_at: string;
}

export default function Header() {
  const { t } = useI18n();
  const pathname = usePathname();
  const [menuActive, setMenuActive] = useState(false);
  const [isSmallScreen, setIsSmallScreen] = useState(false);
  const [isSignInOpen, setIsSignInOpen] = useState(false);
  const { user, isLoading } = useUser();
  const { theme, setTheme, isHydrated } = useTheme();
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showHeader, setShowHeader] = useState(true);
  const [selectedNotifs, setSelectedNotifs] = useState<string[]>([]);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [isDeletingNotifs, setIsDeletingNotifs] = useState(false);
  const hamburgerRef = useRef<HTMLDivElement>(null);
  const notifContainerRef = useRef<HTMLDivElement>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollBackoffRef = useRef<number>(30000);
  const pollStoppedRef = useRef<boolean>(false);
  const notifEtagRef = useRef<string | null>(null);
  const notifMutationEpochRef = useRef<number>(0);
  const activeUserKeyRef = useRef<string | null>(null);

  const isStaticPublicPage = Boolean(pathname && STATIC_PUBLIC_PATHS.has(pathname));

  const stripEmoji = (str?: string) => {
    if (!str) return "";
    return str
      .replace(/approved by admin(istrators?)?/gi, "approved")
      .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}]/gu, "")
      .trim();
  };

  const getNotificationIcon = (title: string, message: string) => {
    const t = (title + " " + message).toLowerCase();
    if (t.includes("sent") || t.includes("transfer_sent") || t.includes("money sent")) {
      return <ArrowUpRight size={15} color="#10b981" />;
    }
    if (t.includes("received") || t.includes("transfer_received") || t.includes("money received")) {
      return <ArrowDownLeft size={15} color="#6366f1" />;
    }
    if (t.includes("withdrawal") || t.includes("payout") || t.includes("bank")) {
      return <Wallet size={15} color="#3b82f6" />;
    }
    if (t.includes("limit") || t.includes("holding") || t.includes("suspended") || t.includes("alert")) {
      return <Bell size={15} color="#ef4444" />;
    }
    if (t.includes("threshold") || t.includes("unlocked") || t.includes("completed") || t.includes("success")) {
      return <CheckCircle2 size={15} color="#10b981" />;
    }
    return <Bell size={15} color="var(--primary)" />;
  };

  useEffect(() => {
    if (!menuActive) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (hamburgerRef.current && !hamburgerRef.current.contains(event.target as Node)) {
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

  useEffect(() => {
    const handleResize = () => {
      setIsSmallScreen(window.innerWidth <= 768);
    };

    handleResize();
    window.addEventListener("resize", handleResize);

    let lastScrollPos = 0;
    let isCurrentlyVisible = true;
    const handleScrollEvent = (scrollTop: number) => {
      const isMobile = window.innerWidth <= 768;
      if (!isMobile) {
        if (!isCurrentlyVisible) {
          isCurrentlyVisible = true;
          setShowHeader(true);
        }
        return;
      }
      if (scrollTop > lastScrollPos && scrollTop > 30) {
        if (isCurrentlyVisible) {
          isCurrentlyVisible = false;
          setShowHeader(false);
        }
      } else if (scrollTop < lastScrollPos || scrollTop <= 15) {
        if (!isCurrentlyVisible) {
          isCurrentlyVisible = true;
          setShowHeader(true);
        }
      }
      lastScrollPos = scrollTop;
    };

    const onWindowScroll = () => handleScrollEvent(window.scrollY);
    window.addEventListener("scroll", onWindowScroll, { passive: true });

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
      window.removeEventListener("scroll", onWindowScroll);
    };
  }, []);

  const fetchNotifications = useCallback(async () => {
    if (!user || pollStoppedRef.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;
    const reqEpoch = notifMutationEpochRef.current;

    try {
      const headers: HeadersInit = notifEtagRef.current
        ? { "If-None-Match": notifEtagRef.current }
        : {};
      const res = await fetch("/api/notifications", {
        signal: controller.signal,
        headers,
      });
      if (controller.signal.aborted || reqEpoch !== notifMutationEpochRef.current) return;
      if (res.status === 401 || res.status === 403) {
        pollStoppedRef.current = true;
        notifEtagRef.current = null;
        return;
      }
      if (res.status === 304) {
        const nextEtag = res.headers.get("etag");
        if (nextEtag) notifEtagRef.current = nextEtag;
        pollBackoffRef.current = 30000;
        return;
      }
      if (!res.ok) {
        pollBackoffRef.current = Math.min(pollBackoffRef.current * 2, 120000);
        return;
      }
      const nextEtag = res.headers.get("etag");
      const data = await res.json();
      if (controller.signal.aborted || reqEpoch !== notifMutationEpochRef.current) return;
      notifEtagRef.current = nextEtag || null;
      pollBackoffRef.current = 30000;
      setNotifications(Array.isArray(data) ? data : []);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      pollBackoffRef.current = Math.min(pollBackoffRef.current * 2, 120000);
    }
  }, [user]);

  useEffect(() => {
    const userKey = user?.sub || user?.email || null;
    if (activeUserKeyRef.current !== userKey) {
      activeUserKeyRef.current = userKey;
      notifMutationEpochRef.current += 1;
      notifEtagRef.current = null;
      setNotifications([]);
      setSelectedNotifs([]);
      setIsSelectionMode(false);
    }
    if (!user) {
      return;
    }
    pollStoppedRef.current = false;
    pollBackoffRef.current = 30000;

    if (isStaticPublicPage && !showNotifications) {
      return;
    }

    let timerId: number | null = null;
    let cancelled = false;

    const getJitteredDelay = (baseMs: number) =>
      Math.max(1000, Math.round(baseMs * (0.85 + Math.random() * 0.3)));

    const clearScheduledTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled || pollStoppedRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearScheduledTimer();
      timerId = window.setTimeout(async () => {
        await fetchNotifications();
        scheduleNext();
      }, getJitteredDelay(pollBackoffRef.current));
    };

    void fetchNotifications().then(() => {
      scheduleNext();
    });

    const handleRefresh = () => {
      clearScheduledTimer();
      notifMutationEpochRef.current += 1;
      notifEtagRef.current = null;
      pollBackoffRef.current = 30000;
      void fetchNotifications().then(() => {
        scheduleNext();
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        clearScheduledTimer();
        pollBackoffRef.current = 30000;
        void fetchNotifications().then(() => {
          scheduleNext();
        });
      } else if (document.visibilityState === "hidden") {
        clearScheduledTimer();
        pollAbortRef.current?.abort();
      }
    };

    window.addEventListener("xea:notifications-refresh", handleRefresh);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      clearScheduledTimer();
      pollAbortRef.current?.abort();
      window.removeEventListener("xea:notifications-refresh", handleRefresh);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [user, isStaticPublicPage, showNotifications, fetchNotifications]);

  useEffect(() => {
    if (!showNotifications) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (notifContainerRef.current && !notifContainerRef.current.contains(e.target as Node)) {
        setShowNotifications(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowNotifications(false);
      }
    };
    document.addEventListener("click", handleOutsideClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("click", handleOutsideClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showNotifications]);

  const handleMarkAsRead = async (id: string) => {
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notificationId: id }),
      });
      if (res.ok) {
        notifMutationEpochRef.current += 1;
        pollAbortRef.current?.abort();
        notifEtagRef.current = null;
        setNotifications((prev) =>
          prev.map((n) => (n.id === id ? { ...n, read: true } : n))
        );
      }
    } catch {
      // Ignore transient mark-read failures
    }
  };

  const handleMarkAllAsRead = async () => {
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      if (res.ok) {
        notifMutationEpochRef.current += 1;
        pollAbortRef.current?.abort();
        notifEtagRef.current = null;
        setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      }
    } catch {
      // Ignore transient mark-all failures
    }
  };

  const handleSelectAllNotifs = () => {
    if (selectedNotifs.length === notifications.length) {
      setSelectedNotifs([]);
    } else {
      setSelectedNotifs(notifications.map((n) => n.id));
    }
  };

  const handleToggleSelectNotif = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedNotifs((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleDeleteSelectedNotifs = async () => {
    if (selectedNotifs.length === 0) return;
    const toDelete = new Set(selectedNotifs);
    setIsDeletingNotifs(true);
    try {
      const res = await fetch("/api/notifications", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notificationIds: selectedNotifs }),
      });
      if (res.ok) {
        notifMutationEpochRef.current += 1;
        pollAbortRef.current?.abort();
        notifEtagRef.current = null;
        setNotifications((prev) => {
          const remaining = prev.filter((n) => !toDelete.has(n.id));
          if (remaining.length === 0) {
            setIsSelectionMode(false);
          }
          return remaining;
        });
        setSelectedNotifs([]);
      }
    } catch {
      // Keep selection & list intact on failed delete
    } finally {
      setIsDeletingNotifs(false);
    }
  };

  const handleDeleteAllNotifs = async () => {
    if (!window.confirm("Are you sure you want to delete all notifications?")) return;
    setIsDeletingNotifs(true);
    try {
      const res = await fetch("/api/notifications", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      if (res.ok) {
        notifMutationEpochRef.current += 1;
        pollAbortRef.current?.abort();
        notifEtagRef.current = null;
        setNotifications([]);
        setSelectedNotifs([]);
        setIsSelectionMode(false);
      }
    } catch {
      // Keep list intact on failed delete
    } finally {
      setIsDeletingNotifs(false);
    }
  };

  const unreadCount = notifications.filter((n) => !n.read).length;

  const renderNotificationBell = () => (
    <div className={styles.notificationContainer} ref={notifContainerRef}>
      <button
        type="button"
        onClick={() => setShowNotifications((prev) => !prev)}
        className={styles.notificationBell}
        title="Notifications"
        aria-label="Toggle notifications panel"
        aria-expanded={showNotifications}
      >
        <Bell size={18} />
        {unreadCount > 0 && (
          <span className={styles.notificationBadge}>
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {showNotifications && (
        <div className={styles.notificationDropdown} role="region" aria-label={t("notif.title", "Notifications")}>
          <div className={`${styles.notificationHeader} ${styles.notificationHeaderColumn}`}>
            <div className={styles.notifTitleRow}>
              <h4>{t("notif.title", "Notifications")}</h4>
              <div className={styles.notifActionsRow}>
                {unreadCount > 0 && !isSelectionMode && (
                  <button type="button" onClick={handleMarkAllAsRead} className={styles.markAllBtn}>
                    {t("notif.markAllRead", "Mark all as read")}
                  </button>
                )}
                {notifications.length > 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsSelectionMode((prev) => {
                        if (prev) setSelectedNotifs([]);
                        return !prev;
                      });
                    }}
                    title={isSelectionMode ? t("common.cancel", "Cancel") : t("notif.delete", "Delete")}
                    aria-label={isSelectionMode ? t("common.cancel", "Cancel") : t("notif.delete", "Delete")}
                    className={`${styles.notifDeleteToggleBtn} ${isSelectionMode ? styles.notifDeleteToggleBtnActive : ""}`}
                  >
                    <Trash2 size={15} />
                    {isSelectionMode && <span>{t("common.cancel", "Cancel")}</span>}
                  </button>
                )}
              </div>
            </div>

            {isSelectionMode && notifications.length > 0 && (
              <div className={styles.notifSelectionBar}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectAllNotifs();
                  }}
                  className={`${styles.notifSelectAllBtn} ${selectedNotifs.length === notifications.length ? styles.notifSelectAllBtnActive : ""}`}
                >
                  {selectedNotifs.length === notifications.length ? t("notif.deselectAll", "Deselect All") : t("notif.selectAll", "Select All")}
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeleteSelectedNotifs();
                  }}
                  disabled={selectedNotifs.length === 0 || isDeletingNotifs}
                  className={`${styles.notifDeleteSelectedBtn} ${selectedNotifs.length > 0 ? styles.notifDeleteSelectedBtnActive : ""}`}
                >
                  <Trash2 size={12} /> {t("notif.delete", "Delete")} ({selectedNotifs.length})
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeleteAllNotifs();
                  }}
                  disabled={isDeletingNotifs}
                  className={styles.notifDeleteAllBtn}
                >
                  {t("notif.deleteAll", "Delete All")}
                </button>
              </div>
            )}
          </div>

          <div className={styles.notificationList}>
            {notifications.length === 0 ? (
              <div className={styles.emptyNotifications}>{t("notif.empty", "No notifications yet")}</div>
            ) : (
              notifications.map((n) => (
                <div
                  key={n.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleMarkAsRead(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void handleMarkAsRead(n.id);
                    }
                  }}
                  className={`${styles.notificationItem} ${!n.read ? styles.notificationItemUnread : ""}`}
                >
                  {isSelectionMode && (
                    <input
                      type="checkbox"
                      aria-label={`Select notification ${stripEmoji(n.title)}`}
                      checked={selectedNotifs.includes(n.id)}
                      onClick={(e) => handleToggleSelectNotif(n.id, e)}
                      onChange={() => {}}
                      className={styles.notifCheckbox}
                    />
                  )}
                  <div className={styles.notificationIconWrapper}>
                    {getNotificationIcon(n.title || "", n.message || "")}
                  </div>
                  <div className={styles.notificationContent}>
                    <NotificationTranslateControl
                      title={stripEmoji(n.title)}
                      message={stripEmoji(n.message)}
                      onRender={({ displayTitle, displayMessage, dir, controls }) => (
                        <>
                          <div className={styles.notificationTitle} dir={dir}>{displayTitle}</div>
                          <div className={styles.notificationMsg} dir={dir}>{displayMessage}</div>
                          {controls}
                        </>
                      )}
                    />
                    <span className={styles.notificationTime}>
                      {new Date(n.created_at).toLocaleDateString()} at{" "}
                      {new Date(n.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>
                  {!n.read && <span className={styles.unreadDot} />}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );

  const toggleMenu = () => {
    setMenuActive((prev) => !prev);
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
            theme === "white" ? <Sun size={14} /> : <Moon size={14} />
          ) : (
            <span style={{ display: "inline-block", width: 14, height: 14 }} aria-hidden="true" />
          )}
        </button>
      </div>
    );
  };

  return (
    <header className={`${styles.navbarContainer} ${showHeader ? "" : styles.headerHidden}`}>
      <div className={styles.navbar}>
        <Link href="/" className={styles.logo}>
          <span className={styles.logoText}>Paayh</span>
          <span className={styles.logoDot}>.</span>
        </Link>

        {isSmallScreen ? (
          <div className={styles.mobileRightBar}>
            <SidebarMenu />
            {user && renderNotificationBell()}
            {renderThemeSwitcher()}
            <div className={styles.hamburgerContainer} ref={hamburgerRef}>
              <button
                type="button"
                className={`${styles.hamburger} ${menuActive ? styles.hamburgerActive : ""}`}
                onClick={toggleMenu}
                aria-label="Toggle Navigation Menu"
                aria-expanded={menuActive}
              >
                <span className={styles.bar} aria-hidden="true"></span>
                <span className={styles.bar} aria-hidden="true"></span>
                <span className={styles.bar} aria-hidden="true"></span>
              </button>

              {menuActive && (
                <div className={styles.mobileNav}>
                  {isLoading ? (
                    <div className={styles.authPlaceholderMobile} />
                  ) : user ? (
                    <a
                      href="/auth/logout?scope=device&reason=signout"
                      className={styles.dropdownItem}
                      onClick={() => {
                        setMenuActive(false);
                        clearClientAuthCaches();
                      }}
                    >
                      {t("common.signOut", "Sign Out")}
                    </a>
                  ) : (
                    <button
                      type="button"
                      className={styles.dropdownItem}
                      onClick={() => {
                        setMenuActive(false);
                        setIsSignInOpen(true);
                      }}
                    >
                      {t("common.signIn", "Sign In")}
                    </button>
                  )}
                  <Link href="/help" className={styles.dropdownItem} onClick={() => setMenuActive(false)}>
                    {t("header.helpCenter", "Help Center")}
                  </Link>
                  <Link href="/about" className={styles.dropdownItem} onClick={() => setMenuActive(false)}>
                    {t("header.about", "About")}
                  </Link>
                </div>
              )}
            </div>
          </div>
        ) : (
          <nav className={styles.desktopNav} aria-label="Primary navigation">
            <Link href="/about" className={styles.navLink}>
              {t("header.about", "About")}
            </Link>
            <Link href="/help" className={styles.navLink}>
              {t("header.helpCenter", "Help Center")}
            </Link>
            <SidebarMenu />
            {user && renderNotificationBell()}
            {renderThemeSwitcher()}
            {isLoading ? (
              <div className={styles.authPlaceholderDesktop} />
            ) : user ? (
              <a
                href="/auth/logout?scope=device&reason=signout"
                className={styles.signOutBtn}
                onClick={() => {
                  clearClientAuthCaches();
                }}
              >
                {t("common.signOut", "Sign Out")}
              </a>
            ) : (
              <button type="button" className={styles.ctaBtn} onClick={() => setIsSignInOpen(true)}>
                {t("common.signIn", "Sign In")}
              </button>
            )}
          </nav>
        )}
      </div>
      <SignInModal isOpen={isSignInOpen} onClose={() => setIsSignInOpen(false)} />
    </header>
  );
}
