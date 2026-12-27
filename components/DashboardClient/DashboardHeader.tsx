"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { Sun, Moon, Compass, User, Bell, Coins, Plus, Trash2, ArrowUpRight, ArrowDownLeft, Wallet, CheckCircle2, Bookmark, Rss } from "lucide-react";
import headerStyles from "./DashboardHeader.module.css";
import notifStyles from "./DashboardNotifications.module.css";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { NotificationTranslateControl } from "@/components/ui/NotificationTranslateControl";

const styles = { ...headerStyles, ...notifStyles };

interface DashboardHeaderProps {
  theme: string;
  onCycleTheme: () => void;
  isMobile: boolean;
  isTablet: boolean;
  isDualScreen?: boolean;
  isDualHorizontal?: boolean;
  isDualVertical?: boolean;
  showHeader: boolean;
  showProfileTablet: boolean;
  onToggleProfileTablet: () => void;
  showHighlightsMobile: boolean;
  showProfileMobile: boolean;
  onToggleHighlightsMobile: () => void;
  onToggleProfileMobile: () => void;
  onCloseAllToggles: () => void;
  notifications: any[];
  onRefreshNotifications?: () => void;
  onMarkAsRead: (id: string) => Promise<void>;
  onMarkAllAsRead: () => Promise<void>;
  onDeleteSelectedNotifs: (ids: string[]) => Promise<void>;
  onDeleteAllNotifs: () => Promise<void>;
  showEarnFeedback: boolean;
  showMutualFeedback: boolean;
  centerView?: "feed" | "bookmarks";
  onSelectCenterView?: (view: "feed" | "bookmarks") => void;
  bookmarkUnreadCount?: number;
}

const stripEmoji = (str: string) => {
  if (!str) return "";
  return str
    .replace(/approved by admin(istrators?)?/gi, "approved")
    .replace(
      /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}]/gu,
      ""
    )
    .trim();
};

const getNotificationIcon = (title: string, message: string) => {
  const t = (title + " " + message).toLowerCase();
  if (t.includes("sent") || t.includes("transfer_sent") || t.includes("money sent")) {
    return <ArrowUpRight size={15} color="var(--success)" />;
  }
  if (t.includes("received") || t.includes("transfer_received") || t.includes("money received")) {
    return <ArrowDownLeft size={15} color="var(--success)" />;
  }
  if (t.includes("withdrawal") || t.includes("payout") || t.includes("bank")) {
    return <Wallet size={15} color="var(--primary)" />;
  }
  if (t.includes("limit") || t.includes("holding") || t.includes("suspended") || t.includes("alert")) {
    return <Bell size={15} color="var(--danger)" />;
  }
  if (t.includes("threshold") || t.includes("unlocked") || t.includes("completed") || t.includes("success")) {
    return <CheckCircle2 size={15} color="var(--success)" />;
  }
  return <Bell size={15} color="var(--primary)" />;
};

