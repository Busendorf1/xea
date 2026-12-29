import type { FlowNode } from './flowTypes';
import { MIN_WITHDRAWAL_NGN, PAAYH_PLATFORM_FEE_NGN } from '@/lib/utils/currency';

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

export const listenerFlowNodes: Record<string, FlowNode> = {
  // ==========================================
  // 1. OPENING HOOK (AFTER "LET'S GO")
  // ==========================================
  root: {
    id: 'root',
    aiMessage:
      'Crowded social feeds and search ad networks force random ads onto people who scroll past in half a second. Here, you stay in control: Promoters get guaranteed human watch time, and Listeners pick the topics they care about and monetize their attention.',
    referralLink: {
      label: 'Read our Platform Terms of Service',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_root_works',
        text: 'How it works for you',
        nextNodeId: 'how_works_select',
      },
      {
        id: 'c_root_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_root_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // ==========================================
  // 2. THE FORK: HOW IT WORKS FOR YOU
  // ==========================================
  how_works_select: {
    id: 'how_works_select',
    aiMessage:
      'People act when they actually hear your offer, and your attention has real value. Do you want guaranteed watch time for your business, or do you want to explore topics you choose and earn rewards?',
    referralLink: {
      label: 'Review Platform Terms of Service',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_hw_promoter',
        text: 'Promote My Business',
        nextNodeId: 'promoter_p1',
      },
      {
        id: 'c_hw_listener',
        text: 'Discover & Earn Rewards',
        nextNodeId: 'listener_l1',
      },
      {
        id: 'c_hw_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_hw_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // ==========================================
  // TRACK A: LISTENER TRACK ("DISCOVER & EARN REWARDS")
  // ==========================================

  // L1. Attention Value & Self-Chosen Interests
  listener_l1: {
    id: 'listener_l1',
    aiMessage:
      'Brands compete for your focus online every day, yet traditional feeds interrupt you and keep all the value. Here, you pick only the categories you love and turn everyday attention into real rewards and spending power.',
    referralLink: {
      label: 'Read Earning Guidelines in our FAQs',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_l1_next',
        text: 'How do I get started?',
        nextNodeId: 'listener_l1_start',
      },
      {
        id: 'c_l1_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l1_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L1-Start. How do I get started?
  listener_l1_start: {
    id: 'listener_l1_start',
    aiMessage:
      'Pick the topics you want to see, like fashion or fitness, so ads never feel like noise. When the 20 second timer finishes, confirm you are human and tap Earn+ to credit your wallet immediately.',
    referralLink: {
      label: 'Read Earning Guidelines in our FAQs',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_l1_start_next',
        text: 'Why 20 second countdown?',
        nextNodeId: 'listener_l2',
      },
      {
        id: 'c_l1_start_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l1_start_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L2. Why 20 second countdown?
  listener_l2: {
    id: 'listener_l2',
    aiMessage:
      'It gives you real time to hear the offer instead of racing past it. That solves skipped ads for businesses and pays you fairly: 49.2% baseline at 20 seconds, scaling up to 82% if you stay through the second 20 second timer.',
    referralLink: {
      label: 'Review Interaction Standards in Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l2_next',
        text: 'How much can I expect to earn?',
        nextNodeId: 'listener_l3',
      },
      {
        id: 'c_l2_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l2_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L3. How much can I expect to earn?
  listener_l3: {
    id: 'listener_l3',
    aiMessage:
      'You earn 49.2% to 82% of the campaign attention rate depending on your verified focus time. When Promoters bid higher to reach your niche faster, you earn even more from each view. Over time, your focus becomes extra cash you can withdraw or spend on offers you actually want.',
    referralLink: {
      label: 'Read Payout Rules in Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l3_next',
        text: 'How do bookmarks and pitch work?',
        nextNodeId: 'listener_l3_discover',
      },
      {
        id: 'c_l3_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l3_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L3a. Discovering Offers, Bookmarks, Pinning, Reminders & Pitch
  listener_l3_discover: {
    id: 'listener_l3_discover',
    aiMessage:
      'As you discover offers in your chosen topics, you can bookmark the ones you like and pin your favorites to the top so they are easy to find later. You can get helpful reminders on saved offers and request a private pitch directly from the advertiser without sharing your email or phone number.',
    referralLink: {
      label: 'Read Bookmarks and Pitch FAQs',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_l3_discover_next',
        text: 'When can I withdraw my rewards?',
        nextNodeId: 'listener_l4',
      },
      {
        id: 'c_l3_discover_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l3_discover_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L4. How and when do I withdraw my earnings?
  listener_l4: {
    id: 'listener_l4',
    aiMessage:
      `Once your available balance reaches ₦${MIN_BALANCE_TO_WITHDRAW_NGN} (₦${MIN_WITHDRAWAL_NGN} minimum withdrawal plus the ₦${MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail and Maintenance Fee minimum balance) or $1 USD equivalent and stays below your ATW holding cap, tap Request Withdrawal. Enter your bank details, 4 digit Wallet PIN, and registered phone number.`,
    referralLink: {
      label: 'Read Banking Settlement FAQs',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_l4_next',
        text: 'Are there any withdrawal fees?',
        nextNodeId: 'listener_l5',
      },
      {
        id: 'c_l4_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l4_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L5. Are there any withdrawal fees?
  listener_l5: {
    id: 'listener_l5',
    aiMessage:
      `A ₦${PAAYH_PLATFORM_FEE_NGN} (or $0.01 USD) Paayh transaction fee applies alongside standard Kora NUBAN transfer charges (currently ₦53.75 per payout, inclusive of 7.5% VAT). At least ₦${MIN_WALLET_RESERVE_NGN} must remain in your wallet after every withdrawal.`,
    referralLink: {
      label: 'Read Financial Transparency Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l5_next',
        text: 'Why monetization?',
        nextNodeId: 'listener_l6',
      },
      {
        id: 'c_l5_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l5_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L6. Why monetization?
  listener_l6: {
    id: 'listener_l6',
    aiMessage:
      'Reaching 500 verified views unlocks full monetization. That milestone keeps our Listener community real and committed, so Promoters trust the attention they buy and your payouts stay protected.',
    referralLink: {
      label: 'Review Monetization Policy in Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l6_next',
        text: 'Why is this built strictly for humans?',
        nextNodeId: 'listener_l7',
      },
      {
        id: 'c_l6_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l6_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L7. Why is this built strictly for humans?
  listener_l7: {
    id: 'listener_l7',
    aiMessage:
      'Bots and fraud farms drain budgets on traditional ad networks without ever buying a thing. Every check blocks automated scripts so rewards go strictly to real humans like you.',
    referralLink: {
      label: 'Read Our Human First Charter on About Page',
      url: '/about',
    },
    choices: [
      {
        id: 'c_l7_next',
        text: 'How does Proof of Human work?',
        nextNodeId: 'listener_l7_poh',
      },
      {
        id: 'c_l7_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l7_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L7-POH. How does Proof of Human work?
  listener_l7_poh: {
    id: 'listener_l7_poh',
    aiMessage:
      'When the timer ends, one quick touch gesture verifies human presence before crediting your wallet. Bot bursts and click farms are intercepted and logged, keeping your rewards safe.',
    referralLink: {
      label: 'Review Interaction Standards in Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l7_poh_next',
        text: 'Can I be both a listener and a promoter?',
        nextNodeId: 'listener_l8',
      },
      {
        id: 'c_l7_poh_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l7_poh_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L8. Can I be both a listener and a promoter?
  listener_l8: {
    id: 'listener_l8',
    aiMessage:
      'Yes. Earn as a Listener and use your wallet balance anytime to promote your own business with guaranteed watch time.',
    referralLink: {
      label: 'Read Community Participation Rules',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l8_next',
        text: 'How do I get started right now?',
        nextNodeId: 'listener_l9',
      },
      {
        id: 'c_l8_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l8_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // L9. How do I get started right now?
  listener_l9: {
    id: 'listener_l9',
    aiMessage:
      'Sign in with Google or Apple below, choose the topics you care about, and start turning your attention into real rewards.',
    referralLink: {
      label: 'Review Registration Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_l9_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_l9_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
      {
        id: 'c_l9_restart',
        text: 'Explore from start',
        nextNodeId: 'root',
      },
    ],
  },
};
