import type { FlowNode } from './flowTypes';

export const promoterFlowNodes: Record<string, FlowNode> = {
  // ==========================================
  // TRACK B: PROMOTER TRACK ("PROMOTE MY BUSINESS")
  // ==========================================

  // P1. Solving what traditional social & search ad platforms cannot
  promoter_p1: {
    id: 'promoter_p1',
    aiMessage:
      'Traditional social feeds and search ad networks charge you for half second skips where people tune out. People act when they take time to hear your offer. Here, you become a Promoter who gets guaranteed human watch time from Listeners who chose your category themselves.',
    referralLink: {
      label: 'Read Advertiser Guidelines',
      url: '/advertiser-guidelines',
    },
    choices: [
      {
        id: 'c_p1_next',
        text: 'Will my campaign convert?',
        nextNodeId: 'promoter_p2',
      },
      {
        id: 'c_p1_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p1_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P2. Will my campaign convert? (Offer vs Creative clarity)
  promoter_p2: {
    id: 'promoter_p2',
    aiMessage:
      'All our effort and engineering goes toward generating measurable and predictable sales per attention reach. You get guaranteed human watch time and genuine exposure so you can scale offers that convert.',
    referralLink: {
      label: 'Read Creative Best Practices in Guidelines',
      url: '/advertiser-guidelines',
    },
    choices: [
      {
        id: 'c_p2_next',
        text: 'If listeners earn rewards, will they really pay attention?',
        nextNodeId: 'promoter_p3_attention',
      },
      {
        id: 'c_p2_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p2_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P3. Self-Chosen Interests (Zero Burden)
  promoter_p3_attention: {
    id: 'promoter_p3_attention',
    aiMessage:
      'Yes, because your ad never interrupts uninterested scrollers. Listeners pick their own topics: fashion lovers see fashion, fitness fans see gym offers. Rewarding their focus retains calm attention for 20 to 40 seconds so your message truly lands.',
    referralLink: {
      label: 'Read Creative Guidelines and Attention Insights',
      url: '/advertiser-guidelines',
    },
    choices: [
      {
        id: 'c_p3_next',
        text: 'Can listeners who earn here afford to buy my products?',
        nextNodeId: 'promoter_p4_afford',
      },
      {
        id: 'c_p3_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p3_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P4. Purchasing Power Question
  promoter_p4_afford: {
    id: 'promoter_p4_afford',
    aiMessage:
      'Yes. Listeners are everyday buyers, workers, and students. Plus, earning attention rewards builds real spending power in their wallet, making it easy for them to take action when your offer resonates.',
    referralLink: {
      label: 'Read Audience Insights and FAQs',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_p4_next',
        text: 'Why does this work better than traditional social ads?',
        nextNodeId: 'promoter_p5_roi',
      },
      {
        id: 'c_p4_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p4_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P5. Solving the Traditional Skip & Noise Problem
  promoter_p5_roi: {
    id: 'promoter_p5_roi',
    aiMessage:
      'Major social and search ad platforms charge for hurried scrolls people resent. Here, Listeners opt into your niche and stay for guaranteed watch time alongside your direct WhatsApp or web links, turning clarity into real inquiries.',
    referralLink: {
      label: 'Read About Our Attention Model',
      url: '/about',
    },
    choices: [
      {
        id: 'c_p5_next',
        text: 'Can I retarget past viewers?',
        nextNodeId: 'promoter_p5_retarget',
      },
      {
        id: 'c_p5_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p5_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P5a. Saved Audience & Retargeting
  promoter_p5_retarget: {
    id: 'promoter_p5_retarget',
    aiMessage:
      'Yes. When your campaign ends, you never start from scratch. You can bring back the exact people who viewed, clicked, saved, or interacted with your ad, or skip those who already bought, so every new offer reaches warmer interest.',
    referralLink: {
      label: 'Read Targeting and Rollover Rules',
      url: '/advertiser-guidelines',
    },
    choices: [
      {
        id: 'c_p5_retarget_next',
        text: 'How are repeat views protected?',
        nextNodeId: 'promoter_p5_cohort',
      },
      {
        id: 'c_p5_retarget_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p5_retarget_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P5b. Retarget Cohort Slot Protection
  promoter_p5_cohort: {
    id: 'promoter_p5_cohort',
    aiMessage:
      'When you want the same buyers to see your offer more than once, we hold their spot for you so new viewers do not take it. Your message stays in front of them until they get the full story.',
    referralLink: {
      label: 'Read Targeting and Rollover Rules',
      url: '/advertiser-guidelines',
    },
    choices: [
      {
        id: 'c_p5_cohort_next',
        text: 'Bookmarks, Pitch and Polls?',
        nextNodeId: 'promoter_p5_bookmarks_pitch',
      },
      {
        id: 'c_p5_cohort_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p5_cohort_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P5c. Bookmarks, Pitch & Polls
  promoter_p5_bookmarks_pitch: {
    id: 'promoter_p5_bookmarks_pitch',
    aiMessage:
      'Interested buyers can bookmark your offer and get free reminders so they do not forget you. They can ask for a direct pitch right inside the app without sharing personal details, while polls help you hear what they actually want.',
    referralLink: {
      label: 'How Bookmarks and Pitch Work',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_p5_bp_next',
        text: 'Are bots blocked?',
        nextNodeId: 'promoter_p6_bot',
      },
      {
        id: 'c_p5_bp_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p5_bp_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P6. Bot & Fraud Farm Interception Record
  promoter_p6_bot: {
    id: 'promoter_p6_bot',
    aiMessage:
      'Your campaign dashboard tracks a live Fraud Intercepted record showing automated bot bursts and fraud farm attempts blocked before touching your spend. You see proof of real human protection on every campaign.',
    referralLink: {
      label: 'Read Anti Fraud and Quality Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_p6_next',
        text: 'Why location by GPS?',
        nextNodeId: 'promoter_p7_gps',
      },
      {
        id: 'c_p6_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p6_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P7. Why location by GPS?
  promoter_p7_gps: {
    id: 'promoter_p7_gps',
    aiMessage:
      'Listeners verify their GPS location during onboarding. Your campaign reaches real people physically in your chosen city or state so your budget never leaks outside your market.',
    referralLink: {
      label: 'Read Location Privacy Policy',
      url: '/privacy',
    },
    choices: [
      {
        id: 'c_p7_next',
        text: 'What is the minimum budget needed to start a campaign?',
        nextNodeId: 'promoter_p8_budget',
      },
      {
        id: 'c_p7_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p7_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P8. Affordable Rate & Scale at Your Pace
  promoter_p8_budget: {
    id: 'promoter_p8_budget',
    aiMessage:
      'Start affordably with as few as 100 verified attentions for ₦3,500. Watch how your offer and creative land, then scale at your own pace.',
    referralLink: {
      label: 'Read Campaign Funding Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_p8_next',
        text: 'How are contents reviewed and approved?',
        nextNodeId: 'promoter_p9_approval',
      },
      {
        id: 'c_p8_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p8_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P9. How are contents reviewed and approved?
  promoter_p9_approval: {
    id: 'promoter_p9_approval',
    aiMessage:
      'Creatives are reviewed against our advertising guidelines before going live. Once approved, your campaign runs immediately while Listeners keep 3 dot reporting controls for community safety.',
    referralLink: {
      label: 'Read Prohibited Content in Advertiser Guidelines',
      url: '/advertiser-guidelines',
    },
    choices: [
      {
        id: 'c_p9_next',
        text: 'What makes this fairer for my business?',
        nextNodeId: 'promoter_p10_fairer',
      },
      {
        id: 'c_p9_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p9_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P10. What makes this fairer for your business?
  promoter_p10_fairer: {
    id: 'promoter_p10_fairer',
    aiMessage:
      'Instead of paying for skipped impressions and bot waste, you pay for guaranteed watch time in front of interested humans, while Listeners earn up to 82% of the impression rate. Both sides win.',
    referralLink: {
      label: 'Read Platform Mission on About Page',
      url: '/about',
    },
    choices: [
      {
        id: 'c_p10_next',
        text: 'Why is this built strictly for humans?',
        nextNodeId: 'promoter_p11_human',
      },
      {
        id: 'c_p10_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p10_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P11. Why is this built strictly for humans?
  promoter_p11_human: {
    id: 'promoter_p11_human',
    aiMessage:
      'Your business grows from real people, because bots never hear an offer or buy a product. Every verification layer keeps automated traffic out so your message reaches genuine humans.',
    referralLink: {
      label: 'Read Anti Bot Policy in Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_p11_next',
        text: 'How does Proof of Human protect my budget?',
        nextNodeId: 'promoter_p11_poh',
      },
      {
        id: 'c_p11_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p11_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P11-POH. How does Proof of Human protect my budget?
  promoter_p11_poh: {
    id: 'promoter_p11_poh',
    aiMessage:
      'Every view requires physical touch verification after the watch time countdown. Suspicious bot bursts and fraud farms are blocked automatically and logged in your Fraud Intercepted counter.',
    referralLink: {
      label: 'Review Platform Verification in Terms',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_p11_poh_next',
        text: 'Can I be both a listener and a promoter?',
        nextNodeId: 'promoter_p12_both',
      },
      {
        id: 'c_p11_poh_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p11_poh_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P12. Can I be both a listener and a promoter?
  promoter_p12_both: {
    id: 'promoter_p12_both',
    aiMessage:
      'Yes. Run campaigns for your business with guaranteed watch time and explore other offers as a Listener anytime.',
    referralLink: {
      label: 'Read Promoter FAQs',
      url: '/faq',
    },
    choices: [
      {
        id: 'c_p12_next',
        text: 'How do I get started right now?',
        nextNodeId: 'promoter_p13_start',
      },
      {
        id: 'c_p12_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p12_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
    ],
  },

  // P13. How do I get started right now?
  promoter_p13_start: {
    id: 'promoter_p13_start',
    aiMessage:
      'Sign in with Google or Apple below to put your message in front of interested humans with guaranteed watch time and live fraud protection.',
    referralLink: {
      label: 'Review Campaign Terms of Service',
      url: '/terms',
    },
    choices: [
      {
        id: 'c_p13_google',
        text: 'Continue with Google',
        action: 'auth_google',
        href: '/auth/login?connection=google-oauth2',
      },
      {
        id: 'c_p13_apple',
        text: 'Continue with Apple',
        action: 'auth_apple',
        href: '/auth/login?connection=apple',
      },
      {
        id: 'c_p13_restart',
        text: 'Explore from start',
        nextNodeId: 'root',
      },
    ],
  },
};
