"use client";

import { useEffect } from "react";
import supabase from "@/lib/utils/db";
import AppleSpinner from "@/components/ui/AppleSpinner";
import styles from "./page.module.css";

export default function DynamicLogoutPage() {
  useEffect(() => {
    const logout = async () => {
      try {
        await supabase.auth.signOut();
      } catch (err) {
        console.error("Supabase signOut error:", err);
      }
      try {
        const { clearClientAuthCaches } = await import("@/lib/utils/clientLogout");
        clearClientAuthCaches();
      } catch {}
      window.location.href = "/auth/logout";
    };

    logout();
  }, []);

  return (
    <div className={styles.container}>
      <AppleSpinner size={42} />
    </div>
  );
}
