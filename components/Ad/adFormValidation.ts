import { adAudienceSchema, adCreativeSchema, adCreativeProductSchema } from "@/lib/validationSchemas";
import { validateAdCtasForCategory, validatePollPayload } from "@/lib/ads/ctaRestrictions";
import type {
  AdComposerInitialProfile,
  AdFormSelections,
  PrivacySafeCapacityView,
} from "./types";

export type AdFormUserProfile = AdComposerInitialProfile & {
  mutual_count: number;
  mutuals: string[];
  balance: number;
};

export function normalizeAdInitialProfile(
  profile: AdComposerInitialProfile | null | undefined,
  fallbackEmail?: string | null
): AdFormUserProfile | null {
  if (!profile) return null;
  return {
    ...profile,
    mutual_count: profile.mutual_count ?? 0,
    mutuals: profile.mutuals ?? [],
    last_mutual_spent: profile.last_mutual_spent,
    balance: profile.balance ?? 0,
    country: profile.country ?? null,
    profileImage: profile.profileImage ?? null,
    logo: profile.logo ?? null,
    avatar_url: profile.avatar_url ?? null,
    firstName: profile.firstName ?? null,
    lastName: profile.lastName ?? null,
    username: profile.username ?? null,
    business_name: profile.business_name ?? null,
    monetized: profile.monetized ?? false,
    monetization_clicks: profile.monetization_clicks,
    has_cancelled_monetization: profile.has_cancelled_monetization,
    is_career: profile.is_career,
    is_affiliate: profile.is_affiliate,
    affiliate_role: profile.affiliate_role,
    isExemptFromBarriersAndInactivity: profile.isExemptFromBarriersAndInactivity,
    gender: profile.gender ?? null,
    email: profile.email ?? fallbackEmail ?? null,
  };
}

export function mergeFetchedAdProfile(
  prev: AdFormUserProfile | null,
  data: any,
  effectiveEmail: string | null
): AdFormUserProfile {
  return {
    ...(prev || {}),
    mutual_count: data.mutual_count ?? prev?.mutual_count ?? 0,
    mutuals: data.mutuals ?? prev?.mutuals ?? [],
    last_mutual_spent: data.last_mutual_spent ?? prev?.last_mutual_spent,
    balance: data.balance ?? prev?.balance ?? 0,
    country: data.country ?? prev?.country ?? null,
    profileImage: data.profileImage ?? prev?.profileImage ?? null,
    logo: data.logo ?? prev?.logo ?? null,
    avatar_url: data.avatar_url ?? prev?.avatar_url ?? null,
    firstName: data.firstName ?? prev?.firstName ?? null,
    lastName: data.lastName ?? prev?.lastName ?? null,
    username: data.username ?? prev?.username ?? null,
    business_name: data.business_name ?? prev?.business_name ?? null,
    monetized: data.monetized ?? prev?.monetized ?? false,
    monetization_clicks: data.monetization_clicks ?? prev?.monetization_clicks,
    has_cancelled_monetization:
      data.has_cancelled_monetization ?? prev?.has_cancelled_monetization,
    is_career: data.is_career ?? prev?.is_career,
    is_affiliate: data.is_affiliate ?? prev?.is_affiliate,
    affiliate_role: data.affiliate_role ?? prev?.affiliate_role,
    isExemptFromBarriersAndInactivity:
      data.isExemptFromBarriersAndInactivity ??
      prev?.isExemptFromBarriersAndInactivity,
    gender: data.gender ?? prev?.gender ?? null,
    email: data.email ?? effectiveEmail ?? null,
  };
}

export function hasPendingQueueLimitReached(queueList: any[]): boolean {
  if (!Array.isArray(queueList) || queueList.length === 0) return false;
  const unexpired = queueList.filter((ad: any) => {
    if (ad.admin_statement?.startsWith("APPROVED:")) {
      const parts = ad.admin_statement.split("APPROVED:");
      if (parts[1]) {
        const approvedTime = new Date(parts[1].trim()).getTime();
        if (!isNaN(approvedTime) && Date.now() - approvedTime > 72 * 60 * 60 * 1000) {
          return false;
        }
      }
    }
    return true;
  });
  const approvedUnpaidCount = unexpired.filter((ad: any) =>
    ad.admin_statement?.startsWith("APPROVED:")
  ).length;
  const inReviewCount = unexpired.length - approvedUnpaidCount;
  return approvedUnpaidCount >= 2 || inReviewCount >= 3 || unexpired.length >= 3;
}

