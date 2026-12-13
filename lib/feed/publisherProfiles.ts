import crypto from "crypto";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { isAdminEmail, isExemptFromBarriersAndInactivity } from "../adminHelper";
import { decryptSensitiveField } from "../security/piiCrypto";
import { isMonetizedFlag } from "../utils/monetizationStatus";
import { isEmailLikeString } from "../utils/profileDisplay";
import type { AdvertiserProfile } from "@/types/ads";

function deriveSafeHandleFromEmail(email: string | null | undefined): string {
  const lower = String(email || "").toLowerCase().trim();
  if (!lower || !lower.includes("@")) return "";
  const local = lower.split("@")[0].split("+")[0] || "";
  const cleaned = local.replace(/[^a-z0-9._-]/g, "").replace(/^[._-]+|[._-]+$/g, "").slice(0, 24);
  return cleaned || "";
}

function formatHandleAsDisplayName(handle: string): string {
  if (!handle) return "";
  return handle
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
    .trim();
}

export function getOpaquePublisherKey(email: string | null | undefined): string {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return "";
  if (normalized.startsWith("pub_")) return normalized;
  const digest = crypto.createHash("sha256").update(`paayh-pub-v1:${normalized}`).digest("hex").slice(0, 16);
  return `pub_${digest}`;
}

export function sanitizePublicPublisherProfile(
  profile: AdvertiserProfile | null | undefined,
  publisherKey?: string
): AdvertiserProfile {
  const safeKey = publisherKey || profile?.publisher_key || getOpaquePublisherKey(profile?.email);
  const rawUsername = typeof profile?.username === "string" ? profile.username.trim().replace(/^@+/, "") : "";
  const safeUsername = rawUsername && !isEmailLikeString(rawUsername) ? rawUsername : "";
  const rawBiz = typeof profile?.business_name === "string" ? profile.business_name.trim() : "";
  const safeBiz = rawBiz && !isEmailLikeString(rawBiz) ? rawBiz : "";
  const rawFirst =
    typeof profile?.firstName === "string" && !/^enc:v[12]:/.test(profile.firstName)
      ? profile.firstName.trim()
      : "";
  const safeFirst = rawFirst && !isEmailLikeString(rawFirst) ? rawFirst : "";

  return {
    publisher_key: safeKey || undefined,
    username: safeUsername || undefined,
    business_name: safeBiz,
    firstName: safeFirst,
    profileImage: profile?.profileImage || "",
    gender: profile?.gender || "",
    bio: profile?.bio || "",
    location: profile?.location || "",
    country: profile?.country || "",
    created_at: profile?.created_at || "",
    monetized: Boolean(profile?.monetized),
    is_career: Boolean(profile?.is_career),
    is_affiliate: Boolean(profile?.is_affiliate),
    affiliate_role: profile?.affiliate_role || null,
    isExemptFromBarriersAndInactivity: Boolean(profile?.isExemptFromBarriersAndInactivity),
  };
}

