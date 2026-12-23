import React from "react";
import { MIN_WITHDRAWAL_NGN, PAAYH_PLATFORM_FEE_NGN } from "@/lib/utils/currency";
import styles from "./page.module.css";

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

export default function TermsEligibilityAndEarnSections() {
  return (
    <>
      <section id="section1">
        <h2 className={styles.heading}>Section 1. Nature of the Social Attention Network and Services</h2>
        <p>
          <strong>1.1 Platform Identity:</strong> Paayh, operated by East Sixties Limited, is a Social Attention
          Network and Services platform that connects people who wish to discover products, services, and community
          updates (&quot;Listeners&quot;) with businesses, creators, and individuals who publish promotional content
          (&quot;Promoters&quot;).
        </p>
        <p>
          <strong>1.2 Neutral Intermediary Role:</strong> Paayh acts strictly as a neutral digital venue and service
          intermediary. Paayh is not an advertising agency, a seller of promoted goods, a bank, or an employer. All
          promotions, offers, polls, and highlights published by Promoters are independent user content, and Paayh does
          not endorse, warrant, or guarantee any promoted product, service, or external link.
        </p>
        <p>
          <strong>1.3 Voluntary Discovery and Freedom of Choice:</strong> Viewing content, saving bookmarks, voting in
          polls, and participating in attention rewards are entirely voluntary. Listeners are never compelled to click
          any link, contact any Promoter, or buy any product or service. Any transaction between a Listener and a
          Promoter is strictly between those two parties, and Paayh bears no responsibility for product quality,
          delivery, refunds, or merchant conduct.
        </p>
        <p>
          <strong>1.4 Unified &quot;Content&quot; Terminology:</strong> Throughout these Terms and across the Paayh
          platform, all advertisements, ads, sponsored posts, promotional campaigns, highlights, polls, and other
          promotional materials published by Promoters are collectively referred to as <strong>&quot;content&quot;</strong>.
          Any reference to &quot;ads,&quot; &quot;sponsored posts,&quot; &quot;campaigns,&quot; or &quot;highlights&quot;
          refers to the corresponding format of content on Paayh.
        </p>
      </section>

      <section id="section2">
        <h2 className={styles.heading}>Section 2. Eligibility, Account Security, and Location</h2>
        <p>
          <strong>2.1 Age and Legal Capacity:</strong> You must be at least 18 years of age and legally capable of
          entering into a binding contract under applicable law to register an account, publish campaigns, or earn
          attention rewards on Paayh.
        </p>
        <p>
          <strong>2.2 One Account Rule and Credential Safety:</strong> Each person may operate only one personal
          account. Operating multiple accounts, automated scripts, emulators, or coordinated farms to inflate attention
          metrics or rewards is strictly prohibited. You are solely responsible for safeguarding your sign in
          credentials, your four digit Wallet PIN, and your registered recovery details. Official Paayh personnel will
          never ask you for your Wallet PIN.
        </p>
        <p>
          <strong>2.3 Public Username and Private Email:</strong> Your chosen public username is visible to other
          members on the Social Attention Network. Your registered email address is kept private for sign in, wallet
          routing, and account notices, and is never shown publicly on the feed. You are strongly advised to choose a
          unique username that does not contain or reveal your email address or private identity. Paayh and East
          Sixties Limited bear no liability if your email or personal identity is discovered through a username you
          chose or through your own public disclosures.
        </p>
        <p>
          <strong>2.4 Non Transferability:</strong> Your account, tier status, and wallet balance are personal to you
          and may not be sold, assigned, or transferred to any other person without prior written consent from Paayh.
        </p>
        <p>
          <strong>2.5 Location Permissions and Regional Matching:</strong> Granting device location access is voluntary
          for registering an account and viewing settings. However, because content and community offers are matched
          to physical regions and payouts require regional verification, skipping or disabling location access leaves
          your feed empty until location is enabled. You agree not to use location spoofing tools, proxies, or virtual
          private networks to misrepresent your physical location.
        </p>
        <p>
          <strong>2.6 Zero Cross App Tracking:</strong> Paayh does not track your activity across external websites or
          third party applications. Feed matching on Paayh relies solely on the interest categories, preferences, and
          voluntary location you provide directly inside Paayh.
        </p>
        <p>
          <strong>2.7 Cryptographic Location Hashing:</strong> To protect member privacy, Paayh cryptographically hashes
          user location data using keyed hashing (blind indexing with a server-side secret key) rather than relying on
          plaintext location values for matching. This safeguard protects raw location details from exposure in the
          event of unauthorized database access, while still enabling location-relevant content delivery and regional
          verification.
        </p>
      </section>

      <section id="section3">
        <h2 className={styles.heading}>Section 3. Attention Monetization, Tiers, and Payout Rules</h2>
        <p>
          <strong>3.1 Voluntary Participation and Unlock Threshold:</strong> Attention monetization is optional and
          requires no subscription fee. To unlock earning eligibility, a member must voluntarily accumulate at least
          500 verified interactions on the feed, unless separately authorized by Paayh.
        </p>
        <p>
          <strong>3.2 Verified Focus and Reward Share:</strong> Monetized Listeners who complete verified human focus
          on eligible campaigns receive a transparent share of the promotional value created, starting at a 49.2 percent
          baseline share after 20 seconds of mandatory focus and scaling up to an 82 percent maximum share across the
          optional extended focus window up to 40 seconds total, with Paayh retaining a minimum 18 percent charge on
          promotional value created. Reward amounts depend on active campaign pricing, verified focus duration, and
          account standing, and Paayh does not guarantee any fixed income or minimum earnings.
        </p>
        <p>
          <strong>3.3 Attention Worth Tiers and Holding Caps:</strong> As monetized Listeners accumulate verified
          interactions and positive advertiser ratings, their account progresses through Attention Worth tiers from
          Level 1 through Level 14, with corresponding wallet holding limits ranging from 30,000 Naira up to 420,000
          Naira. Rewards pause once a wallet reaches its current tier holding limit until funds are withdrawn or spent.
        </p>
        <p>
          <strong>3.4 Bookmarks, Pitch, and Fair Engagement Limits:</strong> Saving a campaign to Bookmarks allows
          convenient later review and action rather than leaving saved offers as an unused graveyard. Campaigns viewed
          inside Bookmarks do not grant attention rewards, seen credits, or monetization progress. To keep saved intent
          active without disturbing your feed, Paayh may display a compact, dismissible in feed reminder for each active
          bookmarked campaign up to once every 24 hours, spaced evenly across your saved list. On active bookmarked
          campaigns only, members may optionally tap Pitch to invite the Promoter to send one tailored plain text offer.
          Only your public display name, handle, and monetization badge are visible to the Promoter; your email address
          and phone number are never shared. Requesting or reading a Pitch and choosing whether to contact a Promoter,
          click any action button, or make a purchase are entirely voluntary, and Paayh does not promise or guarantee
          any action from either party. Fair engagement limits apply to repeated button taps inside Bookmarks to
          protect campaign budgets from abuse.
        </p>
        <p>
          <strong>3.5 Mutual Connections:</strong> Listeners and Promoters may form Mutual connections up to a maximum
          of 50 active mutuals per account. Mutual connections may receive direct updates from one another within the
          network.
        </p>
        <p>
          <strong>3.6 Direct Referral and Agent Rewards:</strong> Paayh offers a strictly single level direct referral
          program. For each directly invited earner who unlocks monetization and receives positive campaign attention
          earnings, a single-tier commission is deducted from the earner&apos;s share and credited to their direct
          referrer: 1 percent if the earner is not a registered Agent, or 2 percent if the earner is a registered Agent.
          There are no multi level commissions, downline payouts, or recruitment bonuses. The separate Affiliate Program
          remains 1.8 percent of campaign impression value under its dedicated program terms.
        </p>
      </section>

      <section id="section4">
        <h2 className={styles.heading}>Section 4. Wallet PIN, Transfers, and Bank Withdrawals</h2>
        <p>
          <strong>4.1 Mandatory Wallet PIN and Lockout Protection:</strong> Viewing unlocked balances, sending wallet
          transfers, and requesting bank withdrawals require your four digit Wallet PIN. Five consecutive incorrect PIN
          entries automatically trigger a 45 minute security lockout. Changing your Wallet PIN, resetting a forgotten
          Wallet PIN, or updating your registered phone number triggers a mandatory 24 hour security hold that pauses
          outgoing transfers, incoming transfers, wallet payments, and bank withdrawals to protect your funds.
        </p>
        <p>
          <strong>4.2 Peer Transfers and Temporary Transfer Holds:</strong> Verified members may send wallet funds to
          another member by username or email, subject to a maximum single transfer limit of 20 percent of the
          sender&apos;s available balance and applicable safety checks. Completed transfers are final and irreversible.
          If a recipient account is placed on a temporary security hold following a Wallet PIN change, a Wallet PIN
          reset, a phone number update, or an account safety review, both outgoing and incoming transfers are paused
          until the hold expires. During this window, prospective senders are shown a neutral temporary unavailability
          notice so that funds cannot be routed into a potentially compromised account and senders may reach out to
          alert the legitimate account owner without exposing private security details.
        </p>
        <p>
          <strong>4.3 Bank Withdrawals and Rail Fees:</strong> Bank withdrawals require your Wallet PIN, your
          registered phone number, and a valid settlement bank account. Withdrawals are processed in Nigerian Naira
          through our licensed payment partner, Korapay Technologies Limited. The minimum NGN withdrawal is ₦
          {MIN_WITHDRAWAL_NGN} (or $1 USD equivalent), and a mandatory ₦{MIN_WALLET_RESERVE_NGN} minimum balance for
          the Paayh Platform Payment Rail and Maintenance Fee must remain in your wallet after every withdrawal—meaning
          NGN withdrawals begin at an available balance of ₦{MIN_BALANCE_TO_WITHDRAW_NGN}. A ₦{PAAYH_PLATFORM_FEE_NGN}{" "}
          (or $0.01 USD) Paayh transaction fee applies
          alongside applicable Korapay NUBAN transfer charges (currently ₦53.75 per payout, inclusive of 7.5% VAT), all
          shown in your wallet before confirmation.
        </p>
      </section>

      <section id="section5">
        <h2 className={styles.heading}>Section 5. Promoter Content, Highlights, and Bidding</h2>
        <p>
          <strong>5.1 Content Review and Placement:</strong> Submitting promotional content (including ads, sponsored
          posts, or highlights) is voluntary and requires payment of service fees at category floor rates or competitive
          bids. All content undergoes review before publication. Paayh reserves the right to reject, pause, or remove
          any content that violates law, platform safety standards, or community guidelines.
        </p>
        <p>
          <strong>5.2 Guaranteed Watch Time and Delivery:</strong> Paid content purchases verified human watch time
          and placement in front of matching Listeners. Higher bids receive priority placement alongside standard
          content. Paayh guarantees verified human attention delivery, not sales conversions, clicks, or business
          profit.
        </p>
        <p>
          <strong>5.3 Rollover and Gradual Audience Broadening:</strong> If paid content reaches the end of its
          scheduled duration with remaining undelivered attention units, the content automatically enters rollover and
          gradually broadens its audience criteria so your paid attention units are fulfilled. Completed content
          remains available for 72 hours for performance review or continuation.
        </p>
        <p>
          <strong>5.4 Highlights, Bookmark Reminders, and Pitch Requests:</strong> Promoters may publish timed
          Highlights lasting from 1 to 90 days and may send at most one plain text reminder every 24 hours to members
          who bookmarked an active campaign. Active bookmarked campaigns may also reappear gently in saving
          members&apos; feeds up to once every 24 hours (spaced evenly across each member&apos;s saved list) at no
          additional cost to the Promoter, so bookmarks remain active instead of becoming a forgotten graveyard. When a
          member taps Pitch on an active bookmarked campaign, the request appears under Pitch request in the
          Promoter&apos;s campaign panel along with an awaiting reply count. Promoters see only the member&apos;s public
          display name, handle, and monetization badge (never email addresses or phone numbers) and may send at most one
          plain text pitch of up to 500 characters per member for the lifetime of that campaign. Once sent, a pitch
          cannot be unsent, edited, deleted, or sent again, and the member receives a notification titled You have been
          pitched. Any starter pitch suggestion shown in the composer is optional guidance meant to help Promoters
          write clearer offers and remind interested viewers to use the ad&apos;s existing WhatsApp, Call, or main
          action button. Bookmark reminders and Pitch requests are provided simply to create helpful value and
          opportunity between Promoters and interested viewers; all member interest, responses, clicks, and purchases
          remain strictly voluntary, and Paayh does not promise or guarantee any user action or conversion. Links,
          external website addresses, email addresses, phone numbers, emojis, scripts, deceptive language, and any
          abusive, offensive, profane, harassing, or threatening words are strictly forbidden in bookmark reminders and
          pitch messages. As detailed in Section 6.4, Paayh may immediately remove violating content and impose a
          temporary suspension or permanent ban from sending reminders, sending pitches, or using bookmarks.
        </p>
        <p>
          <strong>5.5 Artificial Intelligence Content Disclosure:</strong> Promoters who publish synthetic,
          manipulated, or artificially generated media must accurately disclose it using the platform&apos;s artificial
          intelligence content label during campaign creation.
        </p>
        <p>
          <strong>5.6 Non Refundable Consumed Fees:</strong> Service fees for delivered attention units, active
          placements, and completed highlights are final and non refundable.
        </p>
      </section>
    </>
  );
}
