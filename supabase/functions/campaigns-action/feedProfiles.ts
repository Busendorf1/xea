import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { isAdminEmail } from "../_shared/cors.ts";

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
const edgePublisherProfileCache = new Map<
  string,
  { profile: Record<string, unknown>; expiresAt: number }
>();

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
  const missingEmails: string[] = [];
  for (const lower of uniqueLower) {
    const cached = edgePublisherProfileCache.get(lower);
    if (cached && cached.expiresAt > now) {
      edgePublisherProfileCache.delete(lower);
      edgePublisherProfileCache.set(lower, cached);
      const pubKey = String(cached.profile.publisher_key || "");
      if (pubKey) {
        profilesMap[pubKey] = cached.profile;
        continue;
      }
    } else if (cached) {
      edgePublisherProfileCache.delete(lower);
    }
    missingEmails.push(lower);
  }

  if (missingEmails.length === 0) return profilesMap;

  const selectCols =
    'email, username, business_name, "firstName", "lastName", "profileImage", gender, bio, location, country, created_at, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, affiliate_role';

  const { data: exactRows } = await supabase
    .from("users")
    .select(selectCols)
    .in("email", missingEmails);

  for (const p of exactRows || []) {
    const lower = String(p.email || "").toLowerCase().trim();
    if (!lower) continue;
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
    const profileObj: Record<string, unknown> = {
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
    };
    profilesMap[pubKey] = profileObj;

    if (edgePublisherProfileCache.has(lower)) {
      edgePublisherProfileCache.delete(lower);
    } else if (edgePublisherProfileCache.size >= MAX_EDGE_PROFILE_CACHE) {
      const oldest = edgePublisherProfileCache.keys().next().value;
      if (oldest) edgePublisherProfileCache.delete(oldest);
    }
    edgePublisherProfileCache.set(lower, {
      profile: profileObj,
      expiresAt: Date.now() + EDGE_PROFILE_CACHE_TTL_MS,
    });
  }

  return profilesMap;
}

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
      const isOwnAd = Boolean(viewerLower && rawEmail && rawEmail === viewerLower);
      const isPlatformPost = Boolean(
        item?.is_admin_post ||
          (rawEmail && isAdminEmail(rawEmail)) ||
          item?.ad_type === "admin_broadcast",
      );
      const rawMutualTargets = parseMutualTargetsEdge(item?.mutual_targets);
      const isMutualTarget =
        item?.is_mutual_target === true ||
        Boolean(
          viewerLower &&
            rawMutualTargets.some((t: unknown) => String(t || "").toLowerCase().trim() === viewerLower),
        );
      const isMutual =
        item?.is_mutual === true ||
        isMutualTarget ||
        Boolean(rawEmail && mutualSet.has(rawEmail));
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
      delete cloned.user_email;
      delete cloned.email;
      delete cloned.mutual_targets;
      delete cloned.target_user_emails;
      delete cloned.target_behavior_segments;
      if (pubKey) cloned.publisher_key = pubKey;

      const neutralFallbackName = isPlatformPost
        ? "Paayh"
        : item?.ad_type === "business" || item?.ad_type === "product_sales"
          ? "Sponsor"
          : "Member";
      const resolvedName =
        profBiz ||
        profFirst ||
        profUser ||
        (typeof item?.author_name === "string" &&
        !isEmailLikeEdge(item.author_name) &&
        !/^enc:v[12]:/.test(String(item.author_name))
          ? String(item.author_name).trim()
          : "") ||
        neutralFallbackName;
      const resolvedHandle =
        profUser ||
        (typeof item?.author_handle === "string" &&
        !isEmailLikeEdge(item.author_handle) &&
        !/^enc:v[12]:/.test(String(item.author_handle))
          ? String(item.author_handle).trim().replace(/^@+/, "")
          : "") ||
        "";

      if (resolvedName && !cloned.author_name) cloned.author_name = resolvedName;
      if (resolvedHandle && !cloned.author_handle) cloned.author_handle = resolvedHandle;
      if (profAvatar && !cloned.author_avatar) cloned.author_avatar = profAvatar;
      if (typeof matchedProfile?.monetized === "boolean" && cloned.author_verified === undefined) {
        cloned.author_verified = matchedProfile.monetized;
      }
      if (typeof matchedProfile?.gender === "string" && matchedProfile.gender && !cloned.author_gender) {
        cloned.author_gender = matchedProfile.gender;
      }

      cloned.is_own_ad = isOwnAd;
      cloned.is_platform_post = isPlatformPost;
      cloned.is_mutual = isMutual;
      cloned.is_mutual_target = isMutualTarget;
      if (isMutual) {
        cloned.display_mutual_button = false;
      }
      if (isPlatformPost) cloned.is_admin_post = true;
      return cloned as T;
    }),
  );
}

export async function signEarnTokenEdge(
  adId: string,
  viewerEmail: string,
  servedAt: number,
  scope: "feed" | "bookmark" | "shared" = "feed",
): Promise<string | null> {
  const secret =
    Deno.env.get("EARN_TOKEN_SECRET") ||
    Deno.env.get("AUTH0_SECRET") ||
    Deno.env.get("NEXTAUTH_SECRET") ||
    "";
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
