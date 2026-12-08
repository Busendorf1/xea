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
  "/api",
  "/modal",
  "/_next",
  "/.well-known",
];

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
  if (EXCLUDED_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) {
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
}: {
  pathname?: string | null;
  search?: string | null;
  origin?: string | null;
  userAgent?: string | null;
  androidStoreUrl?: string | null;
}): string {
  const safePath = pathname && pathname.startsWith("/") ? pathname : `/${pathname || ""}`;
  const normalizedQuery = search ? (search.startsWith("?") ? search : `?${search}`) : "";
  const cleanRelative = safePath.replace(/^\/+/, "");
  const schemeTarget = cleanRelative
    ? `${IOS_CUSTOM_SCHEME}://${cleanRelative}${normalizedQuery}`
    : `${IOS_CUSTOM_SCHEME}://feed${normalizedQuery}`;

  const ua = String(userAgent || "");
  if (/Android/i.test(ua)) {
    const baseOrigin = (origin || DEFAULT_CANONICAL_ORIGIN).replace(/\/+$/, "");
    const fallbackUrl =
      (androidStoreUrl || "").trim() || `${baseOrigin}${safePath}${normalizedQuery}`;
    return `intent://paayh.com${safePath}${normalizedQuery}#Intent;scheme=https;package=${ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(
      fallbackUrl
    )};end`;
  }

  return schemeTarget;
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

      setShow(
        shouldShowAppBanner({
          pathname,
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
          <div className={styles.appIcon}>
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
