import { NextRequest, NextResponse } from "next/server";
import * as authHelper from "@/lib/authHelper";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import * as cacheUtils from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  computeWeakEtag,
  GLOBAL_ANN_CACHE_KEY,
  getUserNotifCacheKey,
  getUserNotifVersionKey,
  GLOBAL_ANN_VER_KEY,
  isIfNoneMatchHit,
} from "@/lib/notifications/notificationCache";
import {
  getUserBehavioralSnapshot,
  matchesBehavioralTargeting,
} from "@/lib/targeting/behavioralSegments";
import { getBookmarkSummaryForUser } from "@/lib/bookmarks/bookmarkService";
import { HIGHLIGHTS_POOL_VERSION_KEY } from "@/lib/highlights/highlightLifecycle";
import {
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";

export const dynamic = "force-dynamic";

const SYNC_SECTIONS = [
  "profile",
  "notifications",
  "bookmarks",
  "wallet",
  "campaigns",
  "highlights",
  "security",
] as const;

export type SyncSection = (typeof SYNC_SECTIONS)[number];

const VALID_SECTION_SET = new Set<string>(SYNC_SECTIONS);

const SYNC_CACHE_CONTROL = "private, no-cache, must-revalidate";
const BASE_VARY = "Cookie, Authorization, X-User-Email";

const COMPACT_PROFILE_COLUMNS =
  'id, email, balance, withdrawal, monetization_clicks, monetized, has_cancelled_monetization, mutual_count, atw_tier, is_career, is_affiliate, affiliate_role, is_agent, referral_code, suspended_until, ad_account_status, created_at, "lastUpdated"';

export interface SyncProfileDigest {
  email: string;
  balance: number;
  monetization_clicks: number;
  monetized: boolean | string;
  has_cancelled_monetization: boolean;
  mutual_count: number;
  atw_tier: string | null;
  is_career: boolean;
  is_affiliate: boolean;
  affiliate_role: string | null;
  is_agent: boolean;
  referral_code: string | null;
  suspended_until: string | null;
  cooldown_until: string | null;
  cooldown_type: "pacing_15m" | "review_hours" | null;
  lastUpdated: string | null;
  version: string;
}

export interface SyncNotificationsDigest {
  unreadCount: number;
  version: string;
}

export interface SyncBookmarksDigest {
  unreadCount: number;
  totalBookmarks: number;
  version: number;
  updatedAt: number;
  degraded?: boolean;
}

export interface SyncWalletDigest {
  balance: number;
  withdrawal: number;
  pendingPayoutsCount: number;
  version: string;
}

export interface SyncCampaignsDigest {
  queueCount: number;
  activeCount: number;
  highlightsQueueCount: number;
  highlightsActiveCount: number;
  totalCount: number;
  version: string;
}

export interface SyncHighlightsDigest {
  version: string;
}

export interface SyncSecurityDigest {
  frozen: boolean;
  transfersPaused: boolean;
  readonlyLockdown: boolean;
}

export interface AppSyncPayload {
  email: string;
  sections: SyncSection[];
  profile?: SyncProfileDigest;
  notifications?: SyncNotificationsDigest;
  bookmarks?: SyncBookmarksDigest;
  wallet?: SyncWalletDigest;
  campaigns?: SyncCampaignsDigest;
  highlights?: SyncHighlightsDigest;
  security?: SyncSecurityDigest;
  degraded?: SyncSection[];
}

function parseRequestedSections(url: URL): { sections: SyncSection[]; invalid: boolean } {
  const rawParams = url.searchParams.getAll("sections");
  if (rawParams.length === 0) {
    return { sections: [...SYNC_SECTIONS], invalid: false };
  }
  const joined = rawParams.join(",").trim();
  if (!joined) {
    return { sections: [...SYNC_SECTIONS], invalid: false };
  }
  const seen = new Set<SyncSection>();
  for (const part of joined.split(",")) {
    const clean = part.trim().toLowerCase();
    if (VALID_SECTION_SET.has(clean)) {
      seen.add(clean as SyncSection);
    }
  }
  if (seen.size === 0) {
    return { sections: [], invalid: true };
  }
  // Canonical ordering so ETag is invariant to query parameter order
  const ordered = SYNC_SECTIONS.filter((s) => seen.has(s));
  return { sections: ordered, invalid: false };
}

function buildCompactProfileDigest(
  raw: Record<string, any>,
  emailLower: string,
  liveClicksRaw: string | null,
  cooldownRaw: string | null
): SyncProfileDigest {
  const hasCancelled = isCancelledMonetizationFlag(raw.has_cancelled_monetization);
  const explicitlyDisabled = isExplicitlyDisabledMonetized(raw.monetized);
  let clicks = Math.max(0, Number(raw.monetization_clicks) || 0);
  if (liveClicksRaw !== null && liveClicksRaw !== undefined && !hasCancelled) {
    const liveClicks = Number(liveClicksRaw) || 0;
    clicks = Math.max(clicks, liveClicks);
  }
  let monetized: boolean | string = raw.monetized ?? false;
  if (hasCancelled) {
    monetized = false;
  } else if (explicitlyDisabled) {
    monetized = "no";
  } else if (clicks >= 500) {
    monetized = true;
  }

  let cooldownUntil: string | null = null;
  let cooldownType: "pacing_15m" | "review_hours" | null = null;
  if (cooldownRaw) {
    try {
      const parsed = JSON.parse(cooldownRaw);
      if (parsed?.cooldownUntil && new Date(parsed.cooldownUntil).getTime() > Date.now()) {
        cooldownUntil = String(parsed.cooldownUntil);
        cooldownType = parsed.cooldownType === "review_hours" ? "review_hours" : "pacing_15m";
      }
    } catch {}
  }
  if (!cooldownUntil && raw.suspended_until && new Date(String(raw.suspended_until)).getTime() > Date.now()) {
    cooldownUntil = String(raw.suspended_until);
    cooldownType = "review_hours";
  }

  const balance = Number.isFinite(Number(raw.balance)) ? Number(raw.balance) : 0;
  const mutualCount = Math.max(0, Number(raw.mutual_count) || 0);
  const atwTier = typeof raw.atw_tier === "string" ? raw.atw_tier : null;
  const isCareer = Boolean(raw.is_career);
  const isAffiliate = Boolean(raw.is_affiliate);
  const affiliateRole = typeof raw.affiliate_role === "string" ? raw.affiliate_role : null;
  const isAgent = Boolean(raw.is_agent);
  const referralCode = typeof raw.referral_code === "string" ? raw.referral_code : null;
  const suspendedUntil = typeof raw.suspended_until === "string" ? raw.suspended_until : null;
  const lastUpdated = typeof raw.lastUpdated === "string" ? raw.lastUpdated : null;

  const version = [
    balance,
    clicks,
    String(monetized),
    hasCancelled ? 1 : 0,
    mutualCount,
    atwTier || "",
    isCareer ? 1 : 0,
    isAffiliate ? 1 : 0,
    affiliateRole || "",
    isAgent ? 1 : 0,
    suspendedUntil || "",
    cooldownUntil || "",
    lastUpdated || "",
  ].join("|");

  return {
    email: String(raw.email || emailLower).toLowerCase().trim(),
    balance,
    monetization_clicks: clicks,
    monetized,
    has_cancelled_monetization: hasCancelled,
    mutual_count: mutualCount,
    atw_tier: atwTier,
    is_career: isCareer,
    is_affiliate: isAffiliate,
    affiliate_role: affiliateRole,
    is_agent: isAgent,
    referral_code: referralCode,
    suspended_until: suspendedUntil,
    cooldown_until: cooldownUntil,
    cooldown_type: cooldownType,
    lastUpdated,
    version,
  };
}

async function safeRedisGet(key: string): Promise<string | null> {
  if (!isRedisReady()) return null;
  try {
    const val = await redisConnection.get(key);
    return val === undefined || val === null ? null : String(val);
  } catch {
    return null;
  }
}

async function loadRawProfile(
  emailLower: string
): Promise<{ row: Record<string, any> | null; deactivated: boolean; degraded: boolean }> {
  try {
    const cached = await cacheUtils.getCachedProfile?.(emailLower);
    if (cached && typeof cached === "object") {
      if (cached.id) {
        primeUserIdCache(emailLower, String(cached.id));
      }
      if (cached.ad_account_status === "deactivated") {
        return { row: null, deactivated: true, degraded: false };
      }
      return { row: cached, deactivated: false, degraded: false };
    }
  } catch {}

  try {
    const { data, error } = await supabaseReadOnly
      .from("users")
      .select(COMPACT_PROFILE_COLUMNS)
      .eq("email", emailLower)
      .maybeSingle();
    if (error) {
      return { row: null, deactivated: false, degraded: true };
    }
    if (data && (data as Record<string, any>).id) {
      primeUserIdCache(emailLower, String((data as Record<string, any>).id));
    }
    if (data && (data as Record<string, any>).ad_account_status === "deactivated") {
      return { row: null, deactivated: true, degraded: false };
    }
    // Never write a partial column projection into the full profile cache
    return { row: (data as Record<string, any>) || null, deactivated: false, degraded: false };
  } catch {
    return { row: null, deactivated: false, degraded: true };
  }
}

async function loadGlobalAnnouncementsForSync(
  fifteenDaysAgo: string,
  gVer: string
): Promise<any[]> {
  if (isRedisReady()) {
    const cachedGlobalStr = await safeRedisGet(`${GLOBAL_ANN_CACHE_KEY}:g${gVer}`);
    if (cachedGlobalStr) {
      try {
        const parsed = JSON.parse(cachedGlobalStr);
        if (Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }
  const { data, error } = await supabaseReadOnly
    .from("global_announcements")
    .select("id, target, target_user_emails, created_at")
    .gte("created_at", fifteenDaysAgo)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) {
    throw error;
  }
  return Array.isArray(data) ? data : [];
}

async function countUnreadGlobalAnnouncementsForSync(
  emailLower: string,
  fifteenDaysAgo: string,
  gVer: string,
  profileRowPromise?: Promise<{ row: Record<string, any> | null; deactivated: boolean; degraded: boolean } | null>
): Promise<number> {
  const rawAnns = await loadGlobalAnnouncementsForSync(fifteenDaysAgo, gVer);
  if (rawAnns.length === 0) return 0;

  const [readLogsRes, profileRow] = await Promise.all([
    supabaseReadOnly
      .from("read_announcements")
      .select("announcement_id")
      .eq("user_email", emailLower)
      .limit(200),
    (async (): Promise<Record<string, any> | null> => {
      const loaded = profileRowPromise ? await profileRowPromise.catch(() => null) : null;
      if (loaded?.row && (loaded.row.created_at !== undefined || loaded.row.monetized !== undefined)) {
        return loaded.row;
      }
      const { data, error } = await supabaseReadOnly
        .from("users")
        .select("id, created_at, monetized")
        .eq("email", emailLower)
        .maybeSingle();
      if (error) throw error;
      if (data && (data as Record<string, any>).id) {
        primeUserIdCache(emailLower, String((data as Record<string, any>).id));
      }
      return (data as Record<string, any>) || null;
    })(),
  ]);

  if (readLogsRes.error) {
    throw readLogsRes.error;
  }
  if (!profileRow) return 0;

  const userSignupTime = profileRow.created_at ? new Date(profileRow.created_at).getTime() : 0;
  const isMonetized =
    profileRow.monetized === "yes" ||
    profileRow.monetized === "true" ||
    profileRow.monetized === true;

  const needsBehaviorLookup = rawAnns.some((ga) => {
    const gaTime = ga?.created_at ? new Date(ga.created_at).getTime() : 0;
    if (userSignupTime > 0 && gaTime < userSignupTime - 60_000) return false;
    const t = String(ga?.target || "all").toLowerCase().trim();
    return t !== "all" && t !== "monetized" && t !== "unmonetized" && t !== "custom_emails";
  });

  const snap = needsBehaviorLookup
    ? await getUserBehavioralSnapshot(emailLower).catch(() => null)
    : null;
  const readAnnIds = new Set(
    (Array.isArray(readLogsRes.data) ? readLogsRes.data : []).map((log: any) =>
      String(log?.announcement_id || "")
    )
  );

  let unreadGlobals = 0;
  for (const ga of rawAnns) {
    if (!ga?.id || readAnnIds.has(String(ga.id))) continue;
    const gaTime = ga?.created_at ? new Date(ga.created_at).getTime() : 0;
    if (userSignupTime > 0 && gaTime < userSignupTime - 60_000) continue;
    const normTarget = String(ga?.target || "all").toLowerCase().trim();
    let matched = false;
    if (normTarget === "all") {
      matched = true;
    } else if (normTarget === "custom_emails") {
      matched = matchesBehavioralTargeting({
        targetEmails: Array.isArray(ga.target_user_emails) ? ga.target_user_emails : [],
        viewerEmail: emailLower,
        isMonetized,
      });
    } else {
      matched = matchesBehavioralTargeting({
        segments: [normTarget],
        targetEmails: Array.isArray(ga.target_user_emails) ? ga.target_user_emails : null,
        viewerEmail: emailLower,
        isMonetized,
        snapshot: snap,
      });
    }
    if (matched) unreadGlobals += 1;
  }
  return unreadGlobals;
}

async function loadNotificationsDigest(
  emailLower: string,
  profileRowPromise?: Promise<{ row: Record<string, any> | null; deactivated: boolean; degraded: boolean } | null>
): Promise<SyncNotificationsDigest> {
  const [uVerRaw, gVerRaw] = await Promise.all([
    safeRedisGet(getUserNotifVersionKey(emailLower)),
    safeRedisGet(GLOBAL_ANN_VER_KEY),
  ]);
  const uVer = uVerRaw || "0";
  const gVer = gVerRaw || "0";
  const version = `${uVer}:${gVer}`;

  if (isRedisReady()) {
    const versionedKey = `${getUserNotifCacheKey(emailLower)}:u${uVer}:g${gVer}`;
    const cachedPayload = await safeRedisGet(versionedKey);
    if (cachedPayload) {
      try {
        const parsed = JSON.parse(cachedPayload);
        const items = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.items)
          ? parsed.items
          : null;
        if (items) {
          const unreadCount = items.reduce(
            (acc: number, n: any) => (n && n.read === false ? acc + 1 : acc),
            0
          );
          return { unreadCount, version };
        }
      } catch {}
    }
  }

  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const userId = await resolveUserIdByEmail(emailLower);
  let privCountQuery = supabaseReadOnly
    .from("notifications")
    .select("id", { count: "exact", head: true });
  privCountQuery = userId
    ? privCountQuery.eq("user_id", userId)
    : privCountQuery.eq("user_email", emailLower);
  const [privRes, unreadGlobalsCount] = await Promise.all([
    privCountQuery
      .eq("read", false)
      .gte("created_at", fifteenDaysAgo),
    countUnreadGlobalAnnouncementsForSync(emailLower, fifteenDaysAgo, gVer, profileRowPromise),
  ]);
  if (privRes.error) {
    throw privRes.error;
  }
  return {
    unreadCount: Math.max(0, Number(privRes.count || 0)) + Math.max(0, unreadGlobalsCount),
    version,
  };
}

async function loadBookmarksDigest(emailLower: string): Promise<SyncBookmarksDigest> {
  const summary = await getBookmarkSummaryForUser(emailLower);
  // Strictly compact — never emit bookmarkedAdIds or bookmarkedMap arrays in /api/sync
  const digest: SyncBookmarksDigest = {
    unreadCount: Math.max(0, Number(summary?.unreadCount || 0)),
    totalBookmarks: Math.max(0, Number(summary?.totalBookmarks || 0)),
    version: Number(summary?.version ?? 1),
    updatedAt: Number(summary?.updatedAt ?? 0),
  };
  if (summary?.degraded) {
    digest.degraded = true;
  }
  return digest;
}

async function loadPendingPayoutsCount(emailLower: string): Promise<number> {
  const { count, error } = await supabaseReadOnly
    .from("withdrawals")
    .select("id", { count: "exact", head: true })
    .eq("user_email", emailLower)
    .in("status", ["pending", "processing"]);
  if (error) {
    throw error;
  }
  return Math.max(0, Number(count || 0));
}

async function loadCampaignsDigest(emailLower: string): Promise<SyncCampaignsDigest> {
  try {
    const cached: any = await cacheUtils.getCachedUserCampaigns?.(emailLower);
    if (cached && typeof cached === "object") {
      const src = cached.__rawCampaignCacheV2 && cached.base ? cached.base : cached;
      const queueCount = Array.isArray(src.adsQueue) ? src.adsQueue.length : 0;
      const activeCount = Array.isArray(src.adsActive) ? src.adsActive.length : 0;
      const highlightsQueueCount = Array.isArray(src.highlightsQueue)
        ? src.highlightsQueue.length
        : 0;
      const highlightsActiveCount = Array.isArray(src.highlightsActive)
        ? src.highlightsActive.length
        : 0;
      const totalCount =
        queueCount + activeCount + highlightsQueueCount + highlightsActiveCount;
      return {
        queueCount,
        activeCount,
        highlightsQueueCount,
        highlightsActiveCount,
        totalCount,
        version: `${queueCount}:${activeCount}:${highlightsQueueCount}:${highlightsActiveCount}`,
      };
    }
  } catch {}

  const userId = await resolveUserIdByEmail(emailLower);
  let adsActiveCountQuery = supabaseReadOnly
    .from("addsactive")
    .select("id", { count: "exact", head: true });
  adsActiveCountQuery = userId
    ? adsActiveCountQuery.eq("user_id", userId)
    : adsActiveCountQuery.eq("user_email", emailLower);

  const [adsQRes, adsARes, hlQRes, hlARes] = await Promise.all([
    supabaseReadOnly
      .from("adds")
      .select("id", { count: "exact", head: true })
      .eq("user_email", emailLower)
      .is("completed_at", null),
    adsActiveCountQuery,
    supabaseReadOnly
      .from("news")
      .select("id", { count: "exact", head: true })
      .eq("user_email", emailLower),
    supabaseReadOnly
      .from("newsactive")
      .select("id", { count: "exact", head: true })
      .eq("user_email", emailLower),
  ]);

  if (adsQRes.error || adsARes.error || hlQRes.error || hlARes.error) {
    throw adsQRes.error || adsARes.error || hlQRes.error || hlARes.error;
  }

  const queueCount = Math.max(0, Number(adsQRes.count || 0));
  const activeCount = Math.max(0, Number(adsARes.count || 0));
  const highlightsQueueCount = Math.max(0, Number(hlQRes.count || 0));
  const highlightsActiveCount = Math.max(0, Number(hlARes.count || 0));
  const totalCount = queueCount + activeCount + highlightsQueueCount + highlightsActiveCount;

  return {
    queueCount,
    activeCount,
    highlightsQueueCount,
    highlightsActiveCount,
    totalCount,
    version: `${queueCount}:${activeCount}:${highlightsQueueCount}:${highlightsActiveCount}`,
  };
}

async function loadSecurityDigest(emailLower: string): Promise<SyncSecurityDigest> {
  const isTrue = (v: string | null) =>
    v !== null && ["true", "1", "yes"].includes(v.trim().toLowerCase());
  const readDurableLockdown = async (): Promise<boolean> => {
    try {
      const { readReadonlyLockdownState } = await import("@/lib/security/readonlyLockdown");
      return await readReadonlyLockdownState();
    } catch {
      return false;
    }
  };

  if (!isRedisReady()) {
    return {
      frozen: false,
      transfersPaused: false,
      readonlyLockdown: await readDurableLockdown(),
    };
  }
  const [frozenRaw, pausedRaw, lockdownRaw] = await Promise.all([
    safeRedisGet(`user:frozen:${emailLower}`),
    safeRedisGet("system:transfers_paused"),
    safeRedisGet("system:readonly_lockdown"),
  ]);
  const readonlyLockdown =
    lockdownRaw !== null ? isTrue(lockdownRaw) : await readDurableLockdown();
  return {
    frozen: isTrue(frozenRaw),
    transfersPaused: isTrue(pausedRaw),
    readonlyLockdown,
  };
}

export async function GET(req: NextRequest) {
  try {
    let email: string | null = null;
    let getEmailWithBlockInfoFn: typeof authHelper.getAuthenticatedEmailWithBlockInfo | undefined;
    try {
      getEmailWithBlockInfoFn = authHelper.getAuthenticatedEmailWithBlockInfo;
    } catch {}

    if (typeof getEmailWithBlockInfoFn === "function") {
      const authRes = await getEmailWithBlockInfoFn(req, { allowMobileHeader: true });
      if (authRes.blocked) {
        return NextResponse.json(
          {
            code: "ACCOUNT_BLOCKED",
            blocked: true,
            blockType: authRes.blocked.blockType || "permanent",
            blockedUntil: authRes.blocked.blockedUntil ?? null,
            reason: authRes.blocked.reason ?? null,
            error:
              authRes.blocked.message ||
              "Your account is currently blocked from accessing Paayh.",
          },
          { status: 403, headers: { "Cache-Control": SYNC_CACHE_CONTROL, Vary: BASE_VARY } }
        );
      }
      email = authRes.email;
    } else {
      email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    }

    if (!email) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: { "Cache-Control": SYNC_CACHE_CONTROL, Vary: BASE_VARY } }
      );
    }

    const emailLower = email.toLowerCase().trim();

    let isEmailDeactivatedFn: typeof authHelper.isEmailDeactivated | undefined;
    try {
      isEmailDeactivatedFn = authHelper.isEmailDeactivated;
    } catch {}
    if (typeof isEmailDeactivatedFn === "function" && (await isEmailDeactivatedFn(emailLower))) {
      await cacheUtils.invalidateCachedProfile?.(emailLower).catch(() => {});
      return NextResponse.json(
        { error: "Account has been permanently deactivated.", deactivated: true },
        { status: 403, headers: { "Cache-Control": SYNC_CACHE_CONTROL, Vary: BASE_VARY } }
      );
    }

    const rateLimit = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "sync_get",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const url = new URL(req.url);
    const { sections, invalid } = parseRequestedSections(url);
    if (invalid) {
      return NextResponse.json(
        { error: "No valid sync sections requested." },
        { status: 400, headers: { "Cache-Control": SYNC_CACHE_CONTROL, Vary: BASE_VARY } }
      );
    }

    const want = new Set<SyncSection>(sections);
    const needProfileRow = want.has("profile") || want.has("wallet");

    const profileRowPromise = needProfileRow ? loadRawProfile(emailLower) : Promise.resolve(null);

    // Batch all requested sub-section reads concurrently; failures stay isolated per section
    const [
      profileRes,
      liveClicksRes,
      cooldownRes,
      notificationsRes,
      bookmarksRes,
      pendingPayoutsRes,
      campaignsRes,
      highlightsVerRes,
      securityRes,
    ] = await Promise.allSettled([
      profileRowPromise,
      needProfileRow ? safeRedisGet(`user:live_clicks:v2:${emailLower}`) : Promise.resolve(null),
      needProfileRow ? safeRedisGet(`user:cooldown:${emailLower}`) : Promise.resolve(null),
      want.has("notifications")
        ? loadNotificationsDigest(emailLower, needProfileRow ? profileRowPromise : undefined)
        : Promise.resolve(null),
      want.has("bookmarks") ? loadBookmarksDigest(emailLower) : Promise.resolve(null),
      want.has("wallet") ? loadPendingPayoutsCount(emailLower) : Promise.resolve(null),
      want.has("campaigns") ? loadCampaignsDigest(emailLower) : Promise.resolve(null),
      want.has("highlights") ? safeRedisGet(HIGHLIGHTS_POOL_VERSION_KEY) : Promise.resolve(null),
      want.has("security") ? loadSecurityDigest(emailLower) : Promise.resolve(null),
    ]);

    if (profileRes.status === "fulfilled" && profileRes.value?.deactivated) {
      await cacheUtils.invalidateCachedProfile?.(emailLower).catch(() => {});
      return NextResponse.json(
        { error: "Account has been permanently deactivated.", deactivated: true },
        { status: 403, headers: { "Cache-Control": SYNC_CACHE_CONTROL, Vary: BASE_VARY } }
      );
    }

    const degraded: SyncSection[] = [];
    const payload: AppSyncPayload = {
      email: emailLower,
      sections,
    };

    const rawProfileRow =
      profileRes.status === "fulfilled" && profileRes.value?.row ? profileRes.value.row : null;
    const profileDegraded =
      profileRes.status === "rejected" || Boolean(profileRes.value?.degraded);
    const liveClicksRaw = liveClicksRes.status === "fulfilled" ? liveClicksRes.value : null;
    const cooldownRaw = cooldownRes.status === "fulfilled" ? cooldownRes.value : null;

    if (want.has("profile")) {
      if (rawProfileRow && !profileDegraded) {
        payload.profile = buildCompactProfileDigest(
          rawProfileRow,
          emailLower,
          liveClicksRaw,
          cooldownRaw
        );
      } else {
        degraded.push("profile");
      }
    }

    if (want.has("notifications")) {
      if (notificationsRes.status === "fulfilled" && notificationsRes.value) {
        payload.notifications = notificationsRes.value;
      } else {
        degraded.push("notifications");
      }
    }

    if (want.has("bookmarks")) {
      if (bookmarksRes.status === "fulfilled" && bookmarksRes.value) {
        payload.bookmarks = bookmarksRes.value;
        if (bookmarksRes.value.degraded) {
          degraded.push("bookmarks");
        }
      } else {
        degraded.push("bookmarks");
      }
    }

    if (want.has("wallet")) {
      if (profileDegraded || !rawProfileRow) {
        degraded.push("wallet");
      } else {
        const balance = Number.isFinite(Number(rawProfileRow.balance))
          ? Number(rawProfileRow.balance)
          : 0;
        const withdrawal = Number.isFinite(Number(rawProfileRow.withdrawal))
          ? Number(rawProfileRow.withdrawal)
          : 0;
        const pendingPayoutsCount =
          pendingPayoutsRes.status === "fulfilled" &&
          typeof pendingPayoutsRes.value === "number"
            ? pendingPayoutsRes.value
            : 0;
        if (pendingPayoutsRes.status === "rejected") {
          degraded.push("wallet");
        }
        payload.wallet = {
          balance,
          withdrawal,
          pendingPayoutsCount,
          version: `${balance}:${withdrawal}:${pendingPayoutsCount}`,
        };
      }
    }

    if (want.has("campaigns")) {
      if (campaignsRes.status === "fulfilled" && campaignsRes.value) {
        payload.campaigns = campaignsRes.value;
      } else {
        degraded.push("campaigns");
      }
    }

    if (want.has("highlights")) {
      if (highlightsVerRes.status === "fulfilled") {
        payload.highlights = { version: String(highlightsVerRes.value || "0") };
      } else {
        degraded.push("highlights");
      }
    }

    if (want.has("security")) {
      if (securityRes.status === "fulfilled" && securityRes.value) {
        payload.security = securityRes.value;
      } else {
        degraded.push("security");
      }
    }

    if (degraded.length > 0) {
      payload.degraded = degraded;
    }

    const etag = computeWeakEtag(payload);
    const hasDegraded = degraded.length > 0;
    const headers: Record<string, string> = {
      ETag: etag,
      "Cache-Control": SYNC_CACHE_CONTROL,
      Vary: BASE_VARY,
    };
    if (hasDegraded) {
      headers["X-Sync-Degraded"] = degraded.join(",");
    }

    if (!hasDegraded && isIfNoneMatchHit(req.headers.get("if-none-match"), etag)) {
      return new NextResponse(null, { status: 304, headers });
    }

    return NextResponse.json(payload, { headers });
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/sync:", err);
    return NextResponse.json(
      { error: "Unable to sync state right now." },
      { status: 500, headers: { "Cache-Control": SYNC_CACHE_CONTROL, Vary: BASE_VARY } }
    );
  }
}
