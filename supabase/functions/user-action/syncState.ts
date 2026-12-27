import { corsHeaders, errorResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";

export const EDGE_SYNC_SECTIONS = [
  "profile",
  "notifications",
  "bookmarks",
  "wallet",
  "campaigns",
  "highlights",
  "security",
] as const;

export type EdgeSyncSection = (typeof EDGE_SYNC_SECTIONS)[number];

const VALID_EDGE_SECTIONS = new Set<string>(EDGE_SYNC_SECTIONS);
const SYNC_CACHE_CONTROL = "private, no-cache, must-revalidate";
const SYNC_VARY = "Origin, Authorization, X-User-Email";
const HIGHLIGHTS_POOL_VERSION_KEY_EDGE = "highlights:v4:ver";

function parseSectionsEdge(body: Record<string, unknown> | null | undefined): {
  sections: EdgeSyncSection[];
  invalid: boolean;
} {
  const raw = body?.sections;
  if (raw === undefined || raw === null || raw === "") {
    return { sections: [...EDGE_SYNC_SECTIONS], invalid: false };
  }
  const tokens: string[] = Array.isArray(raw)
    ? raw.map((v) => String(v || "").trim().toLowerCase())
    : String(raw)
        .split(",")
        .map((v) => v.trim().toLowerCase());
  const seen = new Set<EdgeSyncSection>();
  for (const t of tokens) {
    if (VALID_EDGE_SECTIONS.has(t)) {
      seen.add(t as EdgeSyncSection);
    }
  }
  if (seen.size === 0) {
    return { sections: [], invalid: true };
  }
  return {
    sections: EDGE_SYNC_SECTIONS.filter((s) => seen.has(s)),
    invalid: false,
  };
}

function isCancelledFlag(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === "string") {
    return ["true", "yes", "1", "t"].includes(val.trim().toLowerCase());
  }
  return false;
}

function isExplicitlyDisabledFlag(val: unknown): boolean {
  return typeof val === "string" && val.trim().toLowerCase() === "no";
}

function isTrueFlag(val: string | null): boolean {
  return val !== null && ["true", "1", "yes"].includes(val.trim().toLowerCase());
}

async function computeWeakEtagEdge(payload: unknown): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(payload ?? null));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
  let binary = "";
  for (let i = 0; i < 12; i++) {
    binary += String.fromCharCode(digest[i]);
  }
  const b64url = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `W/"${b64url}"`;
}

