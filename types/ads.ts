export interface Ad {
  id: string;
  user_email?: string;
  publisher_key?: string;
  is_own_ad?: boolean;
  is_platform_post?: boolean;
  is_mutual?: boolean;
  is_mutual_target?: boolean;
  ad_content: string;
  ad_media: string | null;
  hls_url?: string | null;
  ad_type?: string;

  // CTAs & Product details
  product_name?: string | null;
  product_price?: number | null;
  product_cta_type?: string | null;
  product_cta_link?: string | null;
  action_phone?: string | null;
  action_whatsapp?: string | null;
  action_email?: string | null;
  action_website?: string | null;
  action_ios?: string | null;
  action_android?: string | null;
  action_watch_now?: string | null;
  ad_action_buttons?: string[];

  // Mutuals & Bidding
  display_mutual_button?: boolean | null;
  allow_bookmark?: boolean | null;
  mutual_targets?: string[] | null;
  mutual_adds_count?: number | null;
  cost_per_impression?: number | null;

  // Frequency & Pacing
  user_frequency_cap?: number;
  daily_impression_cap?: number;
  daily_impression_count?: number;
  last_reset_date?: string | null;
  rollover_balance?: number | null;
  campaign_days?: number;
  impressions?: number;
  impression_count?: number | null;
  view_count?: number | null;
  completed_at?: string | null;
  approved_at?: string | null;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
  is_rollover?: boolean | null;
  rollover_started_at?: string | null;
  broadening_stage?: number | null;

  // Targeting fields
  interest?: string[] | string | null;
  industry?: string[] | string | null;
  behavior?: string[] | string | null;
  lifestyle?: string[] | string | null;
  personality?: string[] | string | null;
  country?: string | null;
  state?: string | null;
  gender?: string | null;
  employment_status?: string | null;
  age_range?: string[] | string | null;
  province?: string | null;
  targeting_all?: boolean;

  // Interactive Poll CTA
  poll_question?: string | null;
  poll_options?: string[] | null;
  poll_vote_counts?: number[] | null;
  poll_total_votes?: number | null;
  user_poll_vote?: number | null;
  clicks_poll?: number | null;

  // Verification & Timestamps
  verification_token?: string;
  served_at?: number;
  created_at?: string | null;
  is_highlight?: boolean;
  title?: string;
  is_admin_post?: boolean;
  post_style?: "standard" | "plain" | "branded" | string | null;
  custom_brand_name?: string | null;
  custom_logo_url?: string | null;
  custom_sponsor_name?: string;
  custom_sponsor_handle?: string;
  custom_sponsor_logo?: string;
  is_ai_content?: boolean;
}

export interface AdvertiserProfile {
  publisher_key?: string;
  email?: string;
  business_name?: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  profileImage?: string;
  gender?: string | null;
  bio?: string;
  location?: string;
  country?: string;
  created_at?: string;
  monetized?: boolean;
  is_career?: boolean;
  is_affiliate?: boolean;
  affiliate_role?: string | null;
  isExemptFromBarriersAndInactivity?: boolean;
}

export interface ViewerProfile {
  balance: number;
  mutual_count: number;
  mutuals: string[];
  monetized: boolean;
  suspended_until?: string | null;
}

export type InteractionType = "seen" | "earn" | "mutual" | "action-click";

export interface FeedInteractionJob {
  adId: string;
  email: string;
  type: InteractionType;
  clickType?: string;
  servedAt?: number;
}

export interface FeedApiResponse {
  ads: Ad[];
  profiles: Record<string, AdvertiserProfile>;
  error?: string;
}
