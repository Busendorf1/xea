"use client";

import { useEffect, useState } from "react";
import supabase from "@/lib/utils/db";
import AppleSpinner from "@/components/ui/AppleSpinner";
import {
  clearClientAuthCaches,
  type LogoutEndReason,
  type LogoutScope,
} from "@/lib/utils/clientLogout";
import styles from "./page.module.css";

function sanitizeReturnTo(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  return trimmed;
}

function sanitizeScope(raw: string | null): LogoutScope | null {
  const clean = String(raw || "").toLowerCase().trim();
  if (clean === "device") return "device";
  if (clean === "global") return "global";
  return null;
}

function sanitizeReason(raw: string | null): LogoutEndReason | null {
  const clean = String(raw || "").toLowerCase().trim();
  if (clean === "expired_24h" || clean === "expired") return "expired_24h";
  if (clean === "inactive_1h" || clean === "inactive") return "inactive_1h";
  if (clean === "revoked") return "revoked";
  if (clean === "signout") return "signout";
  return null;
}

export default function LogoutPage() {
  const [targetUrl, setTargetUrl] = useState("/auth/logout");
  const [isDeviceScope, setIsDeviceScope] = useState(false);

  useEffect(() => {
    let active = true;

    const logout = async () => {
      let target = "/auth/logout";
      try {
        const params = new URLSearchParams(window.location.search);
        const returnTo = sanitizeReturnTo(params.get("returnTo"));
        const scope = sanitizeScope(params.get("scope"));
        const reason = sanitizeReason(params.get("reason"));
        const nextParams = new URLSearchParams();
        if (scope) {
          nextParams.set("scope", scope);
          if (scope === "device" && active) setIsDeviceScope(true);
        }
        if (reason) nextParams.set("reason", reason);
        if (returnTo) nextParams.set("returnTo", returnTo);
        const qs = nextParams.toString();
        if (qs) {
          target = `/auth/logout?${qs}`;
        }
      } catch {
        // Fallback to standard logout endpoint
      }
      if (active) setTargetUrl(target);

      try {
        clearClientAuthCaches();
        // Bound Supabase signOut to 600ms max so slow network never blocks Auth0 logout redirect
        await Promise.race([
          supabase.auth.signOut(),
          new Promise((resolve) => setTimeout(resolve, 600)),
        ]);
      } catch {
        // Proceed with Auth0 server logout even if local Supabase signOut errors
      }

      if (active) {
        window.location.replace(target);
      }
    };

    void logout();

    return () => {
      active = false;
    };
  }, []);

  return (
    <main className={styles.container}>
      <div className={styles.card}>
        <AppleSpinner size={36} color="var(--primary)" />
        <div className={styles.textGroup}>
          <h1 className={styles.title}>Signing out securely...</h1>
          <p className={styles.subtitle}>
            {isDeviceScope
              ? "Clearing session on this device."
              : "Clearing local session and signing you out across devices."}
          </p>
          <p className={styles.subtitle}>
            If you are not redirected automatically,{" "}
            <a href={targetUrl} style={{ textDecoration: "underline", color: "var(--foreground)" }}>
              continue to sign out
            </a>
            .
          </p>
          <noscript>
            <p className={styles.subtitle}>
              JavaScript is disabled.{" "}
              <a href={targetUrl} style={{ textDecoration: "underline", color: "var(--foreground)" }}>
                Click here to finish signing out
              </a>
              .
            </p>
          </noscript>
        </div>
      </div>
    </main>
  );
}
