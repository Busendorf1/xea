import React from "react";
import {
  ShoppingBag,
  ShoppingCart,
  Calendar,
  FileText,
  MessageSquare,
  CheckCircle2,
  Heart,
  Users,
  ExternalLink,
} from "lucide-react";

import type { ProfileDisplayLike } from "@/lib/utils/profileDisplay";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import type { AdActionButtonType } from "@/lib/ads/ctaRestrictions";
import type { SavedAudienceSpec } from "@/lib/ads/savedAudience";

export interface Session {
  user?: {
    email?: string | null;
    name?: string | null;
    image?: string | null;
  };
}

export type AdComposerInitialProfile = ProfileDisplayLike & {
  mutual_count?: number;
  mutuals?: string[];
  last_mutual_spent?: string;
  balance?: number;
  country?: string | null;
};

export type MultiStepAdFormProps = {
  session: Session;
  initialProfile?: AdComposerInitialProfile | null;
};

export const adRates: Record<string, number> = NGN_AD_RATES;

export const steps = [
  "Category",
  "Audience",
  "Budget",
  "Creative",
  "Summary",
  "Launch",
];

export const getCtaIcon = (cta: string): React.ReactNode => {
  switch (cta) {
    case "Buy":
    case "Shop":
      return React.createElement(ShoppingBag, { size: 15 });
    case "Order":
      return React.createElement(ShoppingCart, { size: 15 });
    case "Book":
    case "Reserve":
      return React.createElement(Calendar, { size: 15 });
    case "Apply":
      return React.createElement(FileText, { size: 15 });
    case "Comment":
      return React.createElement(MessageSquare, { size: 15 });
    case "Vote":
      return React.createElement(CheckCircle2, { size: 15 });
    case "Donate":
      return React.createElement(Heart, { size: 15 });
    case "Volunteer":
    case "Join":
      return React.createElement(Users, { size: 15 });
    case "Learn More":
    case "Visit Website":
    default:
      return React.createElement(ExternalLink, { size: 15 });
  }
};

export type Category =
  | "industry"
  | "interest"
  | "lifestyle"
  | "behavior"
  | "personality";

export type AdMediaType = "text" | "image" | "video" | "mixed";

export interface AdFormSelections {
  industry: string[];
  interest: string[];
  lifestyle: string[];
  behavior: string[];
  personality: string[];
  ageRange: [number, number];
  targetingAll: boolean;
  impressions: number;
  campaignDays: number;
  scheduledStartAt: string;
  userFrequencyCap: number;
  country: string;
  state: string;
  province: string;
  targetLocations: string[];
  gender: string;
  employmentStatus: string[];
  adMediaType: AdMediaType | "";
  adContent: string;
  adMediaFiles: File[];
  existingMedia: string;
  adActionButtons: AdActionButtonType[];
  actionDetails: {
    phone: string;
    whatsapp: string;
    website: string;
    email: string;
    ios: string;
    android: string;
    watch_now: string;
  };
  displayMutualButton: boolean;
  allowBookmark?: boolean;
  productName: string;
  productPrice: string;
  productCtaType: string;
  productCtaLink: string;
  customSponsorName: string;
  customSponsorHandle: string;
  customSponsorLogo: string;
  pollQuestion?: string;
  pollOptions?: string[];
  retargetSpec?: SavedAudienceSpec | null;
}

export type PrivacySafeAvailability = "available" | "tight" | "unavailable";

export interface PrivacySafeCapacityView {
  telemetryAvailable: boolean;
  availability: PrivacySafeAvailability;
  badgeLabel: "Available" | "Tight" | "Unavailable";
  canPublish: boolean;
  suggestBroadenTarget: boolean;
  suggestIncreaseFrequency: boolean;
  suggestChangeLocation: boolean;
  locationAdvice: string | null;
  message: string;
  actionableGuidance: string | null;
}

