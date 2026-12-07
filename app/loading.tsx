import React from "react";
import styles from "@/components/ModalLanding/modal.module.css";

/**
 * Root suspense fallback for paayh.com.
 * Mirrors the actual ModalLandingPage layout so logged-out visitors never see
 * a logged-in feed shell skeleton flicker while session state resolves.
 */
export default function RootLoading() {
  return (
    <div className={styles.root} aria-busy="true" aria-label="Loading Paayh">
      <main className={styles.landingWrap}>
        <div className={styles.landingCard}>
          <h1 className={styles.landingTitle}>Paayh</h1>

          <div className={styles.landingDesc}>
            <p>Monetize Your Attention</p>
          </div>

          <div
            className={styles.primaryBtn}
            aria-hidden="true"
            style={{ opacity: 0.72, pointerEvents: "none" }}
          >
            Let’s go
          </div>

          <div className={styles.legalLinksRow} aria-hidden="true" style={{ opacity: 0.55 }}>
            <span className={styles.linkBtn}>Terms of Service</span>
            <span className={styles.linkBtn}>Privacy Policy</span>
            <span className={styles.linkBtn}>Cookie Policy</span>
            <span className={styles.linkBtn}>About</span>
          </div>

          <p className={styles.copyrightNotice}>
            &copy; {new Date().getFullYear()} Paayh by East Sixties Limited. All Rights Reserved.
          </p>
        </div>
      </main>
    </div>
  );
}
