"use client";

import React, { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import styles from "./PrivacyScreenShield.module.css";

const PROTECTED_PATH_PREFIXES = [
  "/logged-in",
  "/admin",
  "/user",
  "/profile",
  "/statement",
  "/myads",
  "/monetize",
  "/monetization",
  "/monetized",
  "/adPage",
  "/news",
  "/agent",
  "/deactivate",
  "/business-update",
];

function isProtectedPath(pathname: string | null): boolean {
  if (!pathname) return false;
  return PROTECTED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/**
 * Web privacy shield for authenticated/wallet pages:
 * - Covers balances and sensitive screens with a frosted blur on app-switcher/tab hide (`visibilitychange` / `pagehide`).
 * - Forces a fresh reload if a browser restores a sensitive page from bfcache (`pageshow` with `event.persisted`).
 * Note: browsers cannot block OS-level screenshots; native screenshot blocking is enforced in the mobile app via `expo-screen-capture`.
 */
export default function PrivacyScreenShield() {
  const pathname = usePathname();
  const protectedRoute = isProtectedPath(pathname);
  const [obscured, setObscured] = useState(false);

  useEffect(() => {
    if (!protectedRoute || typeof document === "undefined") {
      setObscured(false);
      return;
    }

    const syncVisibility = () => {
      setObscured(document.visibilityState !== "visible");
    };
    const handlePageHide = () => {
      setObscured(true);
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        window.location.reload();
        return;
      }
      setObscured(document.visibilityState !== "visible");
    };

    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [protectedRoute]);

  if (!protectedRoute || !obscured) {
    return null;
  }

  return (
    <div
      className={styles.shield}
      role="presentation"
      aria-hidden="true"
      data-privacy-shield="active"
    >
      <div className={styles.iconWrap}>
        <ShieldCheck size={26} strokeWidth={1.9} />
      </div>
      <p className={styles.title}>Paayh screen hidden</p>
      <p className={styles.subtitle}>
        Your wallet and account details are blurred while you are away.
      </p>
    </div>
  );
}
