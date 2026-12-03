import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { isDefaultProviderAvatar } from "./avatar";

export interface ProfileDisplayLike {
  email?: string | null;
  username?: string | null;
  business_name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  profileImage?: string | null;
  logo?: string | null;
  avatar_url?: string | null;
  gender?: string | null;
  country?: string | null;
  monetized?: boolean | string | null;
  monetization_clicks?: number | string | null;
  has_cancelled_monetization?: boolean | null;
  is_career?: boolean | null;
  is_affiliate?: boolean | null;
  affiliate_role?: string | null;
  isExemptFromBarriersAndInactivity?: boolean | null;
}

/**
 * Resolves the advertiser or highlight publisher's effective logo URL.
 * Prefers an explicit custom sponsor logo when non-empty and valid,
 * then falls back to the user's profile image fields.
 */
export function resolveUserLogoUrl(
  customLogo?: string | null,
  profile?: ProfileDisplayLike | null,
  fallbackSessionImage?: string | null
): string | null {
  const candidates = [
    customLogo,
    profile?.profileImage,
    profile?.logo,
    profile?.avatar_url,
    fallbackSessionImage,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed && !isDefaultProviderAvatar(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

/**
 * Returns true when an account qualifies for the monetized VerifiedBadge:
 * monetized true/"true"/"yes", exempt special role/admin, or >= 500 live clicks
 * (unless monetization was explicitly cancelled).
 */
export function isProfileMonetizedBadgeEligible(profile?: ProfileDisplayLike | null): boolean {
  if (!profile) return false;
  if (profile.has_cancelled_monetization === true) return false;

  const rawMonetized = profile.monetized;
  const normalized =
    typeof rawMonetized === "string" ? rawMonetized.trim().toLowerCase() : rawMonetized;
  if (normalized === true || normalized === "true" || normalized === "yes") {
    return true;
  }

  if (profile.isExemptFromBarriersAndInactivity === true) {
    return true;
  }
  if (isExemptFromBarriersAndInactivity(profile.email, profile)) {
    return true;
  }

  const clicks = Number(profile.monetization_clicks ?? 0);
  if (!Number.isNaN(clicks) && clicks >= 500) {
    return true;
  }

  return false;
}

/**
 * Returns true if a candidate display string contains an email address or '@' domain pattern
 * so emails are never rendered publicly on feed cards or handles.
 */
export function isEmailLikeString(value?: string | null): boolean {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const withoutLeadingAt = trimmed.replace(/^@+/, "");
  return (
    withoutLeadingAt.includes("@") ||
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(withoutLeadingAt)
  );
}

/**
 * Strips leading `@` characters for bold display names and returns `""`
 * if the value is empty, encrypted, or looks like an email address.
 */
function sanitizeBoldPublisherCandidate(value?: string | null): string {
  if (!value || typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || /^enc:v[12]:/.test(trimmed) || isEmailLikeString(trimmed)) {
    return "";
  }
  const withoutLeadingAt = trimmed.replace(/^@+/, "").trim();
  if (!withoutLeadingAt || isEmailLikeString(withoutLeadingAt)) {
    return "";
  }
  return withoutLeadingAt;
}

/**
 * Resolves a human-readable brand / publisher display name consistent with feed cards.
 * Priority: custom sponsor name -> brand/business_name -> firstName ONLY -> safe non-email username -> fallback.
 * Never exposes lastName, email addresses, or leading `@` on bold publisher names.
 */
export function resolvePublisherDisplayName(options: {
  customName?: string | null;
  profile?: ProfileDisplayLike | null;
  email?: string | null;
  fallbackName?: string | null;
}): string {
  const { customName, profile, fallbackName } = options;
  const candidates = [
    customName,
    profile?.business_name,
    profile?.firstName,
    profile?.username,
    fallbackName,
  ];
  for (const candidate of candidates) {
    const clean = sanitizeBoldPublisherCandidate(candidate);
    if (clean) return clean;
  }
  return "Advertiser";
}

/**
 * Resolves the formatted @handle for feed cards & previews.
 * Never returns an email address.
 */
export function resolvePublisherHandle(
  customHandle?: string | null,
  profile?: ProfileDisplayLike | null,
  _email?: string | null
): string {
  if (customHandle && customHandle.trim()) {
    const cleanCustom = customHandle.trim().replace(/^@+/, "");
    if (cleanCustom && !isEmailLikeString(cleanCustom)) {
      return `@${cleanCustom}`;
    }
  }
  if (profile?.username && profile.username.trim()) {
    const cleanUser = profile.username.trim().replace(/^@+/, "");
    if (cleanUser && !isEmailLikeString(cleanUser)) {
      return `@${cleanUser}`;
    }
  }
  return "";
}