export function sanitizePublicFeedItems<T extends Record<string, any>>(
  items: T[],
  profilesByKeyOrEmail: Record<string, AdvertiserProfile> = {},
  viewerContext?: {
    viewerEmail?: string | null;
    viewerMutuals?: string[] | null;
  }
): { items: T[]; profiles: Record<string, AdvertiserProfile> } {
  const viewerLower = String(viewerContext?.viewerEmail || "").toLowerCase().trim();
  const mutualSet = new Set(
    (viewerContext?.viewerMutuals || [])
      .map((m) => String(m || "").toLowerCase().trim())
      .filter(Boolean)
  );
  const publicProfiles: Record<string, AdvertiserProfile> = {};

  const sanitizedItems = (items || []).map((item) => {
    const rawEmail = String(item?.user_email || item?.email || "").toLowerCase().trim();
    const pubKey =
      (typeof item?.publisher_key === "string" && item.publisher_key.trim()) ||
      (rawEmail ? getOpaquePublisherKey(rawEmail) : "");

    const matchedProfile =
      (rawEmail && profilesByKeyOrEmail[rawEmail]) ||
      (pubKey && profilesByKeyOrEmail[pubKey]) ||
      null;

    if (pubKey && matchedProfile && !publicProfiles[pubKey]) {
      publicProfiles[pubKey] = sanitizePublicPublisherProfile(matchedProfile, pubKey);
    }

    const isOwnAd =
      item?.is_own_ad === true ||
      Boolean(viewerLower && rawEmail && rawEmail === viewerLower);

    const isPlatformPost =
      item?.is_platform_post === true ||
      Boolean(
        item?.is_admin_post ||
          (rawEmail && isAdminEmail(rawEmail)) ||
          item?.ad_type === "admin_broadcast"
      );

    const rawMutualTargets = Array.isArray(item?.mutual_targets) ? item.mutual_targets : [];
    const isMutualTarget =
      item?.is_mutual_target === true ||
      Boolean(
        viewerLower &&
          rawMutualTargets.some((t: unknown) => String(t || "").toLowerCase().trim() === viewerLower)
      );

    const isMutual =
      item?.is_mutual === true ||
      isMutualTarget ||
      Boolean(rawEmail && mutualSet.has(rawEmail));

    const cloned: Record<string, any> = { ...item };
    delete cloned.user_email;
    delete cloned.email;
    delete cloned.mutual_targets;
    delete cloned.target_user_emails;
    delete cloned.target_behavior_segments;
    if (pubKey) cloned.publisher_key = pubKey;

    const cleanProfile = matchedProfile
      ? sanitizePublicPublisherProfile(matchedProfile, pubKey || undefined)
      : null;
    const hasCleanProfileName = Boolean(
      cleanProfile?.business_name || cleanProfile?.firstName || cleanProfile?.username
    );
    const resolvedName =
      cleanProfile?.business_name ||
      cleanProfile?.firstName ||
      cleanProfile?.username ||
      (typeof item?.author_name === "string" &&
      !isEmailLikeString(item.author_name) &&
      !/^enc:v[12]:/.test(item.author_name)
        ? item.author_name.trim()
        : "") ||
      formatHandleAsDisplayName(deriveSafeHandleFromEmail(rawEmail));
    const resolvedHandle =
      cleanProfile?.username ||
      (typeof item?.author_handle === "string" &&
      !isEmailLikeString(item.author_handle) &&
      !/^enc:v[12]:/.test(item.author_handle)
        ? item.author_handle.trim().replace(/^@+/, "")
        : "") ||
      (!hasCleanProfileName ? deriveSafeHandleFromEmail(rawEmail) : "");

    if (resolvedName && !cloned.author_name) cloned.author_name = resolvedName;
    if (resolvedHandle && !cloned.author_handle) cloned.author_handle = resolvedHandle;
    if (cleanProfile?.profileImage && !cloned.author_avatar) {
      cloned.author_avatar = cleanProfile.profileImage;
    }
    if (typeof cleanProfile?.monetized === "boolean" && cloned.author_verified === undefined) {
      cloned.author_verified = cleanProfile.monetized;
    }
    if (cleanProfile?.gender && !cloned.author_gender) {
      cloned.author_gender = cleanProfile.gender;
    }

    cloned.is_own_ad = isOwnAd;
    cloned.is_platform_post = isPlatformPost;
    cloned.is_mutual = isMutual;
    cloned.is_mutual_target = isMutualTarget;
    if (isMutual) {
      cloned.display_mutual_button = false;
    }
    if (isPlatformPost) {
      cloned.is_admin_post = true;
    }
    return cloned as T;
  });

  return { items: sanitizedItems, profiles: publicProfiles };
}

const MAX_L1_PUBLISHER_CACHE_ENTRIES = 5000;

export const l1PublisherProfilesCache = new Map<
  string,
  { profile: AdvertiserProfile; expiresAt: number }
>();

const l1BlockedPublishersCache = new Map<
  string,
  { blocked: boolean; expiresAt: number }
>();

function setL1BoundedCache<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
  maxEntries = MAX_L1_PUBLISHER_CACHE_ENTRIES
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

