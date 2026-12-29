import { newsSchema } from "@/lib/validationSchemas";
import type { ProfileDisplayLike } from "@/lib/utils/profileDisplay";

export interface StoredNewsDraft {
  step?: number;
  title?: string;
  content?: string;
  interest?: string;
  country?: string;
  state?: string;
  province?: string;
  campaignDays?: number;
  highlightType?: "status" | "feed";
  dailyRetargetCap?: 1 | 2 | 3;
  scheduledStartAt?: string;
  isBiddingEnabled?: boolean;
  bidPrice?: number;
  isAiContent?: boolean;
  customSponsorName?: string;
  customSponsorHandle?: string;
  customSponsorLogo?: string;
  mediaPreview?: string | null;
  updatedAt?: number;
}

export function hasPendingNewsEditSession(editingId: string | null): boolean {
  if (editingId) return true;
  if (typeof window !== "undefined") {
    try {
      return !!sessionStorage.getItem("paayh_edit_news_id");
    } catch {}
  }
  return false;
}

export function createPreviewUrlFromFile(file: File): Promise<string | null> {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      return Promise.resolve(URL.createObjectURL(file));
    } catch {}
  }
  if (typeof FileReader !== "undefined") {
    return new Promise((resolve) => {
      try {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
      } catch {
        resolve(null);
      }
    });
  }
  return Promise.resolve(null);
}

export function normalizeInitialNewsProfile(
  profile: ProfileDisplayLike | null | undefined,
  fallbackEmail?: string | null
): ProfileDisplayLike | null {
  if (!profile) return null;
  return {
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
    country: profile.country ?? null,
    email: profile.email ?? fallbackEmail ?? null,
  };
}

export function validateNewsSubmissionInput(params: {
  title: string;
  content: string;
  interest: string;
  country: string;
  campaignDays: number;
  isBiddingEnabled: boolean;
  bidPrice: number;
  hasCoverImage: boolean;
}): { ok: true; clampedDays: number } | { ok: false; error: string } {
  const clampedDays = Math.max(1, Math.min(90, Number(params.campaignDays) || 1));
  const validationResult = newsSchema.safeParse({
    title: params.title,
    content: params.content,
    interest: params.interest,
    country: params.country,
    campaignDays: clampedDays,
    bidPrice: params.isBiddingEnabled ? params.bidPrice : undefined,
  });

  if (!params.hasCoverImage || !validationResult.success) {
    const errorMsg = !params.hasCoverImage
      ? "Please select a cover image for your highlight."
      : validationResult.error?.issues[0]?.message || "Please check your highlight form fields.";
    return { ok: false, error: errorMsg };
  }

  return { ok: true, clampedDays };
}
