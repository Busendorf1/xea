import crypto from "crypto";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { isAdminEmail, isExemptFromBarriersAndInactivity } from "../adminHelper";
import { decryptSensitiveField } from "../security/piiCrypto";
import { isMonetizedFlag } from "../utils/monetizationStatus";
import { isEmailLikeString } from "../utils/profileDisplay";
import { isEmailInMutualTargets } from "../ads/mutualTargets";
import { isAdvertiserAccountBlocked, isMissingColumnError } from "../ads/publisherBlockStatus";
import { fetchActiveDeactivatedEmailSet } from "../security/deactivatedTombstone";
import redisConnection, { isRedisReady } from "../redis";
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

export const PUBLIC_FEED_STRIPPED_FIELDS = [
  "user_email",
  "email",
  "user_id",
  "mutual_targets",
  "target_user_emails",
  "target_behavior_segments",
  "bid_price",
  "is_bidded",
  "is_boosted",
  "boosted_amount",
  "boosted_at",
  "daily_impression_count",
  "daily_impression_cap",
  "rollover_balance",
  "rollover_started_at",
  "last_reset_date",
  "is_rollover",
  "admin_statement",
  "mutual_impression_count",
  "broadening_stage",
  "is_paused",
  "scheduled_start_at",
  "scheduled_end_at",
  "expires_at",
  "completed_at",
  "approved_at",
  "interest",
  "industry",
  "behavior",
  "lifestyle",
  "personality",
  "state",
  "province",
  "gender",
  "employment_status",
  "age_range",
  "targeting_all",
  "cost_per_impression",
  "impressions",
  "impression_count",
  "clicks_poll",
  "bookmark_count",
  "pin_count",
  "mutual_adds_count",
  "views",
  "is_highest_bidder",
  "guaranteed_hold_mins",
] as const;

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

    const isOwnAd =
      item?.is_own_ad === true ||
      Boolean(viewerLower && rawEmail && rawEmail === viewerLower);

    const hasCpiField =
      item?.cost_per_impression !== undefined && item?.cost_per_impression !== null;
    const hasImpressionsField =
      item?.impressions !== undefined && item?.impressions !== null;
    const isHighlightItem = Boolean(
      item?.is_highlight || item?.isHighlightAd || item?.feedType === "highlight"
    );
    const isUnpaidByBudget =
      !isHighlightItem &&
      ((hasCpiField && Number(item.cost_per_impression) <= 0) ||
        (hasImpressionsField && Number(item.impressions) <= 0));
    const normalizedStyle = String(item?.post_style || "standard").toLowerCase().trim();
    const isPlatformPost =
      item?.is_platform_post === true ||
      Boolean(
        item?.is_admin_post ||
          (rawEmail && isAdminEmail(rawEmail)) ||
          item?.ad_type === "admin_broadcast" ||
          normalizedStyle === "plain" ||
          normalizedStyle === "branded" ||
          isUnpaidByBudget
      );

    if (pubKey && matchedProfile && !isPlatformPost && !publicProfiles[pubKey]) {
      publicProfiles[pubKey] = sanitizePublicPublisherProfile(matchedProfile, pubKey);
    }

    const isMutualTarget =
      !isPlatformPost &&
      (item?.is_mutual_target === true ||
        Boolean(viewerLower && isEmailInMutualTargets(item?.mutual_targets, viewerLower)));

    const isMutual =
      !isPlatformPost &&
      (item?.is_mutual === true ||
        isMutualTarget ||
        Boolean(rawEmail && mutualSet.has(rawEmail)));

    const cloned: Record<string, any> = { ...item };
    for (const field of PUBLIC_FEED_STRIPPED_FIELDS) {
      delete cloned[field];
    }
    delete cloned.retarget_spec;
    delete cloned.saved_audience_enrolled;
    if (pubKey) cloned.publisher_key = pubKey;

    const cleanProfile = matchedProfile
      ? sanitizePublicPublisherProfile(matchedProfile, pubKey || undefined)
      : null;
    const neutralLabel = isPlatformPost ? "Paayh" : "Member";
    const cleanBrandCandidate = (val: unknown): string => {
      if (typeof val !== "string") return "";
      const cleaned = val.trim().replace(/^@+/, "").trim();
      if (!cleaned || isEmailLikeString(cleaned) || /^enc:v[12]:/.test(cleaned)) {
        return "";
      }
      return cleaned;
    };
    const cleanCustomBrand =
      cleanBrandCandidate(item?.custom_brand_name) ||
      cleanBrandCandidate(item?.custom_sponsor_name);
    const resolvedName = isPlatformPost
      ? cleanCustomBrand || neutralLabel
      : cleanProfile?.business_name ||
        cleanProfile?.firstName ||
        cleanProfile?.username ||
        (typeof item?.author_name === "string" &&
        !isEmailLikeString(item.author_name) &&
        !/^enc:v[12]:/.test(item.author_name)
          ? item.author_name.trim()
          : "") ||
        neutralLabel;
    const cleanCustomLogo =
      typeof item?.custom_logo_url === "string" && item.custom_logo_url.trim()
        ? item.custom_logo_url.trim()
        : typeof item?.custom_sponsor_logo === "string" && item.custom_sponsor_logo.trim()
        ? item.custom_sponsor_logo.trim()
        : "";
    const resolvedHandle = isPlatformPost
      ? cleanBrandCandidate(item?.custom_sponsor_handle)
      : cleanProfile?.username ||
        (typeof item?.author_handle === "string" &&
        !isEmailLikeString(item.author_handle) &&
        !/^enc:v[12]:/.test(item.author_handle)
          ? item.author_handle.trim().replace(/^@+/, "")
          : "");

    if (isPlatformPost && normalizedStyle === "plain") {
      delete cloned.author_name;
      delete cloned.author_handle;
      delete cloned.author_avatar;
      delete cloned.author_gender;
      delete cloned.author_verified;
      delete cloned.custom_brand_name;
      delete cloned.custom_sponsor_name;
      delete cloned.custom_sponsor_handle;
      delete cloned.custom_logo_url;
      delete cloned.custom_sponsor_logo;
    } else if (isPlatformPost) {
      cloned.author_name = resolvedName;
      if (cleanCustomBrand) {
        cloned.custom_brand_name = cleanCustomBrand;
        cloned.custom_sponsor_name = cleanCustomBrand;
      } else {
        delete cloned.custom_brand_name;
        delete cloned.custom_sponsor_name;
      }
      if (resolvedHandle) {
        cloned.author_handle = resolvedHandle;
        cloned.custom_sponsor_handle = resolvedHandle;
      } else {
        delete cloned.author_handle;
        delete cloned.custom_sponsor_handle;
      }
      if (cleanCustomLogo) {
        cloned.author_avatar = cleanCustomLogo;
      } else {
        delete cloned.author_avatar;
        delete cloned.custom_logo_url;
        delete cloned.custom_sponsor_logo;
      }
      delete cloned.author_gender;
      if (cloned.author_verified === undefined) {
        cloned.author_verified = true;
      }
    } else {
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
    }

    cloned.is_own_ad = isOwnAd;
    cloned.is_platform_post = isPlatformPost;
    cloned.is_mutual = isMutual;
    cloned.is_mutual_target = isMutualTarget;
    if (isMutual || isPlatformPost) {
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
  const safeFirst = decryptedFirst || (safeUsername || safeBiz ? "" : "Member");
  return {
    publisher_key: getOpaquePublisherKey(p.email),
    username: safeUsername,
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
  const uniqueRequestedLowers = Array.from(lowerRequested);
  if (missingPublisherEmails.length === 0 && uniqueRequestedLowers.length === 0) return;

  // Check active tombstones (respecting Step 6 rejoined_at via isTombstoneRowActive) + Redis flags
  // even when profile metadata is already warm in L1.
  const blockCheckEmails = uniqueRequestedLowers.filter((em) => {
    const cachedBlk = l1BlockedPublishersCache.get(em);
    return !cachedBlk || Date.now() >= cachedBlk.expiresAt;
  });

  const redisBlockedSet = new Set<string>();
  let tombstoneResult: { set: Set<string>; errored: boolean } = { set: new Set<string>(), errored: false };
  if (blockCheckEmails.length > 0) {
    const hasMget = isRedisReady() && typeof (redisConnection as any).mget === "function";
    const redisFlagKeys = hasMget
      ? [
          ...blockCheckEmails.map((e) => `deactivated:${e}`),
          ...blockCheckEmails.map((e) => `perm_banned:${e}`),
        ]
      : [];
    const [deactRes, redisFlags] = await Promise.all([
      fetchActiveDeactivatedEmailSet(supabaseReadOnly, blockCheckEmails),
      hasMget
        ? Promise.resolve((redisConnection as any).mget(...redisFlagKeys)).catch(() => null)
        : Promise.resolve(null),
    ]);
    tombstoneResult = deactRes;
    if (Array.isArray(redisFlags) && redisFlags.length === redisFlagKeys.length) {
      const half = blockCheckEmails.length;
      blockCheckEmails.forEach((em, idx) => {
        if (redisFlags[idx] || redisFlags[idx + half]) {
          redisBlockedSet.add(em);
        }
      });
    }
    const shortBlockExp = Date.now() + 60 * 1000;
    for (const em of blockCheckEmails) {
      if (tombstoneResult.set.has(em) || redisBlockedSet.has(em)) {
        setL1BoundedCache(l1BlockedPublishersCache, em, {
          blocked: true,
          expiresAt: shortBlockExp,
        });
      }
    }
  }

  if (missingPublisherEmails.length === 0) {
    if (tombstoneResult.errored) {
      const failSafeExp = Date.now() + 5 * 1000;
      for (const em of blockCheckEmails) {
        if (!tombstoneResult.set.has(em) && !redisBlockedSet.has(em)) {
          setL1BoundedCache(l1BlockedPublishersCache, em, {
            blocked: true,
            expiresAt: failSafeExp,
          });
        }
      }
    } else {
      const cleanBlockExp = Date.now() + 60 * 1000;
      for (const em of blockCheckEmails) {
        if (!tombstoneResult.set.has(em) && !redisBlockedSet.has(em)) {
          setL1BoundedCache(l1BlockedPublishersCache, em, {
            blocked: false,
            expiresAt: cleanBlockExp,
          });
        }
      }
    }
    return;
  }

  const baseSelectCols =
    'email, username, business_name, "firstName", "lastName", "profileImage", gender, bio, location, country, created_at, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, affiliate_role, ad_account_status';
  const selectColsWithBanUntil = `${baseSelectCols}, ad_ban_until`;

  let profiles: any[] | null = null;
  let profilesError: any = null;
  try {
    let res: any = await supabaseReadOnly
      .from("users")
      .select(selectColsWithBanUntil)
      .in("email", missingPublisherEmails);
    if (res?.error && isMissingColumnError(res.error)) {
      res = await supabaseReadOnly
        .from("users")
        .select(baseSelectCols)
        .in("email", missingPublisherEmails);
    }
    profiles = res?.data ?? null;
    profilesError = res?.error ?? null;
  } catch (err) {
    profilesError = err;
  }

  const allRows: any[] = !profilesError && Array.isArray(profiles) ? [...profiles] : [];
  const pubExp = Date.now() + 5 * 60 * 1000;
  const failSafeExp = Date.now() + 5 * 1000;
  const foundLowers = new Set<string>();

  if (allRows.length > 0) {
    allRows.forEach((p: any) => {
      if (p?.email) {
        const lower = String(p.email).toLowerCase().trim();
        foundLowers.add(lower);
        const isBlocked =
          isAdvertiserAccountBlocked(p) ||
          tombstoneResult.set.has(lower) ||
          redisBlockedSet.has(lower);
        if (isBlocked) {
          setL1BoundedCache(l1BlockedPublishersCache, lower, {
            blocked: true,
            expiresAt: pubExp,
          });
        } else if (tombstoneResult.errored) {
          // Do not cache blocked=false across transient deactivated_users DB errors; fail safely briefly.
          setL1BoundedCache(l1BlockedPublishersCache, lower, {
            blocked: true,
            expiresAt: failSafeExp,
          });
        } else {
          setL1BoundedCache(l1BlockedPublishersCache, lower, {
            blocked: false,
            expiresAt: pubExp,
          });
        }
        const formatted = formatPublisherProfile(p);
        profilesMap[lower] = formatted;
        setL1BoundedCache(l1PublisherProfilesCache, lower, {
          profile: formatted,
          expiresAt: pubExp,
        });
      }
    });
  }

  // Fail safely for missing/errored lookups without caching blocked=false
  if (profilesError || tombstoneResult.errored) {
    for (const em of blockCheckEmails) {
      if (foundLowers.has(em) || tombstoneResult.set.has(em) || redisBlockedSet.has(em)) continue;
      setL1BoundedCache(l1BlockedPublishersCache, em, {
        blocked: true,
        expiresAt: failSafeExp,
      });
    }
  }
}
