import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { isAdminEmail } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";

function isEmailLikeEdge(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim().replace(/^@+/, "");
  if (!trimmed) return false;
  return trimmed.includes("@") || /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(trimmed);
}

function parseMutualTargetsEdge(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t ?? "").toLowerCase().trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((t) => String(t ?? "").toLowerCase().trim()).filter(Boolean);
        }
      } catch {
        // Fall through to Postgres array parsing
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((s) => s.trim().replace(/^["']+|["']+$/g, "").toLowerCase())
      .filter(Boolean);
  }
  return [];
}

export async function getOpaquePublisherKeyEdge(email: string | null | undefined): Promise<string> {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return "";
  if (normalized.startsWith("pub_")) return normalized;
  const bytes = new TextEncoder().encode(`paayh-pub-v1:${normalized}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
  return `pub_${hex}`;
}

const MAX_EDGE_PROFILE_CACHE = 5000;
const EDGE_PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;
const EDGE_PROFILE_REDIS_TTL_SECONDS = 300;
const SENSITIVE_PROFILE_FIELDS = [
  "passphrase",
  "wallet_pin_hash",
  "bvn_hash",
  "nin_hash",
  "password",
  "email",
  "user_email",
  "ad_account_status",
  "suspended_until",
  "ad_ban_reason",
  "_blocked",
  "blocked",
] as const;

const edgePublisherProfileCache = new Map<
  string,
  { profile: Record<string, unknown>; blocked?: boolean; expiresAt: number }
>();

const edgeBlockedPublisherCache = new Map<
  string,
  { blocked: boolean; expiresAt: number }
>();

function setBoundedEdgeCache<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
  maxEntries = MAX_EDGE_PROFILE_CACHE,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function stripSensitivePublisherProfileFields(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...raw };
  for (const field of SENSITIVE_PROFILE_FIELDS) {
    delete cleaned[field];
  }
  return cleaned;
}

export function isEdgePublisherAccountBlocked(email: string | null | undefined): boolean {
  if (!email) return false;
  const lower = String(email).toLowerCase().trim();
  const cached = edgeBlockedPublisherCache.get(lower);
  if (!cached) return false;
  if (Date.now() >= cached.expiresAt) {
    edgeBlockedPublisherCache.delete(lower);
    return false;
  }
  edgeBlockedPublisherCache.delete(lower);
  edgeBlockedPublisherCache.set(lower, cached);
  return Boolean(cached.blocked);
}

export async function hydrateEdgePublisherProfiles(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  emails: string[],
): Promise<Record<string, Record<string, unknown>>> {
  const profilesMap: Record<string, Record<string, unknown>> = {};
  const uniqueLower = Array.from(
    new Set(emails.map((e) => String(e || "").toLowerCase().trim()).filter(Boolean)),
  ).slice(0, 200);
  if (uniqueLower.length === 0) return profilesMap;

  const now = Date.now();
  const missingFromL1: string[] = [];
  for (const lower of uniqueLower) {
    const cached = edgePublisherProfileCache.get(lower);
    if (cached && cached.expiresAt > now) {
      edgePublisherProfileCache.delete(lower);
      edgePublisherProfileCache.set(lower, cached);
      if (cached.blocked) {
        continue;
      }
      const pubKey = String(cached.profile.publisher_key || "");
      if (pubKey) {
        profilesMap[pubKey] = cached.profile;
        continue;
      }
    } else if (cached) {
      edgePublisherProfileCache.delete(lower);
    }
    missingFromL1.push(lower);
  }

  if (missingFromL1.length === 0) return profilesMap;

  // L2 Upstash Redis batch MGET (`publisher:profile:${email}`)
  let missingEmails = missingFromL1;
  try {
    const l2Res = await upstashPipeline(
      [["MGET", ...missingFromL1.map((e) => `publisher:profile:${e}`)]],
      800,
    );
    const rawValues = l2Res?.[0]?.result;
    if (Array.isArray(rawValues) && rawValues.length === missingFromL1.length) {
      const stillMissing: string[] = [];
      const l1Exp = Date.now() + EDGE_PROFILE_CACHE_TTL_MS;
      for (let i = 0; i < missingFromL1.length; i++) {
        const lower = missingFromL1[i];
        const rawEntry = rawValues[i];
        if (typeof rawEntry !== "string" || !rawEntry) {
          stillMissing.push(lower);
          continue;
        }
        try {
          const parsed = JSON.parse(rawEntry) as Record<string, unknown> | null;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            stillMissing.push(lower);
            continue;
          }
          const status = String(parsed.ad_account_status || "").toLowerCase().trim();
          const isBlocked =
            parsed._blocked === true ||
            parsed.blocked === true ||
            status === "deactivated" ||
            status === "perm_banned";
          const safeProfile = stripSensitivePublisherProfileFields(parsed);
          const pubKey =
            (typeof safeProfile.publisher_key === "string" && safeProfile.publisher_key.trim()) ||
            (await getOpaquePublisherKeyEdge(lower));
          safeProfile.publisher_key = pubKey;

          setBoundedEdgeCache(edgeBlockedPublisherCache, lower, {
            blocked: isBlocked,
            expiresAt: l1Exp,
          });
          setBoundedEdgeCache(edgePublisherProfileCache, lower, {
            profile: safeProfile,
            blocked: isBlocked,
            expiresAt: l1Exp,
          });
          if (!isBlocked && pubKey) {
            profilesMap[pubKey] = safeProfile;
          }
        } catch {
          stillMissing.push(lower);
        }
      }
      missingEmails = stillMissing;
    }
  } catch {
    // Non-fatal: fall through to DB query for all missingFromL1
  }

  if (missingEmails.length === 0) return profilesMap;

  const selectCols =
    'email, username, business_name, "firstName", "lastName", "profileImage", gender, bio, location, country, created_at, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, affiliate_role, ad_account_status';

  const { data: exactRows, error: exactErr } = await supabase
    .from("users")
    .select(selectCols)
    .in("email", missingEmails);

  if (exactErr || !Array.isArray(exactRows) || exactRows.length === 0) {
    return profilesMap;
  }

  const redisWriteCommands: Array<Array<string | number>> = [];
  const l1Exp = Date.now() + EDGE_PROFILE_CACHE_TTL_MS;

  for (const p of exactRows) {
    const lower = String(p.email || "").toLowerCase().trim();
    if (!lower) continue;
    const status = String(p.ad_account_status || "active").toLowerCase().trim();
    const isBlocked = status === "deactivated" || status === "perm_banned";
    const pubKey = await getOpaquePublisherKeyEdge(lower);
    const rawFirst =
      typeof p.firstName === "string"
        ? ((await decryptSensitiveFieldEdge(p.firstName)) || "").trim()
        : "";
    const decFirst =
      rawFirst && !/^enc:v[12]:/.test(rawFirst) && !isEmailLikeEdge(rawFirst) ? rawFirst : "";
    const rawUsername = typeof p.username === "string" ? p.username.trim().replace(/^@+/, "") : "";
    const safeUsername = rawUsername && !isEmailLikeEdge(rawUsername) ? rawUsername : "";
    const rawBiz = typeof p.business_name === "string" ? p.business_name.trim() : "";
    const safeBiz = rawBiz && !isEmailLikeEdge(rawBiz) ? rawBiz : "";
    const safeFirst = decFirst || safeBiz || (safeUsername ? "" : "Member");
    const hasCancelled = Boolean(p.has_cancelled_monetization);
    const isExempt = Boolean(p.is_career || p.is_affiliate || isAdminEmail(lower));
    const dbMonetized =
      p.monetized === true ||
      ["true", "yes", "1", "t"].includes(String(p.monetized || "").toLowerCase().trim());
    const clicks = Number(p.monetization_clicks || 0);
    const profileObj = stripSensitivePublisherProfileFields({
      publisher_key: pubKey,
      username: safeUsername,
      business_name: safeBiz,
      firstName: safeFirst,
      profileImage: p.profileImage || "",
      gender: p.gender || "",
      bio: p.bio || "",
      location: p.location || "",
      country: p.country || "",
      created_at: p.created_at || "",
      monetized: !hasCancelled && (isExempt || dbMonetized || clicks >= 500),
      is_career: Boolean(p.is_career),
      is_affiliate: Boolean(p.is_affiliate),
      affiliate_role: p.affiliate_role || null,
      isExemptFromBarriersAndInactivity: isExempt,
    });

    setBoundedEdgeCache(edgeBlockedPublisherCache, lower, {
      blocked: isBlocked,
      expiresAt: l1Exp,
    });
    setBoundedEdgeCache(edgePublisherProfileCache, lower, {
      profile: profileObj,
      blocked: isBlocked,
      expiresAt: l1Exp,
    });

    if (!isBlocked) {
      profilesMap[pubKey] = profileObj;
    }

    const redisPayload = isBlocked
      ? { ...profileObj, _blocked: true }
      : profileObj;
    redisWriteCommands.push([
      "SET",
      `publisher:profile:${lower}`,
      JSON.stringify(redisPayload),
      "EX",
      EDGE_PROFILE_REDIS_TTL_SECONDS,
    ]);
  }

  if (redisWriteCommands.length > 0) {
    upstashPipeline(redisWriteCommands, 1000).catch(() => null);
  }

  return profilesMap;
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

export async function sanitizeEdgePublicFeedItems<T extends Record<string, unknown>>(
  items: T[],
  viewerEmail?: string | null,
  viewerMutuals?: string[] | null,
  profilesMap?: Record<string, Record<string, unknown>> | null,
): Promise<T[]> {
  const viewerLower = String(viewerEmail || "").toLowerCase().trim();
  const mutualSet = new Set(
    (viewerMutuals || []).map((m) => String(m || "").toLowerCase().trim()).filter(Boolean),
  );
  return Promise.all(
    (items || []).map(async (item) => {
      const rawEmail = String(item?.user_email || item?.email || "").toLowerCase().trim();
      const pubKey =
        (typeof item?.publisher_key === "string" && item.publisher_key.trim()) ||
        (rawEmail ? await getOpaquePublisherKeyEdge(rawEmail) : "");
      const isOwnAd =
        item?.is_own_ad === true ||
        Boolean(viewerLower && rawEmail && rawEmail === viewerLower);
      const hasCpiField =
        item?.cost_per_impression !== undefined && item?.cost_per_impression !== null;
      const hasImpressionsField =
        item?.impressions !== undefined && item?.impressions !== null;
      const isHighlightItem = Boolean(
        item?.is_highlight || item?.isHighlightAd || item?.feedType === "highlight",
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
            isUnpaidByBudget,
        );
      const rawMutualTargets = parseMutualTargetsEdge(item?.mutual_targets);
      const isMutualTarget =
        !isPlatformPost &&
        (item?.is_mutual_target === true ||
          Boolean(
            viewerLower &&
              rawMutualTargets.some((t: unknown) => String(t || "").toLowerCase().trim() === viewerLower),
          ));
      const isMutual =
        !isPlatformPost &&
        (item?.is_mutual === true ||
          isMutualTarget ||
          Boolean(rawEmail && mutualSet.has(rawEmail)));
      const matchedProfile =
        (pubKey && profilesMap?.[pubKey]) ||
        (rawEmail && profilesMap?.[rawEmail]) ||
        null;
      const profBiz =
        typeof matchedProfile?.business_name === "string" ? matchedProfile.business_name.trim() : "";
      const profFirst =
        typeof matchedProfile?.firstName === "string" ? matchedProfile.firstName.trim() : "";
      const profUser =
        typeof matchedProfile?.username === "string"
          ? matchedProfile.username.trim().replace(/^@+/, "")
          : "";
      const profAvatar =
        typeof matchedProfile?.profileImage === "string" ? matchedProfile.profileImage.trim() : "";

      const cloned: Record<string, unknown> = { ...item };
      for (const field of PUBLIC_FEED_STRIPPED_FIELDS) {
        delete cloned[field];
      }
      delete cloned.retarget_spec;
      delete cloned.saved_audience_enrolled;
      if (pubKey) cloned.publisher_key = pubKey;

      const neutralFallbackName = isPlatformPost
        ? "Paayh"
        : item?.ad_type === "business" || item?.ad_type === "product_sales"
          ? "Sponsor"
          : "Member";
      const cleanBrandCandidate = (val: unknown): string => {
        if (typeof val !== "string") return "";
        const cleaned = String(val).trim().replace(/^@+/, "").trim();
        if (!cleaned || isEmailLikeEdge(cleaned) || /^enc:v[12]:/.test(cleaned)) {
          return "";
        }
        return cleaned;
      };
      const cleanCustomBrand =
        cleanBrandCandidate(item?.custom_brand_name) ||
        cleanBrandCandidate(item?.custom_sponsor_name);
      const resolvedName = isPlatformPost
        ? cleanCustomBrand || neutralFallbackName
        : profBiz ||
          profFirst ||
          profUser ||
          (typeof item?.author_name === "string" &&
          !isEmailLikeEdge(item.author_name) &&
          !/^enc:v[12]:/.test(String(item.author_name))
            ? String(item.author_name).trim()
            : "") ||
          neutralFallbackName;
      const cleanCustomLogo =
        typeof item?.custom_logo_url === "string" && item.custom_logo_url.trim()
          ? item.custom_logo_url.trim()
          : typeof item?.custom_sponsor_logo === "string" && item.custom_sponsor_logo.trim()
          ? item.custom_sponsor_logo.trim()
          : "";
      const resolvedHandle = isPlatformPost
        ? cleanBrandCandidate(item?.custom_sponsor_handle)
        : profUser ||
          (typeof item?.author_handle === "string" &&
          !isEmailLikeEdge(item.author_handle) &&
          !/^enc:v[12]:/.test(String(item.author_handle))
            ? String(item.author_handle).trim().replace(/^@+/, "")
            : "") ||
          "";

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
        if (profAvatar && !cloned.author_avatar) cloned.author_avatar = profAvatar;
        if (typeof matchedProfile?.monetized === "boolean" && cloned.author_verified === undefined) {
          cloned.author_verified = matchedProfile.monetized;
        }
        if (typeof matchedProfile?.gender === "string" && matchedProfile.gender && !cloned.author_gender) {
          cloned.author_gender = matchedProfile.gender;
        }
      }

      cloned.is_own_ad = isOwnAd;
      cloned.is_platform_post = isPlatformPost;
      cloned.is_mutual = isMutual;
      cloned.is_mutual_target = isMutualTarget;
      if (isMutual || isPlatformPost) {
        cloned.display_mutual_button = false;
      }
      if (isPlatformPost) cloned.is_admin_post = true;
      return cloned as T;
    }),
  );
}

let warnedFeedProfileEarnFallback = false;
let warnedFeedProfileEarnReuse = false;

export async function signEarnTokenEdge(
  adId: string,
  viewerEmail: string,
  servedAt: number,
  scope: "feed" | "bookmark" | "shared" = "feed",
): Promise<string | null> {
  const dedicated = (Deno.env.get("EARN_TOKEN_SECRET") || "").trim();
  let secret = dedicated !== "xea-default-auth0-secret-key-32ch" ? dedicated : "";
  if (secret) {
    const auth0Secret = (Deno.env.get("AUTH0_SECRET") || "").trim();
    const nextAuthSecret = (Deno.env.get("NEXTAUTH_SECRET") || "").trim();
    if (
      !warnedFeedProfileEarnReuse &&
      ((auth0Secret && secret === auth0Secret) ||
        (nextAuthSecret && secret === nextAuthSecret))
    ) {
      warnedFeedProfileEarnReuse = true;
      console.warn(
        "⚠️ SECURITY: EARN_TOKEN_SECRET matches AUTH0_SECRET/NEXTAUTH_SECRET in Edge feedProfiles. Rotate EARN_TOKEN_SECRET to a distinct 32+ byte secret."
      );
    }
  } else {
    secret = [
      Deno.env.get("AUTH0_SECRET"),
      Deno.env.get("NEXTAUTH_SECRET"),
    ]
      .map((v) => (v || "").trim())
      .find((v) => Boolean(v && v !== "xea-default-auth0-secret-key-32ch")) || "";
    if (secret && !warnedFeedProfileEarnFallback) {
      warnedFeedProfileEarnFallback = true;
      console.warn(
        "⚠️ DEPRECATION: EARN_TOKEN_SECRET is unset in Edge feedProfiles; temporarily falling back to AUTH0_SECRET/NEXTAUTH_SECRET. Set a dedicated EARN_TOKEN_SECRET."
      );
    }
  }
  if (!secret || !viewerEmail || !adId) return null;
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-384" },
      false,
      ["sign"],
    );
    const scopePrefix =
      scope === "bookmark" ? "bm:" : scope === "shared" ? "sh:" : "";
    const sig = await crypto.subtle.sign(
      "HMAC",
      key,
      enc.encode(`${scopePrefix}${adId}:${viewerEmail.toLowerCase().trim()}:${servedAt}`),
    );
    const hex = Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return `${scopePrefix}${hex}`;
  } catch {
    return null;
  }
}
