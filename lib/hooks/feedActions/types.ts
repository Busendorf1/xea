import type React from "react";
import type { Ad } from "@/components/ui/AdCard";
import type { ViewerProfileState } from "../useViewerProfile";
import type { KinematicVector } from "@/lib/security/kinematicsEvaluator";

export type EarnOutcomeCode =
  | "POH_RETRY"
  | "FRAUD_INTERCEPTED"
  | "ALREADY_EARNED"
  | "FREQUENCY_CAP_REACHED"
  | "CAMPAIGN_COMPLETED"
  | "RETARGET_COOLDOWN"
  | "SLOTS_RESERVED"
  | "TOKEN_REPLAYED"
  | "RATE_PACING"
  | "SELF_EARN_FORBIDDEN"
  | "MUTUAL_AD_NOT_EARNABLE"
  | "DWELL_TOO_SHORT"
  | "COOLDOWN_ACTIVE"
  | "USER_SUSPENDED"
  | "POLL_REQUIRED"
  | "MONETIZATION_REQUIRED"
  | "VIEW_START_REQUIRED"
  | "INVALID_VIEW_TOKEN"
  | "INVALID_TOKEN"
  | "TOKEN_EXPIRED"
  | "FORBIDDEN"
  | "ERROR";

export interface EarnOutcome {
  ok: boolean;
  code?: EarnOutcomeCode;
  message?: string;
  retryAttempt?: number;
  maxRetries?: number;
}

export interface InteractionData {
  telemetry?: KinematicVector[];
  turnstileToken?: string;
  bonusSeconds?: number;
  focusDurationSeconds?: number;
  viewStartedAt?: number;
  viewToken?: string;
  onEarnOutcome?: (outcome: EarnOutcome) => void;
}

export interface UseFeedActionsProps {
  userEmail: string;
  viewerProfile: ViewerProfileState | null;
  setViewerProfile?: React.Dispatch<React.SetStateAction<ViewerProfileState | null>>;
  updateBalance: (delta: number) => void;
  incrementClicks?: (delta?: number) => void;
  addMutual: (targetEmail: string) => void;
  suspendAccount: (hours?: number) => void;
  onEarnSuccess?: (earnedAmount?: number, newBalance?: number, newClicks?: number) => void;
  onMutualSuccess?: () => void;
  onAdInteracted?: (ad: Ad, kind: "seen" | "earn" | "mutual") => void;
}

export type ViewerProfileWithMonetization = ViewerProfileState & {
  email?: string | null;
  has_cancelled_monetization?: boolean | string | null;
  monetization_disabled?: boolean | null;
  is_career?: boolean | null;
  is_affiliate?: boolean | null;
  affiliate_role?: string | null;
};

export type PersistMonotonicMonetizeCacheFn = (
  clicksCount: number,
  isMonetized: boolean,
  atwTier?: string,
  forceDisabled?: boolean
) => void;
