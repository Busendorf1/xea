import React from "react";
import Link from "next/link";
import styles from "./page.module.css";

export default function AdvertiserGuidelinesPage() {
  return (
    <div className={`${styles.container} notranslate`} translate="no" lang="en" dir="ltr">
      <main className={styles.main}>
        <h1 className={styles.title}>Paayh Advertising &amp; Content Guidelines</h1>
        <p className={styles.updatedDate}>
          <em>Last Updated: December 21, 2026 | Effective Date: December 21, 2026</em>
        </p>

        <div className={styles.noticeBox}>
          These Advertising &amp; Content Guidelines govern all commercial campaigns, interactive feed ads, promotional
          links, and sidebar Highlights published on Paayh. By submitting a campaign, you agree to comply with these
          standards and our{" "}
          <Link href="/terms" className={styles.link}>
            Terms of Service
          </Link>
          .
        </div>

        <div className={styles.warningBox}>
          <strong>IMPORTANT NOTICE ON FEES &amp; REGULATORY COMPLIANCE:</strong> All campaign payments represent
          non refundable digital infrastructure, queue distribution, and hosting fees. Paayh operates as an
          intermediary platform and enforces a strict notice and takedown protocol under the Advertising Regulatory
          Council of Nigeria (ARCON) Act 2022.
        </div>

        <nav className={styles.noticeBox} aria-label="Guidelines table of contents">
          <strong>Contents:</strong>{" "}
          <a href="#platform-role" className={styles.link}>1. Platform Role</a> ·{" "}
          <a href="#bidding-and-watch-time" className={styles.link}>2. Bidding &amp; Watch Time</a> ·{" "}
          <a href="#regulatory" className={styles.link}>3. ARCON Standards</a> ·{" "}
          <a href="#prohibited" className={styles.link}>4. Prohibited</a> ·{" "}
          <a href="#restricted" className={styles.link}>5. Restricted</a> ·{" "}
          <a href="#moderation" className={styles.link}>6. Review &amp; SLA</a> ·{" "}
          <a href="#no-refund" className={styles.link}>7. No Refund</a> ·{" "}
          <a href="#rollover-and-outcomes" className={styles.link}>8. Rollover &amp; Outcomes</a> ·{" "}
          <a href="#indemnification" className={styles.link}>9. Indemnity</a> ·{" "}
          <a href="#reporting" className={styles.link}>10. Reporting</a>
        </nav>

        <hr className={styles.divider} />

        {/* SECTION 1 */}
        <section id="platform-role">
          <h2 className={styles.heading}>1. Platform Role: Neutral Intermediary &amp; Watch Time Delivery</h2>
          <p>
            Paayh is an advertising and verified attention platform delivering campaigns to Listeners who chose your
            category themselves. Paayh guarantees human watch time, visibility, and exposure, and all our engineering
            is focused on delivering measurable, predictable sales per attention reach alongside your offer and
            creative. Paayh is not an ad agency or sponsor.
          </p>
          <p>
            All creatives, copy, links, and products submitted by Promoters are{" "}
            <strong>User Generated Promotional Content and Sponsored Posts</strong>. Promoters bear sole legal
            responsibility for the truthfulness, legality, offer quality, and claims made within their materials.
          </p>
        </section>

        {/* SECTION 2 */}
        <section id="bidding-and-watch-time">
          <h2 className={styles.heading}>2. Attention Bidding, Mandatory Watch Time &amp; Fraud Protection</h2>
          <p>
            Start affordably at category floor rates to see how your offer and creative perform under guaranteed watch
            time and scale at your pace, or bid above floor rates for priority feed placement.
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Guaranteed Mandatory Watch Time &amp; Chosen Interests:</strong> Campaigns run in front of
              Listeners who selected your category themselves, with a mandatory 20 second human verification window (and
              an optional second 20 second countdown up to 40 seconds total) so your message is heard rather than skipped.
            </li>
            <li className={styles.listItem}>
              <strong>Bot &amp; Fraud Farm Interception Record:</strong> Every campaign dashboard displays a live{" "}
              <code>Fraud Intercepted</code> counter recording automated bot bursts and click farm attempts blocked so
              your budget pays strictly for real human attention.
            </li>
            <li className={styles.listItem}>
              <strong>Competitive Queue Delivery:</strong> Higher bids receive priority delivery in active Listener feeds
              and flash highlight rotations.
            </li>
            <li className={styles.listItem}>
              <strong>Audience Reward Alignment (18% Charge on Value Created):</strong> Verified monetized Listeners earn
              between 49.2% baseline and 82% maximum of your campaign impression rate (leaving as little as an 18% charge on
              the value we create / booked for) for completing the focus countdown, retaining real attention without forcing patronage.
            </li>
            <li className={styles.listItem}>
              <strong>Consumable Bid Fees:</strong> All funds committed to campaigns and attention bids are consumable
              infrastructure fees governed strictly by our non refundable policy once queued or delivered.
            </li>
          </ul>
        </section>

        {/* SECTION 3 */}
        <section id="regulatory">
          <h2 className={styles.heading}>3. Regulatory Standards &amp; ARCON Compliance</h2>
          <p>
            All promotional content directed at users in Nigeria must strictly conform to:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>The Advertising Regulatory Council of Nigeria (ARCON) Act 2022;</li>
            <li className={styles.listItem}>The Nigerian Code of Advertising Practice, Sales Promotion and Other Rights;</li>
            <li className={styles.listItem}>The Federal Competition and Consumer Protection Act (FCCPA 2018); and</li>
            <li className={styles.listItem}>All applicable sectoral consumer protection laws and standards.</li>
          </ul>
          <p>
            Advertisers represent and warrant that all required statutory approvals, permits, and clearances have been
            obtained prior to campaign launch, and agree to produce copies of such permits upon request by Paayh or
            regulatory authorities.
          </p>
        </section>

        {/* SECTION 4 */}
        <section id="prohibited">
          <h2 className={styles.heading}>4. Strictly Prohibited Content Categories</h2>
          <p>
            Paayh maintains a zero tolerance policy toward harmful, unlawful, or deceptive content. The following
            categories are <strong>strictly prohibited</strong>:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Deceptive &amp; Fraudulent Schemes:</strong> False promises of guaranteed returns, Ponzi/pyramid
              schemes, fabricated customer reviews, fake celebrity endorsements, or deceptive MLM solicitations.
            </li>
            <li className={styles.listItem}>
              <strong>Incentivized App Downloads, Reviews &amp; Ratings:</strong> Campaigns that pay, reward, or incentivize users to download third party applications, rate mobile apps, or post reviews on digital storefronts (such as the Apple App Store or Google Play Store) are strictly prohibited.
            </li>
            <li className={styles.listItem}>
              <strong>Counterfeits &amp; IP Infringement:</strong> Knockoff luxury items, unauthorized replicas, pirated
              media, stolen software keys, or trademark infringement.
            </li>
            <li className={styles.listItem}>
              <strong>Adult &amp; Sexually Explicit Material:</strong> Pornography, escort services, sexually provocative
              imagery, or explicit dating solicitations.
            </li>
            <li className={styles.listItem}>
              <strong>Weapons &amp; Explosives:</strong> Firearms, ammunition, tactical combat knives, fireworks,
              explosives, or weapon modification kits.
            </li>
            <li className={styles.listItem}>
              <strong>Illegal &amp; Unapproved Substances:</strong> Illicit narcotics, prescription medications without
              valid regulatory approval (e.g. NAFDAC), non compliant dietary supplements making unsubstantiated medical
              cures, or drug paraphernalia.
            </li>
            <li className={styles.listItem}>
              <strong>Unlicensed Betting &amp; Predatory Lending:</strong> Unlicensed sports betting, illegal casino
              solicitations, loan sharking apps, or predatory credit schemes.
            </li>
            <li className={styles.listItem}>
              <strong>Malware &amp; Phishing:</strong> Links redirecting to spyware, credential harvesting sites, auto download
              malware, or unauthorized browser hijackers.
            </li>
            <li className={styles.listItem}>
              <strong>Hate Speech &amp; Violence:</strong> Content promoting discrimination, ethnic bigotry, terrorism,
              harassment, or violent extremism.
            </li>
          </ul>
        </section>

        {/* SECTION 5 */}
        <section id="restricted">
          <h2 className={styles.heading}>5. Restricted &amp; Regulated Categories</h2>
          <p>
            The following categories may be run on Paayh only if the advertiser holds valid statutory licenses and
            provides verifiable proof of compliance:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Financial Services &amp; FinTech:</strong> Must be licensed by the Central Bank of Nigeria (CBN),
              SEC, or relevant banking regulator.
            </li>
            <li className={styles.listItem}>
              <strong>Healthcare &amp; Pharmaceuticals:</strong> Must hold valid NAFDAC certification and appropriate
              pre vetting approval.
            </li>
            <li className={styles.listItem}>
              <strong>Political Content:</strong> Must clearly disclose the sponsoring committee or candidate and
              strictly observe statutory campaign blackout periods.
            </li>
          </ul>
        </section>

        {/* SECTION 6 */}
        <section id="moderation">
          <h2 className={styles.heading}>6. Pre Screening Review, In Feed Reporting &amp; 24 Hour Moderation SLA</h2>
          <p>
            All submitted creatives undergo automated and human pre screening review before entering active circulation. Paayh acts swiftly upon community reports and formal notices:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Pre Publication Screening:</strong> Campaigns are verified against community standards and prohibited category rules prior to queuing.
            </li>
            <li className={styles.listItem}>
              <strong>24 Hour Moderation Action SLA:</strong> Any campaign flagged via in feed user reporting (three dots <code>...</code>) is reviewed and acted upon within twenty four (24) hours, with offending materials purged immediately.
            </li>
            <li className={styles.listItem}>
              <strong>Immediate Regulatory Suspension:</strong> Violating campaigns identified by ARCON, law enforcement, or intellectual property rights holders are terminated without prior warning.
            </li>
            <li className={styles.listItem}>
              <strong>No Liability to Advertiser:</strong> Paayh bears zero liability to the advertiser for lost
              impressions, sales, or business interruption arising from good faith compliance with regulatory takedown
              demands or content moderation actions.
            </li>
          </ul>
        </section>

        {/* SECTION 7 */}
        <section id="no-refund">
          <h2 className={styles.heading}>7. Non Refundable Infrastructure Compensation Policy</h2>
          <div className={styles.warningBox}>
            <strong>STRICT NO REFUND POLICY:</strong> All payments made to Paayh for interactive feed campaigns, clicks,
            impressions, or configurable 1 to 90 day Highlights represent consumable service fees for digital infrastructure
            provisioning, algorithmic audience placement, and server capacity already consumed upon campaign launch.
            <br />
            <br />
            Campaign fees are 100% strictly non refundable under all circumstances, including voluntary campaign
            cancellation, advertiser error, or regulatory takedown. Advertisers are advised to test creatives with small,
            affordable amounts before scaling up their advertising budget.
          </div>
        </section>

        {/* SECTION 8 */}
        <section id="rollover-and-outcomes">
          <h2 className={styles.heading}>8. Campaign Rollover, Performance Reports &amp; 72 Hour Exit Window</h2>
          <p>
            To protect advertiser budgets and ensure transparent campaign outcomes, Paayh operates the following delivery
            and reporting lifecycle:
          </p>
          <ul className={styles.list}>
            <li className={styles.listItem}>
              <strong>Standard Operating Rule for Progressive Broadening &amp; Rollover:</strong> Paid campaigns follow
              a strict three-stage delivery rule designed to honor advertiser targeting and frequency limits first.
              Unpaid platform posts never broaden or enter Rollover mode.
              <ul>
                <li>
                  <strong>Stage 0 (Strict Delivery &mdash; 0% to 80% of Scheduled Duration, or while at least 80% of
                  paid attentions are delivered):</strong> All selected targeting fields (<code>country</code>,{" "}
                  <code>state</code>/<code>province</code>, <code>gender</code>, <code>age_range</code>,{" "}
                  <code>employment_status</code>, and psychographic tags: <code>interest</code>,{" "}
                  <code>industry</code>, <code>behavior</code>, <code>lifestyle</code>, and <code>personality</code>)
                  are strictly enforced. Under the blank-profile rule, viewers whose profile leaves a targeted field
                  blank (or has zero persona tags for psychographically targeted campaigns) do not bypass Stage 0
                  targeting. The advertiser&apos;s chosen <code>user_frequency_cap</code> is strictly honored with zero
                  cap expansion, and repeat views are spaced at <code>24h / dailyUserCap</code>.
                </li>
                <li>
                  <strong>Stage 1 (Controlled Broadening &mdash; duration &ge;80% AND delivered &lt;80%):</strong>{" "}
                  Eligibility expands with relevance-weighted preference in order of lowest intent loss (closest
                  matches remain prioritized first): (1) psychographics &rarr; (2) <code>employment_status</code> and{" "}
                  <code>age_range</code> &rarr; (3) <code>state</code>/<code>province</code>. Both{" "}
                  <code>country</code> and <code>gender</code> remain strictly enforced. Frequency cap expansion
                  remains zero so newly eligible viewers see the campaign before repeating on the same viewer, and{" "}
                  <code>24h / dailyUserCap</code> spacing continues to apply.
                </li>
                <li>
                  <strong>Stage 2 / Rollover (duration &ge;100% AND remaining paid attentions &gt;0):</strong>{" "}
                  <code>country</code> remains strictly locked (no silent global spillover to other countries or blank
                  country profiles unless explicitly opted in). <code>gender</code> may relax alongside the Stage 1
                  relaxed dimensions (psychographics, <code>employment_status</code>, <code>age_range</code>, and{" "}
                  <code>state</code>/<code>province</code>) so remaining paid attentions complete within the targeted
                  country. Frequency cap expansion applies exclusively in Stage 2: <code>+1</code> view per user when
                  less than 85% is delivered, or a maximum of <code>+2</code> views per user when less than 50% is
                  delivered (<code>0</code> expansion at 85% or higher). Repeat-view spacing of{" "}
                  <code>24h / dailyUserCap</code> (subject to a 2-hour floor when <code>dailyUserCap &le; 12</code>,
                  or a 5-minute floor when <code>dailyUserCap &gt; 12</code>) and daily campaign caps remain strictly
                  preserved.
                </li>
              </ul>
            </li>
            <li className={styles.listItem}>
              <strong>Campaign Performance Reports (72 Hour Exit Window):</strong> Completed campaigns remain in My Ads
              for seventy-two (72) hours with a performance report showing delivery percentage, rating (Fair, Good, Very
              Good, or Excellent), and chosen CTA clicks. Successful campaigns may relaunch immediately via{" "}
              <strong>Continue</strong>, while campaigns performing at &le;25% include improvement guidance and an{" "}
              <strong>Adjust</strong> action before automatic archival into outcome learning tables.
            </li>
            <li className={styles.listItem}>
              <strong>Bookmarks, 8-Hour Click &amp; Seen Caps &amp; Spaced Retargeting:</strong> Bookmarks are enabled
              by default across all ad categories (advertisers may uncheck this in Create Ad). Ads viewed inside
              Bookmarks remove Earn+, Seen, Mutual+, and verification timers so viewers cannot farm impressions, while
              allowing 1 free 180-character plain-text reminder every 24 hours from{" "}
              <Link href="/logged-in?view=myads" className={styles.link}>
                /myAds
              </Link>{" "}
              or Ad Manager. To protect
              attention budgets, unique CTA/contact button clicks and seen impressions are capped at 2 per channel in
              any 8-hour window by default; when retargeting viewers <code>X</code> times per day (e.g., 3x/day),
              Earn+ is evenly spaced across 24 hours (<code>24h / X</code>) and the 8-hour cap scales to{" "}
              <code>2 * X</code> (e.g., 6 per CTA channel and seen impression). Excess clicks or views beyond the cap
              are ignored.
            </li>
            <li className={styles.listItem}>
              <strong>Bookmark Sales Reminders Conduct &amp; Restriction Policy:</strong> Bookmark reminders are strictly
              limited to respectful, plain-text sales follow-ups. Abusive, offensive, profane, harassing, threatening, or
              deceptive words are strictly prohibited in bookmark reminders. Paayh enforces zero-tolerance moderation on
              bookmark reminders: violating messages are subject to immediate deletion, and offending advertisers or users
              may receive a temporary suspension or permanent ban from sending bookmark reminders or using bookmarks
              entirely (alongside account termination for severe or repeated violations).
            </li>
          </ul>
        </section>

        {/* SECTION 9 */}
        <section id="indemnification">
          <h2 className={styles.heading}>9. Advertiser Indemnification</h2>
          <p>
            Advertisers agree to defend, indemnify, and hold harmless Paayh, its founders, and affiliates from and against
            all claims, damages, liabilities, and expenses (including reasonable legal fees and regulatory fines levied
            by ARCON or other authorities) resulting directly or indirectly from their promotional content.
          </p>
        </section>

        {/* SECTION 10 */}
        <section id="reporting">
          <h2 className={styles.heading}>10. Reporting Non Compliant Ads</h2>
          <p>
            Users and regulatory bodies can report violating campaigns directly to:
          </p>
          <p>
            Email:{" "}
            <a href="mailto:ad-compliance@paayh.com" className={styles.link}>
              ad-compliance@paayh.com
            </a>{" "}
            or{" "}
            <a href="mailto:legal@paayh.com" className={styles.link}>
              legal@paayh.com
            </a>
            <br />
            Help Desk:{" "}
            <Link href="/help" className={styles.link}>
              Report an Ad via Help Center
            </Link>
          </p>
        </section>
      </main>
    </div>
  );
}
