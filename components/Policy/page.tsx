import React from "react";
import Link from "next/link";
import { MIN_WITHDRAWAL_NGN } from "@/lib/utils/currency";
import styles from "./page.module.css";

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

export default function PolicyPage() {
  return (
    <div className={`${styles.container} notranslate`} translate="no" lang="en" dir="ltr">
      <main className={styles.main}>
        <h1 className={styles.title}>Paayh Privacy and Data Protection Policy</h1>
        <p className={styles.updatedDate}>
          <em>Last Updated: December 21, 2026 | Effective Date: December 21, 2026</em>
        </p>

        <div className={styles.policyBanner}>
          <strong>Citation Format:</strong> This Privacy Policy may be cited by section and clause number, for example,
          Paayh Privacy Policy, Section 3.2.
          <br />
          <br />
          This Policy explains how Paayh, a Social Attention Network and Services platform operated by East Sixties
          Limited, collects, protects, uses, retains, and permanently deletes your personal information in compliance
          with the <strong>Nigeria Data Protection Act 2023</strong> and global privacy standards. For the rules
          governing platform use, campaigns, and rewards, please read our{" "}
          <Link href="/terms" className={styles.policyLink}>
            Terms of Service
          </Link>
          .
        </div>

        <hr className={styles.divider} />

        <section id="section1">
          <h2 className={styles.heading}>Section 1. Data Controller and Scope</h2>
          <p>
            <strong>1.1 Who We Are:</strong> East Sixties Limited, operating Paayh, is the data controller responsible
            for personal information processed across our Social Attention Network and Services, including our website
            and mobile applications.
          </p>
          <p>
            <strong>1.2 Scope:</strong> This Policy applies to all Listeners, Promoters, creators, Agents, and visitors
            who access or use Paayh.
          </p>
        </section>

        <section id="section2">
          <h2 className={styles.heading}>Section 2. Information We Collect</h2>
          <p>
            <strong>2.1 Sign In Information:</strong> When you sign in with Google or Sign in with Apple, we receive
            your email address and display name. If you choose Apple Hide My Email, we fully support your private relay
            address for sign in, wallet routing, and account notices. We do not access your external email inbox,
            contacts, files, or calendar.
          </p>
          <p>
            <strong>2.2 Profile and Interest Preferences:</strong> We collect the voluntary profile details you provide
            during setup, including your public username, optional profile image or business logo, country, state,
            city, gender, birth year for adult age verification, and the interest categories you select so your feed
            shows relevant content.
          </p>
          <p>
            <strong>2.3 Voluntary Location Information:</strong> When you grant device location permission, we detect
            your country, state, and city to match local community offers and verify regional payout eligibility. You
            may decline location permission, though your feed will remain empty until regional matching is enabled.
          </p>
          <p>
            <strong>2.4 Network Activity and Attention Records:</strong> We record verified campaign views, focus
            duration, poll votes, saved bookmarks, Mutual connections, direct referral links, advertiser ratings, and
            tier progress to deliver accurate analytics and fair rewards.
          </p>
          <p>
            <strong>2.5 Wallet and Payout Details:</strong> To protect your funds and process withdrawals, we verify
            your four digit Wallet PIN, your registered phone number, and the bank account details you enter when
            requesting a payout. Payout instructions are sent securely to our licensed payment partner, Korapay
            Technologies Limited. We never display your bank details or email address publicly.
          </p>
          <p>
            <strong>2.6 Real Time Safety Signals:</strong> While you interact with campaigns and human verification
            checks, our system evaluates brief, temporary touch and interaction patterns strictly in real time to block
            automated bots and fraud. We never collect or store fingerprints, facial geometry, or biometric templates.
          </p>
        </section>

        <section id="section3">
          <h2 className={styles.heading}>Section 3. How We Protect Your Data</h2>
          <p>
            <strong>3.1 Encryption and Irreversible Protection:</strong> Sensitive personal fields such as your phone
            number and legal name are protected with strong encryption at rest. Your four digit Wallet PIN is protected
            with irreversible one way cryptographic protection and is never stored in readable form. Exact birth month
            and day are discarded immediately after verifying that you are at least 18 years old, retaining only your
            birth year.
          </p>
          <p>
            <strong>3.2 Secure Transmission and Access Controls:</strong> All communication between your device and
            Paayh is encrypted in transit. Internal access to personal records is strictly restricted to authorized
            services and personnel on a need to know basis.
          </p>
          <p>
            <strong>3.3 Public Handle Separation:</strong> Your public username is what others see on the feed. Your
            email address remains private and is never published on public cards, profiles, or invite lists.
          </p>
          <p>
            <strong>3.4 AI and Superintelligence (SI) Era Security Awareness and Voluntary Use:</strong> We want to be
            open and honest with you: nothing on the internet or online in this Artificial Intelligence (AI) and
            Superintelligence (SI) era is 100% secure. While we apply strong encryption and access controls, emerging
            AI and SI threats mean no digital service can guarantee absolute immunity from unauthorized intrusion. You
            access and use Paayh strictly at your own discretion as a voluntary service. As set out in Section 9.5 of
            our Terms of Service, Paayh and East Sixties Limited are released and removed from liability to the fullest
            extent permitted by law for any AI/SI-era cyber risk or breach; if you do not accept this risk and these
            terms, you must not access or use our Services.
          </p>
        </section>

        <section id="section4">
          <h2 className={styles.heading}>Section 04. How We Use and Share Information</h2>
          <p>
            <strong>4.1 Core Service Delivery:</strong> We use your information to authenticate your session, deliver
            interest matched campaigns and highlights, calculate attention rewards and direct referral commissions,
            protect wallet transfers and withdrawals, and provide performance analytics.
          </p>
          <p>
            <strong>4.2 Safety, Fraud Defense, Bookmark Moderation, and Legal Compliance:</strong> We process activity
            and payment records to enforce fair engagement limits, prevent bookmark view farming, moderate bookmark
            reminder messages, honor your block and report requests, prevent fraud, and comply with applicable Nigerian
            financial and data protection laws. Bookmark reminders containing abusive, offensive, profane, harassing, or
            deceptive words are subject to immediate message deletion, and offending accounts may face temporary
            suspension or permanent ban from sending or using bookmarks. When an account enters a mandatory 24 hour
            security hold after a Wallet PIN change, Wallet PIN reset, phone number update, or safety review, Paayh
            pauses both outgoing and incoming wallet transfers and displays only a neutral temporary unavailability notice
            to prospective senders so your private security status is never disclosed to third parties while helping alert
            you to unauthorized account activity.
          </p>
          <p>
            <strong>4.3 Zero Sale of Personal Data &amp; Error Diagnostics:</strong> Paayh does not sell, rent, or trade
            your personal information to data brokers or external advertising networks. We share data only with essential
            service providers who help operate sign in, hosting, and regulated payment settlement under strict
            confidentiality obligations, or when required by law. We also use Sentry solely for error diagnostics and
            low-volume performance monitoring, with Session Replay completely disabled and PII scrubbing applied before
            diagnostic events are transmitted.
          </p>
          <p>
            <strong>4.4 Zero Cross App Tracking:</strong> Paayh does not track you across external websites or other
            mobile applications. Any device level tracking prompt shown by your operating system relates only to
            external services and does not involve Paayh.
          </p>
        </section>

        <section id="section5">
          <h2 className={styles.heading}>Section 5. Cookies and Local Storage</h2>
          <p>
            <strong>5.1 Essential Storage Only:</strong> Paayh uses essential session cookies and local device storage
            to keep you signed in, remember your light or dark theme preference, and protect against unauthorized
            requests. You can review full details in our{" "}
            <Link href="/cookies" className={styles.policyLink}>
              Cookie Policy
            </Link>
            .
          </p>
        </section>

        <section id="section6">
          <h2 id="user-rights" className={styles.heading}>Section 6. Your Privacy Rights and Choices</h2>
          <p>
            <strong>6.1 Access and Correction:</strong> Under the Nigeria Data Protection Act 2023 and applicable
            global laws, you may review your profile, wallet statement, and network records inside your account or
            request a copy by emailing{" "}
            <a href="mailto:privacy@paayh.com" className={styles.policyLink}>
              privacy@paayh.com
            </a>
            , and you may update eligible profile details in settings.
          </p>
          <p>
            <strong>6.2 Non Retrievable Protected Data:</strong> Because Wallet PINs and discarded birth dates are
            irreversibly protected or erased, raw original values cannot be retrieved or displayed.
          </p>
          <p>
            <strong>6.3 Permanent Account Deletion:</strong> You may permanently delete your account at any time
            through settings or our{" "}
            <Link href="/help" className={styles.policyLink}>
              Help Center
            </Link>
            . Accounts holding ₦10,000 or more must withdraw funds before self-service deletion (NGN withdrawals begin at
            ₦{MIN_BALANCE_TO_WITHDRAW_NGN} available balance: ₦{MIN_WITHDRAWAL_NGN} minimum withdrawal plus the ₦
            {MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail and Maintenance Fee minimum balance). ALL account deactivation and deletion (voluntary
            self-deletion, 60-day dormant deactivation, administrator deletion, and permanent bans) immediately and
            permanently erases active profile information, uploaded media, and social connections with NO recovery trash
            or 30-day restore window, prevents silent reactivation, and forfeits any remaining unredeemed wallet balance
            under the Paayh Platform Payment Rail and Maintenance Fee.
          </p>
          <p>
            <strong>6.4 Revoking Permissions and Opting Out:</strong> You may opt out of monetization at any time while
            continuing to browse, disable location in device settings, or revoke Google or Apple sign in permissions
            directly with your sign in provider.
          </p>
        </section>

        <section id="section7">
          <h2 className={styles.heading}>Section 7. Data Retention and Inactivity</h2>
          <p>
            <strong>7.1 Active Retention:</strong> We retain your profile and activity data only for as long as needed
            to operate the Social Attention Network and Services and fulfill legal duties under{" "}
            <Link href="/terms#inactivity" className={styles.policyLink}>
              Section 7 of our Terms of Service
            </Link>
            .
          </p>
          <p>
            <strong>7.2 Thirty Day and Sixty Day Inactivity Rules:</strong> Thirty consecutive days of inactivity resets
            monetization status and interaction progress to zero while keeping wallet balances intact. Sixty
            consecutive days of inactivity (with no pending withdrawal) results in permanent account deactivation with
            no recovery trash or 30-day restore window, and forfeiture of any remaining unredeemed balance under the
            Paayh Platform Payment Rail and Maintenance Fee.
          </p>
          <p>
            <strong>7.3 Statutory Financial Recordkeeping:</strong> Upon ANY account deletion, deactivation,
            administrator removal, or permanent ban, active personal profile records, media, and social connections are
            permanently erased with no recovery trash or 30-day restore window. Only pseudonymised financial settlement
            and compliance ledgers (protected with keyed HMAC-SHA-256) are retained for five years strictly as required
            by Nigerian financial recordkeeping and AML laws.
          </p>
          <p>
            <strong>7.4 Campaign Outcome Records:</strong> Completed campaigns remain visible to the Promoter for 72
            hours for review or continuation. Aggregate campaign outcome records may be retained in anonymized form to
            improve delivery quality across the network.
          </p>
        </section>

        <section id="section8">
          <h2 className={styles.heading}>Section 8. Liability Cap, Updates, and Contact</h2>
          <p>
            <strong>8.1 Uniform Liability Cap:</strong> Aggregate liability relating to this Privacy Policy and data
            processing is subject to the uniform maximum liability cap of One United States Dollar ($1.00 USD) or One
            Thousand Naira (₦1,000.00 NGN) set forth in Section 9.3 of our Terms of Service.
          </p>
          <p>
            <strong>8.2 Policy Updates:</strong> We may update this Privacy Policy as our Services or legal
            requirements evolve. Updated versions will be posted here with a revised effective date.
          </p>
          <p>
            <strong>8.3 Contact Our Privacy Team:</strong> To exercise your privacy rights or submit a data protection
            inquiry, contact East Sixties Limited at{" "}
            <a href="mailto:privacy@paayh.com" className={styles.policyLink}>
              privacy@paayh.com
            </a>{" "}
            or{" "}
            <a href="mailto:support@paayh.com" className={styles.policyLink}>
              support@paayh.com
            </a>
            .
          </p>
        </section>
      </main>
    </div>
  );
}
