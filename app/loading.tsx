import React from "react";
import AppleSpinner from "@/components/ui/AppleSpinner";

/**
 * Neutral minimal root loading fallback so subpage transitions never flash
 * logged-out landing page CTAs.
 */
export default function RootLoading() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      style={{
        minHeight: "60dvh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "2rem",
        color: "var(--foreground)",
      }}
    >
      <AppleSpinner size={32} />
    </div>
  );
}
