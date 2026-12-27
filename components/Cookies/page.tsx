import React from "react";
import Link from "next/link";
import styles from "./page.module.css";

export default function CookiesPage() {
  return (
    <div className={`${styles.container} notranslate`} translate="no" lang="en" dir="ltr">
      <main className={styles.main}>
        <h1 className={styles.title}>Paayh Device Storage, Security Tokens &amp; Tracking Policy</h1>
        <p className={styles.updatedDate}>
          <em>Last Updated: December 21, 2026 | Effective Date: December 21, 2026</em>
        </p>

        <div className={styles.noticeBox}>
          This Policy explains how Paayh uses local device storage, secure session tokens, and caching technologies to provide,
          secure, and improve our mobile and web services. For broader information regarding our data protection standards and user agreements, please read
          our{" "}
          <Link href="/privacy" className={styles.link}>
            Privacy Policy
          </Link>{" "}
          and{" "}
          <Link href="/terms" className={styles.link}>
            Terms of Service
          </Link>
          . You can also explore our interactive onboarding guide on the{" "}
          <Link href="/" className={styles.link}>
            Paayh home page
          </Link>
          .
        </div>

        <hr className={styles.divider} />

        <section>
          <h2 className={styles.heading}>1. What Are Cookies and Local Storage?</h2>
          <p>
            Modern applications utilize secure session tokens, local device storage, and cryptographic keys to maintain authenticated sessions, store user preferences, verify human attention, and prevent fraud without relying on invasive third party tracking.
          </p>
        </section>

        <section>
          <h2 className={styles.heading}>2. Categories of Cookies We Use</h2>

          <h3 className={styles.subheading}>A. Strictly Necessary &amp; Authentication Cookies</h3>
          <p>
            These cookies are essential for the operation of Paayh. Without them, core functions such as logging in,
            navigating the dashboard, verifying security challenges, and managing wallet transactions cannot function.
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Auth0 &amp; Session Cookies (</strong><code>appSession</code>, <code>__session</code>, <code>xea_session</code>, <code>auth0.is.authenticated</code><strong>):</strong>{" "}
              Cryptographically signed session cookies (HTTP-only where holding tokens, plus chunked variants <code>.0</code>&ndash;<code>.4</code>) used to identify your authenticated account session, detect login state, and protect against Cross Site Request Forgery (CSRF).
            </li>
            <li className={styles.listItem}>
              <strong>Workspace &amp; Cache Cookies (</strong><code>paayh_active_tab</code>, <code>paayh_edit_ad_id</code>, <code>paayh_statement_cache</code><strong>):</strong>{" "}
              First-party cookies that preserve your active dashboard tab, ad-editing selection, and statement cache state across transitions and are cleared on sign-out.
            </li>
            <li className={styles.listItem}>
              <strong>First-Party Invite Attribution Cookie (</strong><code>paayh_ref_code</code><strong>):</strong>{" "}
              When you arrive on Paayh through an Agent&apos;s invite link (<code>?ref=CODE</code>), this first-party cookie temporarily preserves the referral code during sign-up and profile setup so your account is connected to your referrer&apos;s <strong>Followers</strong> list.
            </li>
            <li className={styles.listItem}>
              <strong>Authenticated Balance &amp; Notification Sync:</strong> Lightweight, first-party authenticated
              API synchronization keeps your wallet balance, earning status, and notifications up to date without
              third-party tracking cookies.
            </li>
          </ul>

          <h3 className={styles.subheading}>B. Impression Tracking, Verification &amp; Geographic Storage</h3>
          <p>
            Because Paayh connects Promoters seeking verified human watch time with Listeners exploring chosen interests, we utilize lightweight local storage and session tokens to measure engagement and calibrate localized delivery:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Single Impression Deduplication &amp; Feed State:</strong>{" "}
              Tracks whether an ad has been delivered, rated, or marked as &quot;Seen&quot; (<code>paayh_seen_first_feed_item_v1:*</code>, <code>paayh_rated_ad_ids</code>, <code>paayh_feed_hl_exposure_24h_v1:*</code>, <code>hl_impression_*</code>) to prevent repeat deliveries and advance your feed queue.
            </li>
            <li className={styles.listItem}>
              <strong>Challenge Verification State:</strong> Ephemeral tokens that record human verification interactions
              (such as swipe, hold, or tap) before unlocking monetization rewards.
            </li>
            <li className={styles.listItem}>
              <strong>Geo Locality Caching Keys:</strong>{" "}
              <code>paayh_proof_of_location_v1_*</code>, <code>paayh_revgeo_v1_*</code>, <code>paayh_manual_location_pending</code>, <code>paayh_last_geo_recalibrate</code>, and <code>paayh_location_skipped:*</code> cache device location verification and recalibration state locally to avoid redundant GPS/network queries and conserve battery.
            </li>
          </ul>

          <h3 className={styles.subheading}>C. Browser Storage Inventory (<code>localStorage</code> &amp; <code>sessionStorage</code>)</h3>
          <p>
            In addition to cookies, our web app uses the following first-party browser storage keys for preferences, drafts, checkout continuity, and short-lived caching (cleared automatically on sign-out or account deletion where account-scoped):
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>UI, Theme &amp; Display State:</strong>{" "}
              <code>paayh_theme</code>, <code>paayh_active_tab</code>, <code>paayh_publications_subtab</code>, <code>paayh_myads_filter_tab</code>, <code>paayh_mynews_filter_tab</code>, <code>paayh_bg_variant_idx</code>, <code>paayh_app_banner_dismissed</code>, <code>paayh_inactivity_dismissed:*</code>, <code>paayh_fair_attention_pledge_v1</code>, <code>paayh_last_member_count_v1</code>, <code>xea_media_aspect_ratios</code>.
            </li>
            <li className={styles.listItem}>
              <strong>Dashboard, Monetization &amp; Campaign Caches:</strong>{" "}
              <code>paayh_monetize_cache_v2:*</code>, <code>paayh_statement_cache</code>, <code>paayh_highlights_cache:*</code>, <code>my_ads_cache_*</code>, <code>my_campaigns_data_*</code>.
            </li>
            <li className={styles.listItem}>
              <strong>Drafts, Editing, Sharing &amp; Payment Flow State:</strong>{" "}
              <code>paayh_draft_ad_v1</code>, <code>paayh_draft_ad_v2</code>, <code>paayh_draft_news_v1</code>, <code>paayh_draft_news_v2</code>, <code>paayh_draft_profile_setup_v1</code>, <code>paayh_setup_redirect_ts</code>, <code>paayh_edit_ad_id</code>, <code>paayh_edit_news</code>, <code>paayh_edit_news_id</code>, <code>paayh_boost_ref</code>, <code>paayh_boost_gateway_ref</code>, <code>paayh_boost_type</code>, <code>sharedAdId</code>, <code>paayh_ref_code</code>.
            </li>
            <li className={styles.listItem}>
              <strong>Onboarding, Interactive &amp; Admin Preferences:</strong>{" "}
              <code>paayh_modal_concierge_session_v1</code>, <code>ubiai_game_session_v1</code>, <code>admin_show_balance</code>, <code>paayh_admin_show_balance</code>, <code>paayh_admin_stats_cache</code>.
            </li>
          </ul>

          <h3 className={styles.subheading}>D. Error Diagnostics &amp; Performance Monitoring (Sentry &mdash; No Session Replay)</h3>
          <p>
            Paayh uses Sentry strictly for error tracking and low-volume performance diagnostics so we can detect and fix crashes reliably. <strong>Session Replay is completely disabled</strong> (both standard session replay and error-triggered replay are set to <code>0</code>), and automated PII scrubbing removes emails, tokens, and sensitive payloads before diagnostic events leave your browser or our servers.
          </p>
        </section>

        <section>
          <h2 className={styles.heading}>3. What We Do NOT Do: Zero Cross App Tracking &amp; Voluntary OS Tracking Disclaimers</h2>
          <div className={styles.noticeBox}>
            <strong>NO THIRD PARTY DATA BROKER TRACKING &amp; FIRST PARTY ONLY TARGETING:</strong> Paayh operates strictly and exclusively on a first party basis. We do NOT track you across third party apps or external websites, nor do we sell, rent, or trade your personal data or device identifiers to third party data brokers. When your device displays an Apple App Tracking Transparency (ATT) or Google tracking prompt, granting or denying that permission is voluntary at your operating system level and has nothing to do with Paayh. All feed targeting on Paayh is derived solely from the interest categories you voluntarily selected during onboarding, your coarse voluntary device location, and your profile preferences, just to make sure you get to see only what you choose to be interested in. We do not track you to offer you services, and if you voluntarily allow third party cross app tracking for other applications on your device, Paayh is not to be held responsible or legally liable.
          </div>
        </section>

        <section>
          <h2 className={styles.heading}>4. How to Control and Manage Storage &amp; Permissions</h2>
          <p>
            You can review, manage, or clear local application storage and device permissions (such as Location) directly through your operating system settings:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Apple iOS Devices:</strong> Settings &gt; Paayh (or Settings &gt; Privacy &amp; Security &gt; Location Services &gt; Paayh).
            </li>
            <li className={styles.listItem}>
              <strong>Google Android Devices:</strong> Settings &gt; Apps &gt; Paayh &gt; Permissions &amp; Storage.
            </li>
            <li className={styles.listItem}>
              <strong>Web Browsers (Desktop &amp; Mobile Website):</strong>
              <ul className={`${styles.list} ${styles.nestedList}`}>
                <li className={styles.listItem}><strong>Google Chrome:</strong> Settings &gt; Privacy and Security &gt; Third-party cookies &amp; Site data.</li>
                <li className={styles.listItem}><strong>Apple Safari:</strong> Preferences / Settings &gt; Privacy &gt; Manage Website Data.</li>
                <li className={styles.listItem}><strong>Mozilla Firefox:</strong> Settings &gt; Privacy &amp; Security &gt; Cookies and Site Data.</li>
                <li className={styles.listItem}><strong>Microsoft Edge:</strong> Settings &gt; Cookies and Site Permissions.</li>
              </ul>
            </li>
          </ul>
          <p>
            <em>
              Please note: Because our session cookies are essential for authentication and fraud prevention, disabling
              or blocking them will prevent you from signing in, viewing ads, or earning attention rewards.
            </em>
          </p>
        </section>

        <section>
          <h2 className={styles.heading}>5. Updates to This Policy</h2>
          <p>
            We may update this Cookie Policy from time to time to reflect technological or legal requirements. When
            material changes are made, we will update the &quot;Last Updated&quot; date at the top of this page.
          </p>
        </section>

        <section>
          <h2 className={styles.heading}>6. Contact Us</h2>
          <p>
            If you have questions regarding our use of cookies or tracking technologies, please contact our Data
            Protection team at:
          </p>
          <p>
            Email:{" "}
            <a href="mailto:privacy@paayh.com" className={styles.link}>
              privacy@paayh.com
            </a>
            <br />
            Help Center:{" "}
            <Link href="/help" className={styles.link}>
              Paayh Help Center
            </Link>
          </p>
        </section>
      </main>
    </div>
  );
}