function isIfNoneMatchHitEdge(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch || !etag) return false;
  const normCurrent = etag.replace(/^W\//, "").replace(/^"+|"+$/g, "").trim();
  const candidates = ifNoneMatch.split(",").map((c) => c.trim());
  for (const cand of candidates) {
    if (!cand) continue;
    if (cand === "*" || cand === etag) return true;
    const normCand = cand.replace(/^W\//, "").replace(/^"+|"+$/g, "").trim();
    if (normCand && normCand === normCurrent) return true;
  }
  return false;
}

function parseRedisString(entry: { result?: unknown; error?: string } | undefined): string | null {
  if (!entry || entry.error || entry.result === null || entry.result === undefined) return null;
  return String(entry.result);
}

export async function handleGetSyncStateEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const { sections, invalid } = parseSectionsEdge(body);
  if (invalid) {
    return errorResponse("No valid sync sections requested.", 400);
  }

  const want = new Set<EdgeSyncSection>(sections);
  const needProfileRow = want.has("profile") || want.has("wallet");

  // 1 RTT Redis pipeline for all compact cache/version/security keys
  const pipeKeys = [
    `bookmark:summary:${cleanEmail}`,
    HIGHLIGHTS_POOL_VERSION_KEY_EDGE,
    `notifications:ver:${cleanEmail}`,
    "notifications:global_announcements:ver:v1",
    `user:live_clicks:v2:${cleanEmail}`,
    `user:cooldown:${cleanEmail}`,
    `user:frozen:${cleanEmail}`,
    "system:transfers_paused",
    "system:readonly_lockdown",
    `user:campaigns:${cleanEmail}`,
  ];
  const pipeRes = await upstashPipeline(
    pipeKeys.map((k) => ["GET", k]),
    2000,
  ).catch(() => null);

  const bmRaw = parseRedisString(pipeRes?.[0]);
  const hlVerRaw = parseRedisString(pipeRes?.[1]);
  const notifUserVerRaw = parseRedisString(pipeRes?.[2]);
  const notifGlobalVerRaw = parseRedisString(pipeRes?.[3]);
  const liveClicksRaw = parseRedisString(pipeRes?.[4]);
  const cooldownRaw = parseRedisString(pipeRes?.[5]);
  const frozenRaw = parseRedisString(pipeRes?.[6]);
  const pausedRaw = parseRedisString(pipeRes?.[7]);
  const lockdownRaw = parseRedisString(pipeRes?.[8]);
  const cachedCampaignsRaw = parseRedisString(pipeRes?.[9]);

  const uVer = notifUserVerRaw || "0";
  const gVer = notifGlobalVerRaw || "0";
  const notifVersion = `${uVer}:${gVer}`;
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();

  // Parse compact bookmark:summary cache if valid (NEVER stores bookmarkedAdIds array)
  let cachedBm: {
    unreadCount: number;
    totalBookmarks: number;
    version: number;
    updatedAt: number;
  } | null = null;
  if (bmRaw) {
    try {
      const parsed = JSON.parse(bmRaw);
      if (parsed && typeof parsed === "object" && Number(parsed.version) === 1) {
        cachedBm = {
          unreadCount: Math.max(0, Number(parsed.unreadCount || 0)),
          totalBookmarks: Math.max(0, Number(parsed.totalBookmarks || 0)),
          version: Number(parsed.version || 1),
          updatedAt: Number(parsed.updatedAt || 0),
        };
      }
    } catch {
      cachedBm = null;
    }
  }

  // Parse compact user:campaigns cache if valid (avoids 4 Postgres HEAD counts on warm hits)
  let cachedCampaignsDigest: {
    queueCount: number;
    activeCount: number;
    highlightsQueueCount: number;
    highlightsActiveCount: number;
    totalCount: number;
    version: string;
  } | null = null;
  if (cachedCampaignsRaw) {
    try {
      const parsed = JSON.parse(cachedCampaignsRaw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        const src =
          parsed.__rawCampaignCacheV2 && parsed.base && typeof parsed.base === "object"
            ? (parsed.base as Record<string, unknown>)
            : parsed;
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
        cachedCampaignsDigest = {
          queueCount,
          activeCount,
          highlightsQueueCount,
          highlightsActiveCount,
          totalCount,
          version: `${queueCount}:${activeCount}:${highlightsQueueCount}:${highlightsActiveCount}`,
        };
      }
    } catch {
      cachedCampaignsDigest = null;
    }
  }

  const needUserId =
    want.has("notifications") ||
    (want.has("bookmarks") && !cachedBm) ||
    (want.has("campaigns") && !cachedCampaignsDigest);
  const resolvedUserId = needUserId
    ? await resolveUserIdByEmailEdge(supabase, cleanEmail)
    : null;

  const profileQueryPromise = needProfileRow
    ? supabase
        .from("users")
        .select(
          'id, email, balance, withdrawal, monetization_clicks, monetized, has_cancelled_monetization, mutual_count, atw_tier, is_career, is_affiliate, affiliate_role, is_agent, referral_code, suspended_until, ad_account_status, created_at, "lastUpdated"',
        )
        .eq("email", cleanEmail)
        .maybeSingle()
    : Promise.resolve(null);

  let notifCountQuery = want.has("notifications")
    ? supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
    : null;
  if (notifCountQuery) {
    notifCountQuery = resolvedUserId
      ? notifCountQuery.eq("user_id", resolvedUserId)
      : notifCountQuery.eq("user_email", cleanEmail);
  }

  let bmFallbackQuery = want.has("bookmarks") && !cachedBm
    ? supabase
        .from("ad_bookmarks")
        .select("ad_id", { count: "exact", head: true })
    : null;
  if (bmFallbackQuery) {
    bmFallbackQuery = resolvedUserId
      ? bmFallbackQuery.eq("user_id", resolvedUserId)
      : bmFallbackQuery.eq("user_email", cleanEmail);
  }

  let adsActiveCountQuery = want.has("campaigns") && !cachedCampaignsDigest
    ? supabase
        .from("addsactive")
        .select("id", { count: "exact", head: true })
    : null;
  if (adsActiveCountQuery) {
    adsActiveCountQuery = resolvedUserId
      ? adsActiveCountQuery.eq("user_id", resolvedUserId)
      : adsActiveCountQuery.eq("user_email", cleanEmail);
  }

  const [
    profileRes,
    notifBundleRes,
    bmFallbackRes,
    pendingPayoutsRes,
    campaignsRes,
  ] = await Promise.allSettled([
    profileQueryPromise,
    notifCountQuery
      ? Promise.all([
          notifCountQuery
            .eq("read", false)
            .gte("created_at", fifteenDaysAgo),
          supabase
            .from("global_announcements")
            .select("id, target, target_user_emails, created_at")
            .gte("created_at", fifteenDaysAgo)
            .order("created_at", { ascending: false })
            .limit(30),
          supabase
            .from("read_announcements")
            .select("announcement_id")
            .eq("user_email", cleanEmail)
            .limit(200),
          needProfileRow
            ? profileQueryPromise
            : supabase
                .from("users")
                .select("id, created_at, monetized")
                .eq("email", cleanEmail)
                .maybeSingle(),
        ])
      : Promise.resolve(null),
    bmFallbackQuery ?? Promise.resolve(null),
    want.has("wallet")
      ? supabase
          .from("withdrawals")
          .select("id", { count: "exact", head: true })
          .eq("user_email", cleanEmail)
          .in("status", ["pending", "processing"])
      : Promise.resolve(null),
    adsActiveCountQuery
      ? Promise.all([
          supabase
            .from("adds")
            .select("id", { count: "exact", head: true })
            .eq("user_email", cleanEmail)
            .is("completed_at", null),
          adsActiveCountQuery,
          supabase
            .from("news")
            .select("id", { count: "exact", head: true })
            .eq("user_email", cleanEmail),
          supabase
            .from("newsactive")
            .select("id", { count: "exact", head: true })
            .eq("user_email", cleanEmail),
        ])
      : Promise.resolve(null),
  ]);

  const rawProfileRow =
    profileRes.status === "fulfilled" && profileRes.value && !profileRes.value.error
      ? (profileRes.value.data as Record<string, unknown> | null)
      : null;

  if (rawProfileRow?.id) {
    primeUserIdCacheEdge(cleanEmail, String(rawProfileRow.id));
  }

  if (rawProfileRow?.ad_account_status === "deactivated") {
    return errorResponse("Account has been permanently deactivated.", 403, {
      deactivated: true,
    });
  }

  const profileDegraded =
    needProfileRow &&
    (profileRes.status === "rejected" ||
      Boolean(profileRes.value?.error) ||
      !rawProfileRow);

  const degraded: EdgeSyncSection[] = [];
  const payload: Record<string, unknown> = {
    email: cleanEmail,
    sections,
  };

  if (want.has("profile")) {
    if (profileDegraded || !rawProfileRow) {
      degraded.push("profile");
    } else {
      const hasCancelled = isCancelledFlag(rawProfileRow.has_cancelled_monetization);
      const explicitlyDisabled = isExplicitlyDisabledFlag(rawProfileRow.monetized);
      let clicks = Math.max(0, Number(rawProfileRow.monetization_clicks) || 0);
      if (liveClicksRaw !== null && !hasCancelled) {
        clicks = Math.max(clicks, Number(liveClicksRaw) || 0);
      }
      let monetized: boolean | string = (rawProfileRow.monetized as boolean | string) ?? false;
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
        } catch {
          // ignore malformed cooldown cache
        }
      }
      if (
        !cooldownUntil &&
        rawProfileRow.suspended_until &&
        new Date(String(rawProfileRow.suspended_until)).getTime() > Date.now()
      ) {
        cooldownUntil = String(rawProfileRow.suspended_until);
        cooldownType = "review_hours";
      }

      const balance = Number.isFinite(Number(rawProfileRow.balance))
        ? Number(rawProfileRow.balance)
        : 0;
      const mutualCount = Math.max(0, Number(rawProfileRow.mutual_count) || 0);
      const atwTier = typeof rawProfileRow.atw_tier === "string" ? rawProfileRow.atw_tier : null;
      const isCareer = Boolean(rawProfileRow.is_career);
      const isAffiliate = Boolean(rawProfileRow.is_affiliate);
      const affiliateRole =
        typeof rawProfileRow.affiliate_role === "string" ? rawProfileRow.affiliate_role : null;
      const isAgent = Boolean(rawProfileRow.is_agent);
      const referralCode =
        typeof rawProfileRow.referral_code === "string" ? rawProfileRow.referral_code : null;
      const suspendedUntil =
        typeof rawProfileRow.suspended_until === "string" ? rawProfileRow.suspended_until : null;
      const lastUpdated =
        typeof rawProfileRow.lastUpdated === "string" ? rawProfileRow.lastUpdated : null;

      payload.profile = {
        email: cleanEmail,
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
        version: [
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
        ].join("|"),
      };
    }
  }

  if (want.has("notifications")) {
    if (
      notifBundleRes.status === "fulfilled" &&
      Array.isArray(notifBundleRes.value) &&
      notifBundleRes.value[0] &&
      !notifBundleRes.value[0].error &&
      (!notifBundleRes.value[1] || !notifBundleRes.value[1].error) &&
      (!notifBundleRes.value[2] || !notifBundleRes.value[2].error)
    ) {
      const [privCountRes, annRes, readAnnRes, viewerRes] = notifBundleRes.value;
      const privateUnread = Math.max(0, Number(privCountRes.count || 0));
      const announcements = Array.isArray(annRes?.data) ? annRes.data : [];
      const readSet = new Set(
        (Array.isArray(readAnnRes?.data) ? readAnnRes.data : []).map((r: { announcement_id?: unknown }) =>
          String(r?.announcement_id || ""),
        ),
      );
      const viewerData = viewerRes?.data as Record<string, unknown> | null | undefined;
      if (viewerData?.id) {
        primeUserIdCacheEdge(cleanEmail, String(viewerData.id));
      }
      const userSignupTime = viewerData?.created_at
        ? new Date(String(viewerData.created_at)).getTime()
        : 0;
      const isMonetized =
        viewerData?.monetized === true ||
        ["true", "yes", "1", "t"].includes(String(viewerData?.monetized || "").toLowerCase().trim());

      const unreadAnnouncements = announcements.filter((a: Record<string, unknown>) => {
        if (!a?.id || readSet.has(String(a.id))) return false;
        const aTime = a?.created_at ? new Date(String(a.created_at)).getTime() : 0;
        if (userSignupTime > 0 && aTime < userSignupTime - 60_000) return false;
        const target = String(a?.target || "all").toLowerCase().trim();
        if (target === "all") return true;
        if (target === "monetized") return isMonetized;
        if (target === "unmonetized") return !isMonetized;
        if (target === "custom_emails") {
          const emails = Array.isArray(a?.target_user_emails) ? a.target_user_emails : [];
          return emails.some((e) => String(e || "").toLowerCase().trim() === cleanEmail);
        }
        return false;
      }).length;

      payload.notifications = {
        unreadCount: privateUnread + unreadAnnouncements,
        version: notifVersion,
      };
    } else {
      degraded.push("notifications");
    }
  }

  if (want.has("bookmarks")) {
    if (cachedBm) {
      payload.bookmarks = cachedBm;
    } else if (
      bmFallbackRes.status === "fulfilled" &&
      bmFallbackRes.value &&
      !bmFallbackRes.value.error
    ) {
      payload.bookmarks = {
        unreadCount: 0,
        totalBookmarks: Math.max(0, Number(bmFallbackRes.value.count || 0)),
        version: 1,
        updatedAt: 0,
      };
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
      let pendingPayoutsCount = 0;
      if (
        pendingPayoutsRes.status === "fulfilled" &&
        pendingPayoutsRes.value &&
        !pendingPayoutsRes.value.error
      ) {
        pendingPayoutsCount = Math.max(0, Number(pendingPayoutsRes.value.count || 0));
      } else {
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
    if (cachedCampaignsDigest) {
      payload.campaigns = cachedCampaignsDigest;
    } else if (
      campaignsRes.status === "fulfilled" &&
      Array.isArray(campaignsRes.value) &&
      campaignsRes.value.every((r) => r && !r.error)
    ) {
      const [adsQ, adsA, hlQ, hlA] = campaignsRes.value;
      const queueCount = Math.max(0, Number(adsQ.count || 0));
      const activeCount = Math.max(0, Number(adsA.count || 0));
      const highlightsQueueCount = Math.max(0, Number(hlQ.count || 0));
      const highlightsActiveCount = Math.max(0, Number(hlA.count || 0));
      const totalCount =
        queueCount + activeCount + highlightsQueueCount + highlightsActiveCount;
      payload.campaigns = {
        queueCount,
        activeCount,
        highlightsQueueCount,
        highlightsActiveCount,
        totalCount,
        version: `${queueCount}:${activeCount}:${highlightsQueueCount}:${highlightsActiveCount}`,
      };
    } else {
      degraded.push("campaigns");
    }
  }

  if (want.has("highlights")) {
    payload.highlights = { version: String(hlVerRaw || "0") };
  }

  if (want.has("security")) {
    payload.security = {
      frozen: isTrueFlag(frozenRaw),
      transfersPaused: isTrueFlag(pausedRaw),
      readonlyLockdown: isTrueFlag(lockdownRaw),
    };
  }

  if (degraded.length > 0) {
    payload.degraded = degraded;
  }

  const etag = await computeWeakEtagEdge(payload);
  const hasDegraded = degraded.length > 0;
  const ifNoneMatch =
    req.headers.get("if-none-match") ||
    (typeof body?.ifNoneMatch === "string" ? body.ifNoneMatch : null);

  const responseHeaders: Record<string, string> = {
    ...corsHeaders,
    ETag: etag,
    "Cache-Control": SYNC_CACHE_CONTROL,
    Vary: SYNC_VARY,
    ...(hasDegraded ? { "X-Sync-Degraded": degraded.join(",") } : {}),
  };

  if (!hasDegraded && isIfNoneMatchHitEdge(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: responseHeaders });
  }

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...responseHeaders,
      "Content-Type": "application/json",
    },
  });
}
