"use client";

import React, { useEffect, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Smartphone, X } from "lucide-react";
import styles from "./AppDeepLinkBanner.module.css";

const STORAGE_DISMISS_KEY = "paayh_app_banner_dismissed";
const DEFAULT_CANONICAL_ORIGIN = "https://paayh.com";
const ANDROID_PACKAGE = "com.paayh.app";
const IOS_CUSTOM_SCHEME = "xea-auth";

const EXCLUDED_PATH_PREFIXES = [
  "/auth",
  "/logout",
  "/user/logout",
  "/user/profile-setup",
  "/admin",
  "/login",
  "/api",
  "/modal",
  "/ubiai",
  "/_next",
  "/.well-known",
];

// Banner-level exclusions for routes that already render their own Open-in-App action
const BANNER_ONLY_EXCLUDED_PREFIXES = ["/ad", "/share"];

function isExcludedUserLogoutPath(path: string): boolean {
  return /^\/user\/[^/]+\/logout(\/|$)/.test(path);
}

function sanitizeIntentSegment(raw: string): string {
  return raw.replace(/;/g, "%3B").replace(/#/g, "%23");
}

function extractSafeHost(origin?: string | null): string {
  const candidate = (origin || DEFAULT_CANONICAL_ORIGIN).trim();
  try {
    const parsed = new URL(candidate);
    if (parsed.hostname && /^[a-z0-9.-]+$/i.test(parsed.hostname)) {
      return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    }
  } catch {
    // Fallback to canonical host
  }
  return "paayh.com";
}

export function shouldShowAppBanner({
  pathname,
  userAgent,
  dismissed,
  viewportWidth,
  hasFinePointer,
}: {
  pathname?: string | null;
  userAgent?: string | null;
  dismissed?: boolean;
  viewportWidth?: number | null;
  hasFinePointer?: boolean | null;
}): boolean {
  if (dismissed) return false;
  if (typeof viewportWidth === "number" && viewportWidth >= 900) return false;
  if (hasFinePointer === true) return false;
  const ua = String(userAgent || "");
  if (!/Android|iPhone|iPad|iPod/i.test(ua)) return false;
  // Never show inside an embedded native Paayh WebView if tagged
  if (/PaayhApp/i.test(ua)) return false;
  const path = pathname || "/";
  if (isExcludedUserLogoutPath(path)) return false;
  if (EXCLUDED_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    return false;
  }
  return true;
}

export function buildPaayhOpenAppUrl({
  pathname,
  search,
  origin,
  userAgent,
  androidStoreUrl,
  iosStoreUrl,
  preferUniversalLink = false,
}: {
  pathname?: string | null;
  search?: string | null;
  origin?: string | null;
  userAgent?: string | null;
  androidStoreUrl?: string | null;
  iosStoreUrl?: string | null;
  preferUniversalLink?: boolean;
}): string {
  const safePath = pathname && pathname.startsWith("/") ? pathname : `/${pathname || ""}`;
  const normalizedQuery = search ? (search.startsWith("?") ? search : `?${search}`) : "";
  const cleanRelative = safePath.replace(/^\/+/, "");
  const baseOrigin = (origin || DEFAULT_CANONICAL_ORIGIN).replace(/\/+$/, "");
  const host = extractSafeHost(baseOrigin);
  const safeIntentPath = sanitizeIntentSegment(safePath);
  const safeIntentQuery = sanitizeIntentSegment(normalizedQuery);

  const ua = String(userAgent || "");
  if (/Android/i.test(ua)) {
    const fallbackUrl =
      (androidStoreUrl || "").trim() || `${baseOrigin}${safePath}${normalizedQuery}`;
    return `intent://${host}${safeIntentPath}${safeIntentQuery}#Intent;scheme=https;package=${ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(
      fallbackUrl
    )};end`;
  }

  if (preferUniversalLink) {
    const storeUrl = (iosStoreUrl || "").trim();
    if (storeUrl) return storeUrl;
    return `https://${host}${safePath}${normalizedQuery}`;
  }

  return cleanRelative
    ? `${IOS_CUSTOM_SCHEME}://${cleanRelative}${normalizedQuery}`
    : `${IOS_CUSTOM_SCHEME}://feed${normalizedQuery}`;
}

export default function AppDeepLinkBanner() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [show, setShow] = useState(false);
  const [userAgent, setUserAgent] = useState("");
  const [origin, setOrigin] = useState(DEFAULT_CANONICAL_ORIGIN);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const ua = navigator.userAgent || "";
    setUserAgent(ua);
    setOrigin(window.location?.origin || DEFAULT_CANONICAL_ORIGIN);

    const evaluateVisibility = () => {
      let dismissed = false;
      try {
        dismissed = sessionStorage.getItem(STORAGE_DISMISS_KEY) === "1";
      } catch {
        dismissed = false;
      }

      const viewportWidth = typeof window.innerWidth === "number" ? window.innerWidth : undefined;
      const hasFinePointer =
        typeof window.matchMedia === "function"
          ? window.matchMedia("(hover: hover) and (pointer: fine)").matches
          : false;

      const currentPath = pathname || "/";
      const isBannerOnlyExcluded = BANNER_ONLY_EXCLUDED_PREFIXES.some(
        (prefix) => currentPath === prefix || currentPath.startsWith(`${prefix}/`)
      );

      setShow(
        !isBannerOnlyExcluded &&
          shouldShowAppBanner({
            pathname: currentPath,
            userAgent: ua,
            dismissed,
            viewportWidth,
            hasFinePointer,
          })
      );
    };

    evaluateVisibility();
    window.addEventListener("resize", evaluateVisibility);
    return () => window.removeEventListener("resize", evaluateVisibility);
  }, [pathname]);

  if (!show) return null;

  const qs = searchParams?.toString();
  const appUrl = buildPaayhOpenAppUrl({
    pathname,
    search: qs ? `?${qs}` : "",
    origin,
    userAgent,
    androidStoreUrl: process.env.NEXT_PUBLIC_ANDROID_APP_URL || "",
    iosStoreUrl: process.env.NEXT_PUBLIC_IOS_APP_URL || "",
    preferUniversalLink: true,
  });

  const dismiss = () => {
    try {
      sessionStorage.setItem(STORAGE_DISMISS_KEY, "1");
    } catch {
      // Ignore sessionStorage failures in private browsing
    }
    setShow(false);
  };

  return (
    <div
      role="dialog"
      aria-label="Open in Paayh"
      className={styles.banner}
    >
      <div className={styles.headerRow}>
        <div className={styles.brandGroup}>
          <div className={styles.appIcon} aria-hidden="true">
            <Smartphone size={18} strokeWidth={2} />
          </div>
          <div className={styles.textGroup}>
            <div className={styles.title}>Open in Paayh</div>
            <div className={styles.subtitle}>
              Continue in the Paayh app for a smoother experience.
            </div>
          </div>
        </div>

        <button
          type="button"
          aria-label="Dismiss open in app modal"
          onClick={dismiss}
          className={styles.dismissIconBtn}
        >
          <X size={16} />
        </button>
      </div>

      <div className={styles.actionsRow}>
        <a href={appUrl} className={styles.primaryAction}>
          Open App
        </a>
        <button
          type="button"
          onClick={dismiss}
          className={styles.secondaryAction}
        >
          Not now
        </button>
      </div>
    </div>
  );
}
