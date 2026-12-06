"use client";

import React from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import styles from "./conciergeDock.module.css";
import type { PendingAuth } from "./conciergeTypes";

interface TermsAgreementBoxProps {
  pendingAuth: PendingAuth;
  termsAgreed: boolean;
  isRedirecting: boolean;
  onTermsAgreedChange: (agreed: boolean) => void;
  onBack: () => void;
  onSubmit: () => void;
}

export default function TermsAgreementBox({
  pendingAuth,
  termsAgreed,
  isRedirecting,
  onTermsAgreedChange,
  onBack,
  onSubmit,
}: TermsAgreementBoxProps) {
  return (
    <div className={styles.termsBox}>
      <div className={styles.termsNotice}>
        <strong>Age Requirement &amp; Terms Agreement</strong>
        <span>
          Paayh is strictly for individuals aged 18 and older. If you continue to sign in and use
          our service, you confirm that you have read and agree to our terms, or else you should
          not use Paayh.
        </span>
        <div className={styles.termsLegalLinks}>
          <Link href="/terms" target="_blank" className={styles.termsLegalLink}>
            Terms of Service
          </Link>
          <Link href="/privacy" target="_blank" className={styles.termsLegalLink}>
            Privacy Policy
          </Link>
          <Link href="/cookies" target="_blank" className={styles.termsLegalLink}>
            Cookie Policy
          </Link>
        </div>
      </div>

      <label className={`${styles.termsCheckboxRow} ${isRedirecting ? styles.disabled : ""}`}>
        <input
          type="checkbox"
          disabled={isRedirecting}
          checked={termsAgreed}
          onChange={(e) => onTermsAgreedChange(e.target.checked)}
          className={styles.termsCheckboxHidden}
        />
        <span
          className={`${styles.termsCustomCheckbox} ${
            termsAgreed ? styles.termsCheckboxChecked : ""
          }`}
          aria-hidden="true"
        >
          {termsAgreed && <Check size={11} strokeWidth={3.2} className={styles.termsCheckIcon} />}
        </span>
        <span className={styles.termsCheckboxText}>
          I confirm that I am at least 18 years old and I agree to the Terms of Service, Privacy
          Policy, and Cookie Policy.
        </span>
      </label>

      <div className={styles.termsActionRow}>
        <button
          type="button"
          disabled={isRedirecting}
          onClick={onBack}
          className={`${styles.termsBackBtn} ${isRedirecting ? styles.termsBackBtnDisabled : ""}`}
        >
          Back
        </button>

        <button
          type="button"
          disabled={!termsAgreed || isRedirecting}
          onClick={onSubmit}
          className={`${styles.termsSubmitBtn} ${
            isRedirecting ? styles.termsSubmitBtnLoading : ""
          }`}
        >
          {isRedirecting ? (
            <>
              <span className={styles.btnSpinner} aria-hidden="true" />
              <span>Connecting...</span>
            </>
          ) : pendingAuth.type === "google" ? (
            "Continue with Google"
          ) : pendingAuth.type === "apple" ? (
            "Continue with Apple"
          ) : (
            "Continue to Sign In"
          )}
        </button>
      </div>
    </div>
  );
}