export default function DashboardHeader({
  theme,
  onCycleTheme,
  isMobile,
  isTablet,
  isDualScreen = false,
  isDualHorizontal = false,
  isDualVertical = false,
  showHeader,
  showProfileTablet,
  onToggleProfileTablet,
  showHighlightsMobile,
  showProfileMobile,
  onToggleHighlightsMobile,
  onToggleProfileMobile,
  onCloseAllToggles,
  notifications,
  onRefreshNotifications,
  onMarkAsRead,
  onMarkAllAsRead,
  onDeleteSelectedNotifs,
  onDeleteAllNotifs,
  showEarnFeedback,
  showMutualFeedback,
  centerView = "feed",
  onSelectCenterView,
  bookmarkUnreadCount = 0,
}: DashboardHeaderProps) {
  const { t } = useI18n();
  const [showNotifications, setShowNotifications] = useState(false);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedNotifs, setSelectedNotifs] = useState<string[]>([]);
  const [isDeletingNotifs, setIsDeletingNotifs] = useState(false);

  const unreadCount = notifications.filter((n) => !n.read).length;

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (showNotifications && !target.closest(`.${styles.notificationContainer}`)) {
        setShowNotifications(false);
      }
    };
    document.addEventListener("click", handleOutsideClick);
    return () => document.removeEventListener("click", handleOutsideClick);
  }, [showNotifications]);

  const handleToggleSelectNotif = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedNotifs((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const handleSelectAllNotifs = () => {
    if (selectedNotifs.length === notifications.length) {
      setSelectedNotifs([]);
    } else {
      setSelectedNotifs(notifications.map((n) => n.id));
    }
  };

  const handleDeleteSelected = async () => {
    if (selectedNotifs.length === 0) return;
    if (!confirm(`Delete ${selectedNotifs.length} selected notification(s)?`)) return;
    setIsDeletingNotifs(true);
    try {
      await onDeleteSelectedNotifs(selectedNotifs);
      setSelectedNotifs([]);
      if (notifications.length <= selectedNotifs.length) {
        setIsSelectionMode(false);
      }
    } finally {
      setIsDeletingNotifs(false);
    }
  };

  const handleDeleteAll = async () => {
    if (notifications.length === 0) return;
    if (!confirm("Are you sure you want to delete ALL notifications?")) return;
    setIsDeletingNotifs(true);
    try {
      await onDeleteAllNotifs();
      setSelectedNotifs([]);
      setIsSelectionMode(false);
    } finally {
      setIsDeletingNotifs(false);
    }
  };

  const renderNotificationBell = () => (
    <div className={`${styles.notificationContainer} ${styles.notificationRow}`}>
      {showEarnFeedback && (
        <span className={styles.feedbackIconWrap} title="Earnings enqueued">
          <Coins size={18} color="var(--success)" className={styles.feedbackIcon} />
        </span>
      )}
      {showMutualFeedback && (
        <span className={styles.feedbackIconWrap} title="Mutual connected">
          <Plus size={18} color="var(--primary)" className={styles.feedbackIcon} />
        </span>
      )}
      <button
        onClick={() => {
          const nextOpen = !showNotifications;
          setShowNotifications(nextOpen);
          if (nextOpen) {
            onRefreshNotifications?.();
          }
        }}
        className={styles.notificationBell}
        title={t("notif.title", "Notifications")}
        aria-label={t("notif.title", "Notifications")}
      >
        <Bell size={20} />
        {unreadCount > 0 && <span className={styles.notificationBadge}>{unreadCount}</span>}
      </button>

      {showNotifications && (
        <div className={styles.notificationDropdown}>
          <div className={styles.notificationHeader}>
            <div className={styles.notificationHeaderTop}>
              <h4>{t("notif.title", "Notifications")}</h4>
              <div className={styles.notificationActionsGroup}>
                {unreadCount > 0 && !isSelectionMode && (
                  <button onClick={onMarkAllAsRead} className={styles.markAllBtn}>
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
                    className={`${styles.notifToggleSelectionBtn} ${
                      isSelectionMode ? styles.notifToggleSelectionBtnActive : ""
                    }`}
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
                  className={`${styles.notifSelectAllBtn} ${
                    selectedNotifs.length === notifications.length ? styles.notifSelectAllBtnActive : ""
                  }`}
                >
                  {selectedNotifs.length === notifications.length
                    ? t("notif.deselectAll", "Deselect All")
                    : t("notif.selectAll", "Select All")}
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteSelected();
                  }}
                  disabled={selectedNotifs.length === 0 || isDeletingNotifs}
                  className={`${styles.notifDeleteSelectedBtn} ${
                    selectedNotifs.length === 0 || isDeletingNotifs ? styles.notifDeleteSelectedBtnDisabled : ""
                  }`}
                >
                  <Trash2 size={12} /> {t("notif.delete", "Delete")} ({selectedNotifs.length})
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteAll();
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
                  onClick={() => onMarkAsRead(n.id)}
                  className={`${styles.notificationItem} ${!n.read ? styles.notificationItemUnread : ""}`}
                >
                  {isSelectionMode && (
                    <input
                      type="checkbox"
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

  const renderThemeSwitcher = () => (
    <div className={styles.themeSwitcher}>
      <button
        onClick={onCycleTheme}
        className={`${styles.themeBtn} ${styles.themeBtnActive}`}
        title={theme === "white" ? "Switch to Dark Mode" : "Switch to Light Mode"}
        aria-label="Toggle Theme"
      >
        {theme === "white" ? <Sun size={14} /> : <Moon size={14} />}
      </button>
    </div>
  );

  return (
    <header className={`${styles.header} ${showHeader ? styles.headerVisible : styles.headerHidden}`}>
      <div className={styles.headerContent}>
        {/* Logo / App Name */}
        <div
          className={styles.logoGroup}
          onClick={() => {
            if (isDualScreen) {
              onCloseAllToggles();
              onSelectCenterView?.("feed");
            } else if (isMobile) {
              onCloseAllToggles();
            } else if (isTablet) {
              onToggleProfileTablet();
            } else {
              if (typeof window !== "undefined") {
                try {
                  sessionStorage.setItem("paayh_active_tab", "feed");
                  document.cookie = "paayh_active_tab=feed; path=/; max-age=604800; SameSite=Lax";
                } catch {}
                window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
              }
            }
          }}
          title={
            isDualScreen
              ? "Go to Feed"
              : isMobile
                ? "Go to Feed"
                : isTablet
                  ? "Toggle Profile View"
                  : "Go to Home Feed"
          }
        >
          <div className={styles.nameBlock}>
            <span className={styles.appName}>Paayh</span>
            <span className={styles.appSub}>{t("header.tagline", "Your feeds are ads")}</span>
          </div>
        </div>

        {/* Minimalist Controls: Only visible on Mobile */}
        {isMobile ? (
          <div className={styles.mobileControls}>
            <button
              onClick={onToggleHighlightsMobile}
              className={`${styles.controlBtn} ${showHighlightsMobile ? styles.controlBtnActive : ""}`}
              title="Highlights & Campaigns"
            >
              <Compass size={22} strokeWidth={2} />
            </button>
            <button
              onClick={() => {
                onCloseAllToggles();
                onSelectCenterView?.(centerView === "bookmarks" ? "feed" : "bookmarks");
              }}
              className={`${styles.controlBtn} ${styles.controlBtnRelative} ${centerView === "bookmarks" ? styles.controlBtnActive : ""}`}
              title={centerView === "bookmarks" ? "Back to Feed" : "Bookmarks"}
              aria-label={centerView === "bookmarks" ? "Back to Feed" : "Bookmarks"}
            >
              {centerView === "bookmarks" ? (
                <Rss size={21} strokeWidth={2} />
              ) : (
                <Bookmark size={21} strokeWidth={2} />
              )}
              {centerView !== "bookmarks" && bookmarkUnreadCount > 0 && (
                <span className={styles.mobileBookmarkBadge}>
                  {bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount}
                </span>
              )}
            </button>
            {!isDualVertical && (
              <button
                onClick={onToggleProfileMobile}
                className={`${styles.controlBtn} ${showProfileMobile ? styles.controlBtnActive : ""}`}
                title="My Profile"
              >
                <User size={22} strokeWidth={2} />
              </button>
            )}
            {renderNotificationBell()}
            {renderThemeSwitcher()}
          </div>
        ) : (
          <div className={styles.headerRight}>
            {isDualHorizontal && (
              <button
                type="button"
                onClick={onToggleHighlightsMobile}
                className={`${styles.duoHighlightsBtn} ${showHighlightsMobile ? styles.duoHighlightsBtnActive : ""}`}
                title={t("header.highlights", "Highlights")}
                aria-expanded={showHighlightsMobile}
              >
                <Compass size={15} strokeWidth={2} />
                <span>{t("header.highlights", "Highlights")}</span>
              </button>
            )}
            {isTablet && !isDualScreen && (
              <button
                onClick={onToggleProfileTablet}
                className={`${styles.tabletToggleBtn} ${showProfileTablet ? styles.tabletToggleBtnActive : ""}`}
              >
                <User size={16} />
                <span>{showProfileTablet ? t("header.viewHighlights", "View Highlights") : t("header.viewProfile", "View Profile")}</span>
              </button>
            )}
            <div className={styles.desktopNav}>
              <Link
                href="/logged-in?view=feed"
                onClick={(e) => {
                  if (typeof window !== "undefined") {
                    if (onSelectCenterView) e.preventDefault();
                    try {
                      sessionStorage.setItem("paayh_active_tab", "feed");
                      document.cookie = "paayh_active_tab=feed; path=/; max-age=604800; SameSite=Lax";
                    } catch {}
                    onSelectCenterView?.("feed");
                    window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
                  }
                }}
              >
                {t("nav.home")}
              </Link>
              <Link
                href={centerView === "bookmarks" ? "/logged-in?view=feed" : "/logged-in?view=bookmarks"}
                onClick={(e) => {
                  if (typeof window !== "undefined") {
                    const nextView = centerView === "bookmarks" ? "feed" : "bookmarks";
                    if (onSelectCenterView) e.preventDefault();
                    try {
                      sessionStorage.setItem("paayh_active_tab", nextView);
                      document.cookie = `paayh_active_tab=${nextView}; path=/; max-age=604800; SameSite=Lax`;
                    } catch {}
                    onSelectCenterView?.(nextView);
                    window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: nextView } }));
                  }
                }}
                className={`${styles.desktopBookmarkLink} ${centerView === "bookmarks" ? styles.desktopBookmarkLinkActive : ""}`}
              >
                {centerView === "bookmarks" ? (
                  <>
                    <Rss size={15} strokeWidth={2} />
                    <span>{t("nav.feed")}</span>
                  </>
                ) : (
                  <>
                    <Bookmark size={15} strokeWidth={2} />
                    <span>{t("nav.bookmark")}</span>
                    {bookmarkUnreadCount > 0 && (
                      <span className={styles.desktopBookmarkBadge}>
                        {bookmarkUnreadCount > 99 ? "99+" : bookmarkUnreadCount}
                      </span>
                    )}
                  </>
                )}
              </Link>
            </div>
            {renderNotificationBell()}
            {renderThemeSwitcher()}
          </div>
        )}
      </div>
    </header>
  );
}