export function validateAdStep2Budget(
  formSelections: AdFormSelections,
  isAdmin: boolean,
  normalizedCapacity: PrivacySafeCapacityView | null
): string {
  if (!Number.isFinite(formSelections.impressions) || formSelections.impressions < 100) {
    return "Minimum 100 attentions";
  }
  const result = adAudienceSchema.safeParse({
    impressions: formSelections.impressions,
    campaignDays: formSelections.campaignDays,
    userFrequencyCap: formSelections.userFrequencyCap,
    minAge: formSelections.ageRange[0],
    maxAge: formSelections.ageRange[1],
  });
  if (!result.success) {
    return result.error.issues[0]?.message ?? "Please fix the audience details.";
  }
  if (!isAdmin && normalizedCapacity?.telemetryAvailable && !normalizedCapacity.canPublish) {
    return (
      normalizedCapacity.actionableGuidance ||
      "Broaden your targeting or increase frequency per viewer to proceed."
    );
  }
  return "";
}

export function validateAdStep3Creative(
  formSelections: AdFormSelections,
  adType: string
): string {
  if (!formSelections.adMediaType) {
    return "Please select an ad media type.";
  }
  if (
    formSelections.adMediaType !== "text" &&
    formSelections.adMediaFiles.length === 0 &&
    !formSelections.existingMedia
  ) {
    return "Please upload at least one media file.";
  }

  if (formSelections.adMediaFiles.length > 0) {
    const imagesCount = formSelections.adMediaFiles.filter(
      (f) => f.type.startsWith("image/") || /\.(jpg|jpeg|png|webp|gif|svg)$/i.test(f.name)
    ).length;
    const videosCount = formSelections.adMediaFiles.filter(
      (f) => f.type.startsWith("video/") || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(f.name)
    ).length;

    if (formSelections.adMediaFiles.length > 4) {
      return "Total media files cannot exceed 4 combinations.";
    }
    if (videosCount > 2) {
      return "You can upload at most 2 videos (up to 3 minutes / 180 seconds each).";
    }
    if (formSelections.adMediaType === "mixed" && (imagesCount === 0 || videosCount === 0)) {
      return "Mixed Media requires at least 1 image and 1 video (up to 4 files total, max 2 videos).";
    }
  }

  const hasPrimaryCta = Boolean(formSelections.productCtaLink?.trim()) || adType === "product_sales";
  const maxButtons = hasPrimaryCta ? 2 : 3;
  const contactButtonsOnly = formSelections.adActionButtons.filter((b) => b !== "poll");
  if (contactButtonsOnly.length > maxButtons) {
    return hasPrimaryCta
      ? `When a primary CTA ("${formSelections.productCtaType || "Comment"}") is active, you can select at most ${maxButtons} contact buttons to ensure clean mobile spacing.`
      : `For ${adType.replace("_", " ")} ads, you can select at most ${maxButtons} contact buttons.`;
  }

  const hasPollEnabled = formSelections.adActionButtons.includes("poll");
  if (hasPollEnabled) {
    const pollValidation = validatePollPayload({
      adActionButtons: formSelections.adActionButtons,
      pollQuestion: formSelections.pollQuestion,
      pollOptions: formSelections.pollOptions,
    });
    if (!pollValidation.ok) {
      return pollValidation.error;
    }
  }

  const ctaCheck = validateAdCtasForCategory({
    adType,
    adActionButtons: formSelections.adActionButtons,
    actionDetails: formSelections.actionDetails,
    productCtaType: formSelections.productCtaType,
    productCtaLink: formSelections.productCtaLink,
    ...(hasPollEnabled
      ? {
          pollQuestion: formSelections.pollQuestion,
          pollOptions: formSelections.pollOptions,
        }
      : {}),
  });
  if (!ctaCheck.ok) {
    return ctaCheck.error;
  }

  if (adType === "product_sales") {
    const result = adCreativeProductSchema.safeParse({
      adContent: formSelections.adContent,
      productName: formSelections.productName,
      productPrice: formSelections.productPrice,
      productCtaLink: formSelections.productCtaLink,
      actionDetails: formSelections.actionDetails,
      adActionButtons: formSelections.adActionButtons,
      ...(hasPollEnabled
        ? {
            pollQuestion: formSelections.pollQuestion,
            pollOptions: formSelections.pollOptions,
          }
        : {}),
    });
    if (!result.success) {
      return result.error.issues[0]?.message ?? "Please fix the ad creative.";
    }
  } else {
    const result = adCreativeSchema.safeParse({
      adType,
      adContent: formSelections.adContent,
      adMediaType: formSelections.adMediaType,
      actionDetails: formSelections.actionDetails,
      adActionButtons: formSelections.adActionButtons,
      ...(hasPollEnabled
        ? {
            pollQuestion: formSelections.pollQuestion,
            pollOptions: formSelections.pollOptions,
          }
        : {}),
    });
    if (!result.success) {
      return result.error.issues[0]?.message ?? "Please fix the ad content.";
    }
  }
  return "";
}
