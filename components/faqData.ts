import { MIN_WITHDRAWAL_NGN, PAAYH_PLATFORM_FEE_NGN } from "@/lib/utils/currency";

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

export interface FaqItem {
  question: string;
  answer: string;
}

export const faqs: FaqItem[] = [
  {
    question:
      "What problem does this solve that traditional ad platforms cannot?",
    answer:
      "Major social feeds and search ad networks charge for hurried impressions that people skip in half a second while bots waste spend. People act when they take time to hear your offer. Here, you get 20 to 40 seconds of guaranteed human watch time in front of Listeners who chose your category themselves.",
  },
  {
    question: "Do you guarantee sales, or what does a Promoter get?",
    answer:
      "You get 20 to 40 seconds of guaranteed human watch time, visibility, and exposure in front of Listeners who chose your category. Every part of our engineering and delivery is built to turn that attention reach into measurable, predictable sales while giving you clear signal to refine your offer and scale.",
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
      "Monetized Listeners earn between 49.2% and 82% of the campaign impression rate (with Paayh taking as little as an 18% charge on the value we create / booked for) across two 20 second timers:\n\n1. First Countdown (49.2% Baseline): Complete the initial 20 second human verification countdown to unlock action buttons and secure 49.2%.\n\n2. Second Countdown (Up to 82% Max): A second 20 second timer counts down beside Earn+. Tap early for a prorated share between 49.2% and 82%, or let it reach 0s (40 seconds total focus) for the full 82% share.",
  },
  {
    question:
      "What happens to inactive, banned, deactivated, or deleted accounts?",
    answer:
      `Thirty consecutive days with zero engagement resets monetization status and click progress to zero while leaving your wallet balance untouched. Sixty consecutive days with zero login or activity permanently deactivates the account and forfeits any remaining balance to Paayh under the Paayh Platform Payment Rail & Maintenance Fee.\n\nALL deactivation and deletion (voluntary self-deletion, 60-day dormant deactivation, admin deletion, and permanent bans) is immediate and irreversible with NO recovery trash or 30-day restore window: active profile data, media, and social graphs are permanently purged, and any unredeemed wallet balance not withdrawn beforehand is forfeited to Paayh under the Paayh Platform Payment Rail & Maintenance Fee (accounts holding ₦10,000 or more cannot self-delete with forfeiture and must withdraw funds first; eligible NGN withdrawals start at ₦${MIN_BALANCE_TO_WITHDRAW_NGN} available balance, i.e., ₦${MIN_WITHDRAWAL_NGN} minimum withdrawal plus the ₦${MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail & Maintenance Fee minimum balance, or $1 USD equivalent). Settled financial ledgers are pseudonymised with keyed HMAC-SHA-256 for 5 years strictly for Nigerian AML audit compliance.`,
  },
  {
    question:
      "When can I withdraw earnings, and what security checks and fees apply?",
    answer:
      `Withdraw anytime once your available balance reaches ₦${MIN_BALANCE_TO_WITHDRAW_NGN} (₦${MIN_WITHDRAWAL_NGN} minimum withdrawal plus the ₦${MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail & Maintenance Fee minimum balance) or $1 USD equivalent, using your mandatory 4 digit Wallet PIN (5 wrong tries trigger a 45 minute lock) and registered profile phone number.\n\nA ₦${PAAYH_PLATFORM_FEE_NGN} (or $0.01 USD) Paayh transaction fee applies alongside Kora NUBAN transfer charges (currently ₦53.75 per payout, inclusive of 7.5% VAT). At least ₦${MIN_WALLET_RESERVE_NGN} must remain in your wallet after every withdrawal.`,
  },
  {
    question: "Why should I withdraw promptly and how do ATW tiers work?",
    answer:
      `Paayh is an attention exchange, not a bank, so withdraw promptly once your available balance reaches ₦${MIN_BALANCE_TO_WITHDRAW_NGN} (₦${MIN_WITHDRAWAL_NGN} minimum withdrawal plus the ₦${MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail & Maintenance Fee minimum balance) or $1 USD. Attention Worth Tiers scale from ATW1 (₦30,000 cap) up to ATW14 (₦420,000 max cap, rising ₦30,000 per level) via verified interactions (500 per level) and 1 to 5 star Promoter ratings. Any balance above your cap is forfeited until you withdraw.`,
  },
  {
    question: "Can I get a refund on advertising campaigns?",
    answer:
      "No. Under Nigerian Anti Money Laundering regulations (Money Laundering Prevention and Prohibition Act 2022), all campaign and Highlight payments are consumable infrastructure fees and strictly non refundable. Start affordably from 100 verified attentions and scale at your pace.",
  },
  {
    question: "How does the Followers, Invites & Agent program work?",
    answer:
      "It is a voluntary single tier direct referral system. Once someone you directly invite unlocks monetization and earns positive campaign credits, a direct commission is deducted from the earner's share and credited to their direct referrer: 1% if the earner is not an Agent, or 2% if the earner is a registered Agent (marked with *). Zero multi level or downline commissions apply, and you can Unfollow or Opt Out anytime. The separate Affiliate Program remains 1.8% where applicable.",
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
      "Bookmarks are enabled by default for all ad categories (advertisers can uncheck this during Create Ad) so high-intent buyers can save offers and receive 1 free 180-character reminder from the advertiser every 24 hours.\n\nSo bookmarks do not turn into a graveyard, each active saved ad may also reappear gently as a compact, dismissible reminder strip in your feed up to once every 24 hours, spaced evenly across your saved list, giving advertisers extra exposure at no extra cost.\n\nTo prevent view farming, ads inside the Bookmarks section never display Earn+, Seen, Mutual+, or verification records and never record view impressions, only interactive polls and unique CTA/contact button clicks are active.\n\nAcross the platform, unique CTA clicks per button channel and seen impressions are capped at 2 per 8-hour window by default.",
  },
  {
    question: "How do Pitch and Pitch requests work?",
    answer:
      "Pitch is available only on active bookmarked ads. When a buyer taps Pitch, the request shows up under Pitch request in the advertiser's campaign panel (with an awaiting reply indicator when requests are still pending).\n\nFor privacy, advertisers only see the buyer's public display name, handle, and monetization badge. Email addresses and phone numbers are never shared.\n\nAdvertisers can send one plain text pitch of up to 500 characters per buyer for the lifetime of that ad. Links, website addresses, email addresses, phone numbers, emojis, and scripts are blocked. Once sent, a pitch cannot be unsent or sent again, and the buyer is immediately notified with \"You have been pitched\". An optional starter pitch is provided to help advertisers write a clear offer and invite buyers to use the ad's existing WhatsApp, Call, or main action button.\n\nPaayh built Pitch and Bookmarks as a practical way to create value between interested buyers and advertisers, but every user's intent and response is strictly voluntary. Paayh does not promise or guarantee clicks, replies, messages, or purchases.",
  },
];
