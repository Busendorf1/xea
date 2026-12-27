"use client";

import React from "react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./page.module.css";
import NewsletterForm from "./NewsletterForm";
import FooterFaq from "./FooterFaq";

interface FaqItem {
  question: string;
  answer: string;
}

export default function FooterClient({ faqs }: { faqs: FaqItem[] }) {
  const { t } = useI18n();

  return (
    <footer className={styles.footer}>
      <div className={styles.grid}>
        {/* OUR SERVICES */}
        <div className={styles.section}>
          <h4 className={styles.heading}>{t("footer.ourServices", "Our Services")}</h4>
          <ul className={styles.linkList}>
            <li>
              <Link href="/advert" className={styles.link}>
                {t("footer.advert", "Advert")}
              </Link>
            </li>
            <li>
              <Link href="/faq" className={styles.link}>
                {t("footer.monetization", "Monetization")}
              </Link>
            </li>
            <li>
              <Link href="/business-update" className={styles.link}>
                {t("footer.businessUpdate", "Business Update")}
              </Link>
            </li>
          </ul>
        </div>

        {/* FAQ - EXPANDABLE */}
        <div className={styles.section}>
          <h4 className={styles.heading}>
            <Link href="/faq" className={styles.link}>
              {t("footer.faq", "Frequently Asked Questions")}
            </Link>
          </h4>
          <FooterFaq faqs={faqs} />
        </div>

        {/* POLICIES — strictly locked in English for legal precision */}
        <div className={`${styles.section} notranslate`} translate="no" lang="en" dir="ltr">
          <h4 className={styles.heading}>Policies</h4>
          <ul className={styles.linkList}>
            <li><Link href="/terms" className={styles.link}>Terms of Service</Link></li>
            <li><Link href="/privacy" className={styles.link}>Privacy Policy</Link></li>
            <li><Link href="/cookies" className={styles.link}>Cookie Policy</Link></li>
            <li><Link href="/advertiser-guidelines" className={styles.link}>Advertising Guidelines</Link></li>
            <li><Link href="/terms#inactivity" className={styles.link}>Inactivity Guidelines</Link></li>
            <li><Link href="/privacy#section6" className={styles.link}>User Rights (NDPA)</Link></li>
            <li><Link href="/terms" className={styles.link}>AML &amp; Anti-Fraud</Link></li>
          </ul>
        </div>

        {/* HELP CENTER */}
        <div className={styles.section}>
          <h4 className={styles.heading}>
            <Link href="/help" className={styles.link}>
              {t("footer.helpCenter", "Help Center")}
            </Link>
          </h4>
          <ul className={styles.linkList}>
            <li><Link href="/help" className={styles.link}>{t("footer.contactSupport", "Contact and Support")}</Link></li>
            <li><Link href="/help?category=Suspended+Account" className={styles.link}>{t("footer.suspendedAccount", "Suspended Account")}</Link></li>
            <li><Link href="/careers" className={styles.link}>{t("footer.careers", "Careers")}</Link></li>
            <li><Link href="/help?category=Collaboration" className={styles.link}>{t("footer.collaboration", "Collaboration")}</Link></li>
            <li><Link href="/help?category=Ad+or+Highlight+Problem" className={styles.link}>{t("footer.reportAds", "Report Account or Ads")}</Link></li>
            <li><Link href="/help?category=Information+Request" className={styles.link}>{t("footer.requestInfo", "Request for Information")}</Link></li>
          </ul>
        </div>

        {/* NEWSLETTER SIGNUP */}
        <div className={styles.section}>
          <h4 className={styles.heading}>{t("footer.newsletter", "Newsletter")}</h4>
          <p className={styles.newsletterText}>
            {t(
              "footer.newsletterDesc",
              "Subscribe to receive product updates, earning opportunities, and platform announcements."
            )}
          </p>
          <NewsletterForm />
        </div>
      </div>

      <div className={styles.madeForHumans}>
        {t("footer.madeForHumans", "Made on earth for humans")}
      </div>

      <div className={`${styles.copyRight} notranslate`} translate="no" lang="en" dir="ltr">
        &copy; {new Date().getFullYear()} Paayh by East Sixties Limited. All Rights Reserved.
      </div>
    </footer>
  );
}