export function formatPublisherProfile(p: any): AdvertiserProfile {
  const rawFirst =
    typeof p.firstName === "string"
      ? (decryptSensitiveField(p.firstName) || "").trim()
      : "";
  const isExempt = isExemptFromBarriersAndInactivity(p.email, p);
  const hasCancelled = Boolean(p.has_cancelled_monetization);
  const clicks = Number(p.monetization_clicks || 0);
  const isMonetized =
    !hasCancelled && (isExempt || isMonetizedFlag(p.monetized) || clicks >= 500);
  const rawUsername = typeof p.username === "string" ? p.username.trim().replace(/^@+/, "") : "";
  const safeUsername = rawUsername && !isEmailLikeString(rawUsername) ? rawUsername : "";
  const rawBiz = typeof p.business_name === "string" ? p.business_name.trim() : "";
  const safeBiz = rawBiz && !isEmailLikeString(rawBiz) ? rawBiz : "";
  const decryptedFirst = rawFirst && !/^enc:v[12]:/.test(rawFirst) && !isEmailLikeString(rawFirst) ? rawFirst : "";
  const fallbackHandle = !safeUsername && !safeBiz && !decryptedFirst ? deriveSafeHandleFromEmail(p.email) : "";
  const safeFirst = decryptedFirst || formatHandleAsDisplayName(fallbackHandle);
  return {
    publisher_key: getOpaquePublisherKey(p.email),
    username: safeUsername || fallbackHandle,
    business_name: safeBiz,
    firstName: safeFirst,
    profileImage: p.profileImage || "",
    gender: p.gender || "",
    bio: p.bio || "",
    location: p.location || "",
    country: p.country || "",
    created_at: p.created_at || "",
    monetized: isMonetized,
    is_career: Boolean(p.is_career),
    is_affiliate: Boolean(p.is_affiliate),
    affiliate_role: p.affiliate_role || null,
    isExemptFromBarriersAndInactivity: isExempt,
  };
}

export function isPublisherAccountBlocked(email: string | null | undefined): boolean {
  if (!email) return false;
  const lower = email.toLowerCase().trim();
  const cached = l1BlockedPublishersCache.get(lower);
  if (!cached) return false;
  if (Date.now() >= cached.expiresAt) {
    l1BlockedPublishersCache.delete(lower);
    return false;
  }
  // Refresh LRU position
  l1BlockedPublishersCache.delete(lower);
  l1BlockedPublishersCache.set(lower, cached);
  return Boolean(cached.blocked);
}

export async function hydratePublisherProfiles(
  publisherEmails: string[],
  profilesMap: Record<string, AdvertiserProfile>
): Promise<void> {
  const emailLookupSet = new Set<string>();
  const lowerRequested = new Set<string>();
  for (const pubEmail of publisherEmails) {
    if (!pubEmail || typeof pubEmail !== "string") continue;
    const trimmed = pubEmail.trim();
    const lower = trimmed.toLowerCase();
    if (!lower) continue;
    lowerRequested.add(lower);
    const cachedPub = l1PublisherProfilesCache.get(lower);
    if (cachedPub && Date.now() < cachedPub.expiresAt) {
      l1PublisherProfilesCache.delete(lower);
      l1PublisherProfilesCache.set(lower, cachedPub);
      profilesMap[lower] = cachedPub.profile;
    } else {
      if (cachedPub) l1PublisherProfilesCache.delete(lower);
      emailLookupSet.add(trimmed);
      emailLookupSet.add(lower);
    }
  }

  const missingPublisherEmails = Array.from(emailLookupSet);
  if (missingPublisherEmails.length === 0) return;

  const selectCols =
    'email, username, business_name, "firstName", "lastName", "profileImage", gender, bio, location, country, created_at, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, affiliate_role, ad_account_status';

  let profiles: any[] | null = null;
  let profilesError: any = null;
  try {
    const res = await supabaseReadOnly
      .from("users")
      .select(selectCols)
      .in("email", missingPublisherEmails);
    profiles = res?.data ?? null;
    profilesError = res?.error ?? null;
  } catch (err) {
    profilesError = err;
  }

  const allRows: any[] = !profilesError && Array.isArray(profiles) ? [...profiles] : [];
  const matchedLowers = new Set(
    allRows.map((p: any) => String(p?.email || "").toLowerCase().trim()).filter(Boolean)
  );

  // Case-insensitive fallback omitted: all emails are indexed/stored lowercase and matched via .in() above.

  if (allRows.length > 0) {
    const pubExp = Date.now() + 5 * 60 * 1000;
    allRows.forEach((p: any) => {
      if (p?.email) {
        const lower = String(p.email).toLowerCase().trim();
        const status = String(p.ad_account_status || "active").toLowerCase().trim();
        setL1BoundedCache(l1BlockedPublishersCache, lower, {
          blocked: status === "deactivated" || status === "perm_banned",
          expiresAt: pubExp,
        });
        const formatted = formatPublisherProfile(p);
        profilesMap[lower] = formatted;
        setL1BoundedCache(l1PublisherProfilesCache, lower, {
          profile: formatted,
          expiresAt: pubExp,
        });
      }
    });
  }
}