export function normalizePrivacySafeCapacity(raw: unknown): PrivacySafeCapacityView | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const telemetryAvailable = obj.telemetryAvailable !== false;

  const explicitCanPublish =
    typeof obj.canPublish === "boolean"
      ? obj.canPublish
      : typeof obj.allowed === "boolean"
      ? obj.allowed
      : true;

  const rawAvail = String(obj.availability || obj.status || "").toLowerCase().trim();
  let availability: PrivacySafeAvailability = "available";
  if (!telemetryAvailable && explicitCanPublish) {
    availability = "available";
  } else if (!explicitCanPublish || rawAvail === "unavailable" || rawAvail === "capped") {
    availability = explicitCanPublish ? "available" : "unavailable";
    if (rawAvail === "unavailable" && !telemetryAvailable) {
      availability = "available";
    } else if (!explicitCanPublish || rawAvail === "unavailable" || rawAvail === "capped") {
      availability = "unavailable";
    }
  } else if (rawAvail === "tight" || rawAvail === "broadened_needed") {
    availability = "tight";
  } else {
    availability = "available";
  }

  const canPublish = availability === "unavailable" && telemetryAvailable ? false : explicitCanPublish;
  const suggestBroadenTarget = Boolean(obj.suggestBroadenTarget);
  const suggestIncreaseFrequency = Boolean(
    obj.suggestIncreaseFrequency ?? (!canPublish || availability === "tight")
  );

  // Never render any numeric counts, niche sizes, or max-deliverable integers in UI messages
  const rawMessage = typeof obj.message === "string" ? obj.message.trim() : "";
  const isDigitFreeMessage = rawMessage.length > 0 && !/\d/.test(rawMessage);

  let message: string;
  if (!telemetryAvailable) {
    message = isDigitFreeMessage
      ? rawMessage
      : "Capacity check temporarily unavailable. Verification will run on submit.";
  } else if (!canPublish || availability === "unavailable") {
    message = isDigitFreeMessage
      ? rawMessage
      : "Requested reach exceeds current availability for this target.";
  } else if (availability === "tight") {
    message = isDigitFreeMessage
      ? rawMessage
      : "Audience availability is tight for this selection.";
  } else {
    message = isDigitFreeMessage ? rawMessage : "Audience available — ready to publish.";
  }

  const suggestChangeLocation = Boolean(obj.suggestChangeLocation);
  const rawLocationAdvice =
    typeof obj.locationAdvice === "string" && !/\d/.test(obj.locationAdvice)
      ? obj.locationAdvice.trim()
      : null;

  let actionableGuidance: string | null = null;
  if (telemetryAvailable && (!canPublish || availability === "tight")) {
    if (rawLocationAdvice) {
      actionableGuidance = rawLocationAdvice;
    } else if (suggestChangeLocation) {
      actionableGuidance = "Broaden target or pick another location.";
    } else if (suggestBroadenTarget && suggestIncreaseFrequency) {
      actionableGuidance = "Broaden target or increase frequency.";
    } else if (suggestBroadenTarget) {
      actionableGuidance = "Broaden target to expand reach.";
    } else if (suggestIncreaseFrequency) {
      actionableGuidance = "Increase frequency or broaden target.";
    } else if (!canPublish) {
      actionableGuidance = "Broaden target or increase frequency.";
    }
  }

  const badgeLabel =
    availability === "unavailable" && telemetryAvailable
      ? "Unavailable"
      : availability === "tight"
      ? "Tight"
      : "Available";

  return {
    telemetryAvailable,
    availability: availability === "unavailable" && !telemetryAvailable ? "available" : availability,
    badgeLabel,
    canPublish,
    suggestBroadenTarget,
    suggestIncreaseFrequency,
    suggestChangeLocation,
    locationAdvice: rawLocationAdvice,
    message,
    actionableGuidance,
  };
}

export const containsLink = (text: string) => {
  const urlRegex = /(https?:\/\/[^\s]+)|(www\.[^\s]+)|([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i;
  return urlRegex.test(text);
};
