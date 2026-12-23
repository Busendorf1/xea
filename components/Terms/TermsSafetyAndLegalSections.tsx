import React from "react";
import Link from "next/link";
import { MIN_WITHDRAWAL_NGN } from "@/lib/utils/currency";
import styles from "./page.module.css";

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

export default function TermsSafetyAndLegalSections() {
  return (
    <>
      <section id="section6">
        <h2 className={styles.heading}>Section 6. Prohibited Conduct and Platform Integrity</h2>
        <p>
          <strong>6.1 Fraud and Automation Ban:</strong> You must not use bots, automated clickers, screen farms,
          emulators, modified apps, proxies, or synthetic interactions to harvest rewards or distort campaign metrics.
          Paayh monitors real time interaction signals to intercept automated traffic and protect advertiser budgets.
        </p>
        <p>
          <strong>6.2 Prohibited Content:</strong> You must not submit or promote illegal goods, financial scams,
          counterfeit products, hate speech, harassment, sexually explicit material, malware, phishing links, or
          misleading health or investment claims.
        </p>
        <p>
          <strong>6.3 Enforcement and Reporting:</strong> Members may report or block content and Promoters directly
          from the feed. Paayh may suspend, permanently ban, or remove any account or content that breaches these Terms,
          threatens platform integrity, or creates legal exposure.
        </p>
        <p>
          <strong>6.4 Bookmark Messaging and Pitch Conduct and Enforcement:</strong> Promoters and members are strictly
          prohibited from including abusive, offensive, profane, harassing, threatening, or deceptive words in bookmark
          reminder messages or one time Pitch messages. External links, email addresses, phone numbers, emojis, and
          scripts are also prohibited inside Pitch messages to protect member privacy and platform safety. Paayh
          actively moderates bookmark reminders and pitch activity and may immediately remove any violating message
          without prior notice and temporarily suspend or permanently ban offending users or advertisers from sending
          bookmark reminders, using Pitch requests, or using bookmarks, in addition to terminating accounts where
          warranted.
        </p>
      </section>

      <section id="inactivity" className={styles.inactivitySection}>
        <h2 id="inactivity-guidelines" className={styles.heading}>
          Section 7. Inactivity, Account Deletion, and Balance Forfeiture
        </h2>
        <p>
          <strong>7.1 Thirty Day Inactivity Reset:</strong> If an account remains inactive for 30 consecutive days,
          its monetization status and verified interaction progress toward the 500 interaction threshold automatically
          reset to zero. Existing wallet balances and profile settings remain intact during this period.
        </p>
        <p>
          <strong>7.2 Sixty Day Dormant Deactivation:</strong> If an account remains inactive for 60 consecutive days
          with no pending withdrawal, the account is automatically and permanently deactivated regardless of balance,
          with no recovery trash or 30-day restore window, and any remaining unredeemed wallet balance is permanently
          forfeited to Paayh under the Paayh Platform Payment Rail and Maintenance Fee.
        </p>
        <p>
          <strong>7.3 Voluntary Account Deletion, Admin Deletion, and Permanent Bans:</strong> You may permanently
          delete your account at any time through account settings or our{" "}
          <Link href="/help" className={styles.link}>
            Help Center
          </Link>
          . Accounts with pending bank withdrawals must wait until settlement completes before deletion, and accounts
          with a wallet balance of ₦10,000 or more cannot complete self-service deletion with forfeiture and must
          withdraw eligible funds first (NGN withdrawals start at ₦{MIN_BALANCE_TO_WITHDRAW_NGN} available balance: ₦
          {MIN_WITHDRAWAL_NGN} minimum withdrawal plus the ₦{MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail and
          Maintenance Fee minimum balance). ALL
          deactivation and deletion—whether voluntary self-deletion, 60-day dormant deactivation, administrator
          deletion, or permanent ban for fraud or policy violation—is immediate and permanent with NO recovery trash and
          NO 30-day restore window: active profile data, uploaded media, and social connections are permanently erased,
          and any remaining unredeemed wallet balance is permanently forfeited to Paayh under the Paayh Platform Payment
          Rail and Maintenance Fee. Statutory financial settlement ledgers are retained solely in pseudonymised form
          using keyed HMAC-SHA-256 for five years strictly for Nigerian AML audit compliance.
        </p>
      </section>

      <section id="section8">
        <h2 className={styles.heading}>Section 8. Intellectual Property and Content License</h2>
        <p>
          <strong>8.1 Platform Ownership:</strong> All software, designs, trademarks, logos, brand assets, and
          interfaces belonging to Paayh and East Sixties Limited remain our exclusive intellectual property.
        </p>
        <p>
          <strong>8.2 License to Promoter Content:</strong> You retain ownership of the promotional text, images, and
          videos you upload. By submitting content to Paayh, you grant East Sixties Limited a worldwide, royalty free,
          non exclusive license to host, format, display, distribute, and review that content strictly to operate,
          promote, and improve our Social Attention Network and Services.
        </p>
      </section>

      <section id="section9">
        <h2 className={styles.heading}>
          Section 9. Disclaimer of Warranties, Limitation of Liability, and Damages Cap
        </h2>
        <p>
          <strong>9.1 As Is Service Disclaimer:</strong> Paayh and all related Services are provided on an as is and as
          available basis without warranties of any kind, whether express, implied, or statutory, including implied
          warranties of merchantability, fitness for a particular purpose, uninterrupted availability, or conversion
          outcomes.
        </p>
        <p>
          <strong>9.2 Exclusion of Indirect Damages:</strong> To the fullest extent permitted by applicable law, East
          Sixties Limited, Paayh, and their directors, officers, employees, affiliates, and partners shall not be
          liable for any indirect, incidental, special, consequential, exemplary, or punitive damages, or any loss of
          profits, revenue, data, goodwill, or business opportunity arising from your use of or inability to use the
          Services.
        </p>
        <p>
          <strong>9.3 Maximum Aggregate Liability Cap:</strong> TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, THE
          TOTAL AGGREGATE LIABILITY OF PAAYH AND EAST SIXTIES LIMITED FOR ALL CLAIMS, DAMAGES, LOSSES, OR CAUSES OF
          ACTION OF ANY KIND ARISING OUT OF OR RELATING TO THESE TERMS OR THE SERVICES, WHETHER IN CONTRACT, TORT,
          NEGLIGENCE, STRICT LIABILITY, OR STATUTE, SHALL NOT EXCEED ONE UNITED STATES DOLLAR ($1.00 USD) OR ITS DIRECT
          EQUIVALENT IN NIGERIAN NAIRA OF ONE THOUSAND NAIRA (₦1,000.00 NGN).
        </p>
        <p>
          <strong>9.4 Essential Basis of the Bargain:</strong> You acknowledge and agree that the liability cap of One
          United States Dollar ($1.00 USD) or One Thousand Naira (₦1,000.00 NGN) set out in Section 9.3 is a
          fundamental element of the agreement between you and Paayh, and that Paayh would not provide access to the
          Social Attention Network and Services without these limitations.
        </p>
        <p>
          <strong>9.5 AI and Superintelligence (SI) Era Security Notice and Strictly Voluntary Service:</strong> We
          want to be completely transparent with every member: nothing online or on the internet in this Artificial
          Intelligence (AI) and Superintelligence (SI) era is 100% secure. Despite continuous encryption, monitoring,
          and defensive engineering, evolving AI and SI capabilities create inherent cybersecurity risks that no online
          platform can eliminate entirely. You acknowledge this reality openly and access and use Paayh strictly at
          your own discretion and risk. To the fullest extent permitted by applicable law, you release and remove
          Paayh and East Sixties Limited (including our directors, officers, employees, affiliates, and partners) from
          any and all liability for any AI-era or SI-era cyber risk, data exposure, security breach, or unauthorized
          third-party intrusion. Paayh is a strictly voluntary service—if you do not accept this risk and these terms,
          you must not access or use our Services.
        </p>
      </section>

      <section id="section10">
        <h2 className={styles.heading}>Section 10. Indemnification</h2>
        <p>
          <strong>10.1 Member Indemnity:</strong> You agree to defend, indemnify, and hold harmless East Sixties
          Limited, Paayh, and their officers, directors, employees, and partners from and against any claims,
          liabilities, damages, penalties, and reasonable legal fees arising out of your content, your campaigns, your
          breach of these Terms, your violation of any law or third party right, or any commercial dispute between you
          and another member.
        </p>
      </section>

      <section id="section11">
        <h2 className={styles.heading}>Section 11. Governing Law, Arbitration, and Class Action Waiver</h2>
        <p>
          <strong>11.1 Governing Law:</strong> These Terms and any dispute arising out of or relating to Paayh are
          governed by the laws of the Federal Republic of Nigeria, without regard to conflict of law principles.
        </p>
        <p>
          <strong>11.2 Informal Resolution First:</strong> Before initiating formal proceedings, you agree to contact
          Paayh Support in writing at{" "}
          <a href="mailto:support@paayh.com" className={styles.link}>
            support@paayh.com
          </a>{" "}
          and allow 30 days for good faith informal resolution.
        </p>
        <p>
          <strong>11.3 Mandatory Individual Arbitration:</strong> Any unresolved dispute shall be settled by final and
          binding individual arbitration in Abuja, Federal Capital Territory, Nigeria under the Arbitration and
          Mediation Act 2023. You and Paayh expressly waive any right to bring or participate in any class action,
          collective proceeding, or representative lawsuit.
        </p>
      </section>

      <section id="section12">
        <h2 className={styles.heading}>Section 12. Amendments, Severability, and Contact Information</h2>
        <p>
          <strong>12.1 Changes to Terms:</strong> Paayh may update these Terms from time to time to reflect legal,
          security, or service changes. Material updates will be posted with a revised effective date. Continued use of
          the Services after the effective date constitutes acceptance of the updated Terms.
        </p>
        <p>
          <strong>12.2 Severability and Entire Agreement:</strong> If any clause of these Terms is held unenforceable
          by a competent tribunal, that clause shall be limited to the minimum extent necessary and all remaining
          clauses shall remain in full force and effect.
        </p>
        <p>
          <strong>12.3 Contact Details:</strong> Questions or legal notices regarding these Terms may be directed to
          East Sixties Limited at{" "}
          <a href="mailto:support@paayh.com" className={styles.link}>
            support@paayh.com
          </a>{" "}
          or{" "}
          <a href="mailto:privacy@paayh.com" className={styles.link}>
            privacy@paayh.com
          </a>
          .
        </p>
        <div className={`${styles.noticeBox} ${styles.noticeBoxMargin}`}>
          <strong>Summary Notice:</strong> Paayh is a strictly voluntary service. By using Paayh, you confirm that you
          are at least 18 years old, acknowledge and accept the Artificial Intelligence (AI) and Superintelligence (SI)
          era security notice and liability release in Section 9.5 (understanding that nothing online is 100% secure),
          agree to the maximum aggregate liability cap of One United States Dollar ($1.00 USD) or One Thousand Naira
          (₦1,000.00 NGN) in Section 9.3, and agree to mandatory individual arbitration in Abuja, Federal Capital
          Territory, Nigeria and the class action waiver in Section 11.3. If you do not accept these terms, you must
          not access or use our Services.
        </div>
      </section>
    </>
  );
}
