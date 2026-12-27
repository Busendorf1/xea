export interface ViewerProfileState {
  email?: string | null;
  balance: number;
  monetization_clicks: number;
  mutual_count: number;
  mutuals: string[];
  monetized: boolean;
  has_cancelled_monetization?: boolean;
  monetization_disabled?: boolean;
  is_career?: boolean;
  is_affiliate?: boolean;
  affiliate_role?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  country?: string | null;
}

export interface InitialProfileInput {
  email?: string | null;
  balance?: number | string | null;
  monetization_clicks?: number | null;
  mutual_count?: number | null;
  mutuals?: string[] | null;
  monetized?: boolean | string | null;
  has_cancelled_monetization?: boolean | string | null;
  is_career?: boolean | null;
  is_affiliate?: boolean | null;
  affiliate_role?: string | null;
  monetized_until?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  country?: string | null;
}

export interface UserDatabaseRow {
  email?: string | null;
  balance?: number | string | null;
  monetization_clicks?: number | string | null;
  mutual_count?: number | string | null;
  monetized?: boolean | string | null;
  has_cancelled_monetization?: boolean | string | null;
  is_career?: boolean | null;
  is_affiliate?: boolean | null;
  affiliate_role?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  mutuals?: string[] | null;
}

export interface LiveBalanceSyncEventDetail {
  newBalance?: number;
  clicks?: number;
}

export interface MonetizationStatusChangedEventDetail {
  isMonetized?: boolean;
  hasCancelled?: boolean;
  monetizationDisabled?: boolean;
  monetization_disabled?: boolean;
  clicksCount?: number;
  monetized?: boolean | string | null;
}
