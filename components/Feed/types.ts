import type { Ad } from "../ui/AdCard";
import type { InitialProfileInput } from "@/lib/hooks/useViewerProfile";

export interface AdvertiserProfileEntry {
  business_name?: string;
  firstName?: string;
  lastName?: string;
  profileImage?: string;
  username?: string;
  bio?: string;
  location?: string;
  country?: string;
  monetized?: boolean;
  created_at?: string;
  gender?: string;
  is_career?: boolean;
  is_affiliate?: boolean;
  affiliate_role?: string | null;
  isExemptFromBarriersAndInactivity?: boolean;
}

export type AdvertiserProfileMap = Record<string, AdvertiserProfileEntry>;

export interface FeedProps {
  userEmail: string;
  initialProfile?: InitialProfileInput;
  initialAds?: Ad[];
  initialProfiles?: Record<string, any>;
  initialHighlights?: any[];
  initialHighlightProfiles?: Record<string, any>;
  initialSharedAdId?: string | null;
  initialSharedAdUnavailable?: boolean;
  initialSharedAd?: Ad | null;
  initialSharedAdProfiles?: Record<string, any>;
  onEarnSuccess?: (earnedAmount?: number, newBalance?: number, newClicks?: number) => void;
  onMutualSuccess?: () => void;
}
