import React from "react";
import Link from "next/link";
import styles from "./page.module.css";
import TermsEligibilityAndEarnSections from "./TermsEligibilityAndEarnSections";
import TermsSafetyAndLegalSections from "./TermsSafetyAndLegalSections";

export default function TermsPage() {
  return (
    <div className={`${styles.container} notranslate`} translate="no" lang="en" dir="ltr">
      <main className={styles.main}>
        <h1 className={styles.title}>Paayh Terms of Service</h1>
        <p className={styles.updatedDate}>
          <em>Last Updated: December 21, 2026 | Effective Date: December 21, 2026</em>
        </p>

        <div className={styles.noticeBox}>
          <strong>Citation Format:</strong> These Terms of Service may be cited by section and clause number, for
          example, Paayh Terms of Service, Section 9.1.
          <br />
          <br />
          <strong>Please Read Carefully:</strong> Paayh operates as a Social Attention Network and Services platform
          provided by East Sixties Limited. By accessing or using Paayh, creating an account, publishing promotional
          content, or participating in voluntary attention rewards, you agree to be bound by these Terms of Service and
          our incorporated{" "}
          <Link href="/privacy" className={styles.link}>
            Privacy Policy
          </Link>{" "}
          and{" "}
          <Link href="/cookies" className={styles.link}>
            Cookie Policy
          </Link>
          . If you do not agree to these Terms, you must not access or use our Services.
        </div>

        <hr className={styles.divider} />

        <TermsEligibilityAndEarnSections />
        <TermsSafetyAndLegalSections />
      </main>
    </div>
  );
}
