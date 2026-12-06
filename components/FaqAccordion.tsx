"use client";

import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import styles from "@/app/faq/page.module.css";

export interface FaqItem {
  question: string;
  answer: string;
}

export const faqs: FaqItem[] = [
  {
    question:
      "What problem does this solve that traditional ad platforms cannot?",
    answer:
      "Major social feeds and search ad networks charge for hurried impressions that people skip in half a second while bots waste spend. People act when they take time to hear your offer. Here, you get 16 to 32 seconds of guaranteed human watch time in front of Listeners who chose your category themselves.",
  },
  {
    question: "Do you guarantee sales, or what does a Promoter get?",
    answer:
      "You get 16 to 32 seconds of guaranteed human watch time, visibility, and exposure in front of Listeners who chose your category. Every part of our engineering and delivery is built to turn that attention reach into measurable, predictable sales while giving you clear signal to refine your offer and scale.",
  },
  {
    question: "How do I know bots or fraud farms are not wasting my budget?",
    answer:
      "Every view requires Proof of Human touch verification backed by velocity and kinematic anti bot checks. Your campaign dashboard displays a live Fraud Intercepted record showing automated bot bursts and fraud farm attempts blocked before counting against your budget.",
  },
  {
    question: "Why are ads not a burden for Listeners?",
    answer:
      "You pick the exact categories you want to explore, so fashion fans see fashion and fitness fans see gym offers. Combined with real rewards that turn your focus into extra spending power, ads feel like relevant discovery instead of interruptions.",
  },
  {
    question:
      "Can I post both Ads and Highlights, and how long do Highlights run?",
    answer:
      "Yes. Publish standard Adverts, Highlights, or both. Highlights rotate in the Highlights rail for 1 to 90 days with optional scheduled start and end times, expiring automatically when complete.",
  },
  {
    question: "How does bidding for attention work?",
    answer:
      "Promoters start affordably at category floor rates or bid higher to move faster in the queue. Higher bids pay proportionally higher attention rewards straight to Listeners who complete the focus countdown and tap Earn+.",
  },
  {
    question: "How do I become monetized as a Listener?",
    answer:
      "Monetization is completely free with zero subscription fees. Accumulate at least 500 verified interactions (Seen or Mutual) or meet authorized criteria to start earning attention rewards.",
  },
  {
    question: "How does ad viewing and impression tracking work?",
    answer:
      "Viewing an ad card or tapping Seen, Earn+, or Mutual+ records one verified human impression and clears that ad from your active feed so Promoters never pay for noisy repeats.",
  },
  {
    question: "Do I have to claim rewards or buy anything from Promoters?",
    answer:
      "No. Claiming rewards and buying from Promoters are 100% voluntary. Browse freely without claiming rewards, with zero pressure to click or buy.",
  },
  {
    question: "Can I cancel or opt out of monetization?",
    answer:
      "Yes, opt out anytime in Monetization settings. Your feed stays open for browsing, your wallet balance stays safe for withdrawal, and your account will never remonetize automatically at 500 views. Reapply anytime in settings (resets clicks to 0, tier to ATW1, and score to 0.1000).",
  },
  {
    question: "What is the Earn+ button and how are rewards calculated?",
    answer:
      "Monetized Listeners earn between 51% and 85% of the campaign impression rate (with Paayh taking as little as a 15% charge on the value we create / booked for) across two 16 second timers:\n\n1. First Countdown (51% Baseline): Complete the initial 16 second human verification countdown to unlock action buttons and secure 51%.\n\n2. Second Countdown (Up to 85% Max): A second 16 second timer counts down beside Earn+. Tap early for a prorated share between 51% and 85%, or let it reach 0s (32 seconds total focus) for the full 85% share.",
  },
  {
    question:
      "What happens to inactive, banned, deactivated, or deleted accounts?",
    answer:
      "Thirty consecutive days with zero engagement resets monetization status and click progress to zero while leaving your wallet balance untouched. Sixty consecutive days with zero login or activity permanently deactivates the account and forfeits any remaining balance to Paayh under the Paayh Platform Payment Rail & Maintenance Fee.\n\nIf your account is permanently banned for violations, or if you voluntarily delete or deactivate your account in settings, deletion is irreversible with zero silent reactivation: profile data, media, and social graphs are purged, and any unredeemed wallet balance not withdrawn beforehand is forfeited to Paayh under the Paayh Platform Payment Rail & Maintenance Fee to cover payment rail costs and platform infrastructure (withdraw eligible funds from ₦100 or $1 USD first). Settled financial ledgers are pseudonymised for 5 years strictly for Nigerian AML audit compliance.",
  },
  {
    question:
      "When can I withdraw earnings, and what security checks and fees apply?",
    answer:
      "Withdraw anytime once your balance reaches ₦100 (or $1 USD equivalent) using your mandatory 4 digit Wallet PIN (5 wrong tries trigger a 45 minute lock) and registered profile phone number.\n\nA ₦100 or $1 Platform Payment Rail & Maintenance Fee applies where noted in policy terms, alongside statutory Korapay (Kora) NUBAN transfer fees: ₦15.00 (up to ₦5,000), ₦25.00 (₦5,001 to ₦50,000), and ₦35.00 (above ₦50,000).",
  },
  {
    question: "Why should I withdraw promptly and how do ATW tiers work?",
    answer:
      "Paayh is an attention exchange, not a bank, so withdraw promptly once you hit ₦100 (or $1 USD). Attention Worth Tiers scale from ATW1 (₦30,000 cap) up to ATW14 (₦420,000 max cap, rising ₦30,000 per level) via verified interactions (500 per level) and 1 to 5 star Promoter ratings. Any balance above your cap is forfeited until you withdraw.",
  },
  {
    question: "Can I get a refund on advertising campaigns?",
    answer:
      "No. Under Nigerian Anti Money Laundering regulations (Money Laundering Prevention and Prohibition Act 2022), all campaign and Highlight payments are consumable infrastructure fees and strictly non refundable. Start affordably from 100 verified attentions and scale at your pace.",
  },
  {
    question: "How does the Followers, Invites & Agent program work?",
    answer:
      "It is a voluntary single tier direct referral system. Once someone you directly invite unlocks monetization and earns positive campaign credits, you earn 1% of their direct campaign earnings (or 2% if they also activate Agent status, marked with *). Zero multi level or downline commissions apply, and you can Unfollow or Opt Out anytime.",
  },
  {
    question: "How old do I have to be to use Paayh?",
    answer:
      "You must be at least 18 years old to create an account and use Paayh.",
  },
  {
    question: "How do the 3 dot ad reporting and blocking controls work?",
    answer:
      "Every ad card has a 3 dot menu (...) with Block & report Ad, Block & report Advertiser, and Don't show this Ad again. Selecting any option immediately clears the ad or Promoter from your feed, and our compliance team acts on reports within 24 hours.",
  },
  {
    question: "Are Apple Inc. or Google LLC affiliated with Paayh rewards?",
    answer:
      "No. Neither Apple Inc. nor Google LLC (Alphabet Inc.) sponsors, endorses, or administers any rewards, promotions, campaigns, or payouts on Paayh.",
  },
  {
    question: "Does Paayh track me across other apps or websites?",
    answer:
      "No. We never track you across external apps or websites or sell data to brokers. Targeting is strictly first party using your chosen interests, demographic preferences, and coarse location.",
  },
  {
    question: "Can advertisers pay users to download apps or write reviews?",
    answer:
      "No. Campaigns that incentivize third party app downloads, app store ratings, or reviews are strictly banned, rejected without refund, and result in account termination.",
  },
  {
    question: "Is location required to use Paayh?",
    answer:
      "Location is optional for settings, but verified geographic location is required to receive localized feed campaigns and qualify for regional payouts.",
  },
  {
    question:
      "Where can I read the full privacy, terms, and advertising rules?",
    answer:
      "Review our Terms of Service at /terms, Privacy Policy at /privacy, and Advertising Guidelines at /advertiser-guidelines.",
  },
  {
    question:
      "How do Bookmarks, 8-hour click caps, and spaced retargeting work?",
    answer:
      "Bookmarks are enabled by default for all ad categories (advertisers can uncheck this during Create Ad) so high-intent buyers can save offers and receive 1 free 180-character reminder from the advertiser every 24 hours.\n\nTo prevent view farming, ads inside the Bookmarks section never display Earn+, Seen, Mutual+, or verification records and never record view impressions, only interactive polls and unique CTA/contact button clicks are active.\n\nAcross the platform, unique CTA clicks per button channel and seen impressions are capped at 2 per 8-hour window by default.",
  },
];

export default function FaqAccordion({
  faqs: items = faqs,
}: {
  faqs?: FaqItem[];
}) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  const toggle = (index: number) => {
    setOpenIndex((prev) => (prev === index ? null : index));
  };

  return (
    <div className={styles.faqList}>
      {items.map((item, index) => (
        <div key={index} className={styles.faqItem}>
          <button className={styles.question} onClick={() => toggle(index)}>
            {item.question}
            <span className={styles.icon}>
              {openIndex === index ? "−" : "+"}
            </span>
          </button>
          <AnimatePresence initial={false}>
            {openIndex === index && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.3 }}
                className={styles.answer}
              >
                {item.answer}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      ))}
    </div>
  );
}
