"use client";

import { useEffect } from "react";
import supabase from "@/lib/utils/db";
import AppleSpinner from "@/components/ui/AppleSpinner";
import { clearClientAuthCaches } from "@/lib/utils/clientLogout";
import styles from "./page.module.css";

function sanitizeReturnTo(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  return trimmed;
}

export default function LogoutPage() {
  useEffect(() => {
    let active = true;

    const logout = async () => {
      let target = "/auth/logout";
      try {
        const params = new URLSearchParams(window.location.search);
        const returnTo = sanitizeReturnTo(params.get("returnTo"));
        if (returnTo) {
          target = `/auth/logout?returnTo=${encodeURIComponent(returnTo)}`;
        }
      } catch {
        // Fallback to standard logout endpoint
      }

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
            Clearing local session and signing you out across devices.
          </p>
          <p className={styles.subtitle}>
            If you are not redirected automatically,{" "}
            <a href="/auth/logout" style={{ textDecoration: "underline", color: "var(--foreground)" }}>
              continue to sign out
            </a>
            .
          </p>
          <noscript>
            <p className={styles.subtitle}>
              JavaScript is disabled.{" "}
              <a href="/auth/logout" style={{ textDecoration: "underline", color: "var(--foreground)" }}>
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
