"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import heroStyles from "./page.module.css";
import authModalStyles from "./authAndModal.module.css";
import Link from "next/link";
import { X } from "lucide-react";
import MemberCountBadge from "@/components/ui/MemberCountBadge/MemberCountBadge";

const styles = { ...heroStyles, ...authModalStyles };

export default function FrontText() {
  const [isOpen, setIsOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [authLoading, setAuthLoading] = useState<"google" | "apple" | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  const modal = (
    <div
      role="presentation"
      className={`${styles.modalOverlay} notranslate`}
      translate="no"
      lang="en"
      dir="ltr"
      onClick={() => setIsOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="how-paayh-works-title"
        className={styles.modalDialog}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHeader}>
          <h2 id="how-paayh-works-title" className={styles.modalTitle}>
            How Paayh Works
          </h2>
          <button
            type="button"
            className={styles.modalClose}
            onClick={() => setIsOpen(false)}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.stepItem}>
            <div className={styles.stepNum}>1</div>
            <p className={styles.stepText}>
              <strong>Guaranteed Watch Time:</strong> Crowded social and search ad feeds let people scroll past in half a second. Here, your offer gets 20 to 40 seconds of real attention so people actually hear you.
            </p>
          </div>
          <div className={styles.stepItem}>
            <div className={styles.stepNum}>2</div>
            <p className={styles.stepText}>
              <strong>Scale With Clarity &amp; Fraud Protection:</strong> Live bot and fraud interception records protect your budget. When you know real humans heard you, you know whether to refine your offer or creative and scale calmly.
            </p>
          </div>
          <div className={styles.stepItem}>
            <div className={styles.stepNum}>3</div>
            <p className={styles.stepText}>
              <strong>Chosen Interests, Zero Burden:</strong> Listeners pick the exact topics they want to explore, so fashion fans see fashion and fitness fans see gym offers. Your ad lands where it is welcome.
            </p>
          </div>
          <div className={styles.stepItem}>
            <div className={styles.stepNum}>4</div>
            <p className={styles.stepText}>
              <strong>Turn Focus Into Buying Power:</strong> Your attention has value. Earn up to 82% of campaign spend in real wallet rewards while exploring topics you chose, with spending power ready when an offer clicks.
            </p>
          </div>
          <div className={styles.stepItem}>
            <div className={styles.stepNum}>5</div>
            <p className={styles.stepText}>
              <strong>100% Free to Join:</strong> Completely free for Listeners with no subscription fees. Unlock monetization naturally through regular activity or reaching 500 verified interactions, and withdraw promptly.
            </p>
          </div>
          <div className={styles.termsCallout}>
            Want all the details? Review our <Link href="/terms" className={styles.termsLink} onClick={() => setIsOpen(false)}>Terms of Service</Link> and <Link href="/privacy" className={styles.termsLink} onClick={() => setIsOpen(false)}>Privacy Policy</Link> for program guidelines, ATW holding tiers, and withdrawal policies.
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <div className={styles.heroContainer}>
        {/* Background Glowing Blobs */}
        <div className={styles.glowBlob1}></div>
        <div className={styles.glowBlob2}></div>

        {/* 3D Aerospace Orbital Motion Graphic (Pure Visual, Zero Text) */}
        <div className={styles.orbitalStage} aria-hidden="true">
          <div className={styles.horizonGlow}></div>
          <div className={styles.perspectiveGrid}></div>
          <div className={styles.gyroscopeSphere}>
            <div className={`${styles.orbitRing} ${styles.orbitRing1}`}>
              <span className={styles.orbitNode}></span>
            </div>
            <div className={`${styles.orbitRing} ${styles.orbitRing2}`}>
              <span className={styles.orbitNode2}></span>
            </div>
            <div className={`${styles.orbitRing} ${styles.orbitRing3}`}></div>
            <div className={styles.gyroCore}></div>
          </div>
          {/* Aerospace HUD Reticle Marks (Zero Text) */}
          <div className={`${styles.reticleMark} ${styles.reticleTopLeft}`}></div>
          <div className={`${styles.reticleMark} ${styles.reticleTopRight}`}></div>
          <div className={`${styles.reticleMark} ${styles.reticleBottomLeft}`}></div>
          <div className={`${styles.reticleMark} ${styles.reticleBottomRight}`}></div>
        </div>

        <div className={styles.heroContent}>
          {/* Left Side: Value Proposition */}
          <div className={styles.leftSection}>
            <h1 className={styles.title}>
              <span className={styles.titleLine}>Monetize your attention.</span>
              <span className={`${styles.titleLine} ${styles.gradientText}`}>Be heard by real humans.</span>
            </h1>

            <p className={styles.subtitle}>
              Stop paying for half second skips on crowded social feeds. Get guaranteed human watch time from Listeners who chose your category.
            </p>

            <div className={styles.howItWorksWrapper}>
              <button
                type="button"
                onClick={() => setIsOpen(true)}
                className={styles.howItWorksBtn}
              >
                <span>How Paayh Works</span>
              </button>
            </div>
          </div>

          {/* Right Side: Login Card */}
          <div className={styles.rightSection}>
            <div className={styles.loginCard}>
              <div className={styles.cardHeader}>
                <h3>Get Started</h3>
                <p>Sign in or register with one tap</p>
                <div style={{ display: "flex", justifyContent: "center", marginTop: "0.75rem" }}>
                  <MemberCountBadge active />
                </div>
              </div>

              <div className={styles.ctaWrapper}>
                <a
                  href={authLoading ? "#" : "/auth/login?connection=google-oauth2"}
                  className={`${styles.googleLoginBtn} ${authLoading ? styles.loginBtnLoading : ""}`}
                  onClick={(e) => {
                    if (authLoading) {
                      e.preventDefault();
                      return;
                    }
                    setAuthLoading("google");
                  }}
                >
                  {authLoading === "google" ? (
                    <>
                      <span className={styles.btnSpinner} aria-hidden="true" />
                      <span>Connecting with Google...</span>
                    </>
                  ) : (
                    <>
                      <svg
                        className={styles.googleIcon}
                        viewBox="0 0 24 24"
                        width="20"
                        height="20"
                      >
                        <path
                          fill="#EA4335"
                          d="M5.266 9.765A7.077 7.077 0 0 1 12 4.909c1.69 0 3.218.6 4.418 1.582l3.51-3.51C17.755 1.059 15.027 0 12 0 7.37 0 3.382 2.673 1.482 6.555l3.784 3.21z"
                        />
                        <path
                          fill="#4285F4"
                          d="M23.49 12.275c0-.825-.075-1.613-.206-2.383H12v4.568h6.488a5.64 5.64 0 0 1-2.446 3.7l3.797 3.22c2.21-2.036 3.653-5.043 3.653-8.105z"
                        />
                        <path
                          fill="#FBBC05"
                          d="M5.266 14.235L1.482 17.445A11.954 11.954 0 0 0 12 24c3.045 0 5.808-1.009 7.839-2.738l-3.797-3.22a7.1 7.1 0 0 1-4.042 1.139 7.068 7.068 0 0 1-6.734-4.946z"
                        />
                        <path
                          fill="#34A853"
                          d="M1.482 6.555c-.307.92-.482 1.9-.482 2.924s.175 2.004.482 2.924l3.784-3.21a7.06 7.06 0 0 1 0-5.428L1.482 6.555z"
                        />
                      </svg>
                      <span>Continue with Google</span>
                    </>
                  )}
                </a>

                <a
                  href={authLoading ? "#" : "/auth/login?connection=apple"}
                  className={`${styles.appleLoginBtn} ${authLoading ? styles.loginBtnLoading : ""}`}
                  onClick={(e) => {
                    if (authLoading) {
                      e.preventDefault();
                      return;
                    }
                    setAuthLoading("apple");
                  }}
                >
                  {authLoading === "apple" ? (
                    <>
                      <span className={styles.btnSpinner} aria-hidden="true" />
                      <span>Connecting with Apple...</span>
                    </>
                  ) : (
                    <>
                      <svg
                        className={styles.appleIcon}
                        viewBox="0 0 24 24"
                        width="20"
                        height="20"
                      >
                        <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.37c.62-.75 1.04-1.8 0.92-2.85-.9.04-1.99.6-2.64 1.35-.57.65-1.07 1.71-.93 2.73 1 .08 2.03-.49 2.65-1.23z" />
                      </svg>
                      <span>Continue with Apple</span>
                    </>
                  )}
                </a>
              </div>

              <div className={styles.cardFooter}>
                <p>By signing in, you agree to our <Link href="/terms">Terms of Service</Link> and <Link href="/privacy">Privacy Policy</Link>.</p>
              </div>
            </div>
          </div>
        </div>
      </div>
      {mounted && isOpen && createPortal(modal, document.body)}
    </>
  );
}
