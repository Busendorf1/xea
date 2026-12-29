import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { getCachedProfile } from "@/lib/utils/cache";
import {
  getL1UserNotifWithEtag,
  setL1UserNotif,
  getL1PrivateUserNotif,
  setL1PrivateUserNotif,
  invalidateUserNotificationCaches,
  getUserPrivateNotifCacheKey,
  getUserNotifVersionKey,
  computeWeakEtag,
  isIfNoneMatchHit,
  GLOBAL_ANN_CACHE_KEY,
  GLOBAL_ANN_VER_KEY,
  getL1GlobalAnnouncements,
  setL1GlobalAnnouncements,
  type PrivateUserNotifBundle,
} from "@/lib/notifications/notificationCache";
import {
  getUserBehavioralSnapshot,
  matchesBehavioralTargeting,
} from "@/lib/targeting/behavioralSegments";

async function filterAnnouncementsForViewer(
  rawAnns: any[],
  params: { emailLower: string; isMonetized: boolean; userSignupTime: number }
): Promise<any[]> {
  if (!Array.isArray(rawAnns) || rawAnns.length === 0) return [];
  const needsBehaviorLookup = rawAnns.some((ga) => {
    const gaTime = ga.created_at ? new Date(ga.created_at).getTime() : 0;
    if (params.userSignupTime > 0 && gaTime < params.userSignupTime - 60_000) return false;
    const t = String(ga.target || "all").toLowerCase().trim();
    return t !== "all" && t !== "monetized" && t !== "unmonetized" && t !== "custom_emails";
  });

  const snap = needsBehaviorLookup
    ? await getUserBehavioralSnapshot(params.emailLower).catch(() => null)
    : null;

  return rawAnns.filter((ga) => {
    const gaTime = ga.created_at ? new Date(ga.created_at).getTime() : 0;
    if (params.userSignupTime > 0 && gaTime < params.userSignupTime - 60_000) return false;
    const normTarget = String(ga.target || "all").toLowerCase().trim();
    if (normTarget === "all") return true;
    if (normTarget === "custom_emails") {
      return matchesBehavioralTargeting({
        targetEmails: Array.isArray(ga.target_user_emails) ? ga.target_user_emails : [],
        viewerEmail: params.emailLower,
        isMonetized: params.isMonetized,
      });
    }
    return matchesBehavioralTargeting({
      segments: [normTarget],
      targetEmails: Array.isArray(ga.target_user_emails) ? ga.target_user_emails : null,
      viewerEmail: params.emailLower,
      isMonetized: params.isMonetized,
      snapshot: snap,
    });
  });
}

export const dynamic = "force-dynamic";

const USER_NOTIF_TTL_SECONDS = 25;
const GLOBAL_ANN_TTL_SECONDS = 60;

// Coalesce concurrent global announcement DB loads per version across simultaneous requests
const inFlightGlobalAnnPromises = new Map<string, Promise<any[]>>();

function buildNotifResponse(
  req: NextRequest,
  items: unknown[],
  etag: string,
  cacheState: string
): NextResponse {
  const headers: Record<string, string> = {
    ETag: etag,
    "Cache-Control": "private, no-cache, must-revalidate",
    "X-Cache": cacheState,
  };
  if (isIfNoneMatchHit(req.headers.get("if-none-match"), etag)) {
    return new NextResponse(null, { status: 304, headers });
  }
  return NextResponse.json(items, { headers });
}

async function resolveNotifVersions(emailLower: string): Promise<{
  rawUserVer: string;
  globalVer: string;
  mergedVer: string;
  privateCacheKey: string;
}> {
  if (!isRedisReady() || typeof (redisConnection as any).get !== "function") {
    return {
      rawUserVer: "0",
      globalVer: "0",
      mergedVer: "0:0",
      privateCacheKey: `${getUserPrivateNotifCacheKey(emailLower)}:u0`,
    };
  }
  try {
    const [uVerRaw, gVerRaw] = await Promise.all([
      redisConnection.get(getUserNotifVersionKey(emailLower)).catch(() => null),
      redisConnection.get(GLOBAL_ANN_VER_KEY).catch(() => null),
    ]);
    const uVer = String(uVerRaw || "0");
    const gVer = String(gVerRaw || "0");
    return {
      rawUserVer: uVer,
      globalVer: gVer,
      mergedVer: `${uVer}:${gVer}`,
      privateCacheKey: `${getUserPrivateNotifCacheKey(emailLower)}:u${uVer}`,
    };
  } catch {
    return {
      rawUserVer: "0",
      globalVer: "0",
      mergedVer: "0:0",
      privateCacheKey: `${getUserPrivateNotifCacheKey(emailLower)}:u0`,
    };
  }
}

async function loadGlobalAnnouncements(fifteenDaysAgo: string, globalVer = "0"): Promise<any[]> {
  const l1Global = getL1GlobalAnnouncements<any>(globalVer);
  if (l1Global) {
    return l1Global;
  }
  const existing = inFlightGlobalAnnPromises.get(globalVer);
  if (existing) {
    return existing;
  }

  const versionedGlobalKey = `${GLOBAL_ANN_CACHE_KEY}:g${globalVer}`;

  const loadPromise: Promise<any[]> = (async () => {
    if (isRedisReady()) {
      try {
        const cachedGlobalStr = await redisConnection.get(versionedGlobalKey);
        if (cachedGlobalStr) {
          const parsed = JSON.parse(cachedGlobalStr);
          if (Array.isArray(parsed)) {
            setL1GlobalAnnouncements(parsed, globalVer);
            return parsed;
          }
        }
      } catch {}
    }

    const { data: dbGlobalAnns, error: annErr } = await supabaseReadOnly
      .from("global_announcements")
      .select("*")
      .gte("created_at", fifteenDaysAgo)
      .order("created_at", { ascending: false })
      .limit(50);

    if (annErr) {
      console.error("❌ Error fetching global announcements:", annErr);
      return getL1GlobalAnnouncements<any>(globalVer) || [];
    }

    const rows = dbGlobalAnns || [];
    setL1GlobalAnnouncements(rows, globalVer);

    if (isRedisReady()) {
      redisConnection
        .set(versionedGlobalKey, JSON.stringify(rows), "EX", GLOBAL_ANN_TTL_SECONDS)
        .catch(() => {});
    }
    return rows;
  })();

  const trackedPromise = loadPromise.finally(() => {
    if (inFlightGlobalAnnPromises.get(globalVer) === trackedPromise) {
      inFlightGlobalAnnPromises.delete(globalVer);
    }
  });

  inFlightGlobalAnnPromises.set(globalVer, trackedPromise);
  return trackedPromise;
}

type PrivateNotifLoadResult =
  | { status: "ok"; bundle: PrivateUserNotifBundle<any>; cacheState: "HIT-PRIV-L1" | "HIT-PRIV-L2" | "MISS" }
  | { status: "empty" }
  | { status: "error" };

async function loadPrivateUserNotifBundle(
  emailLower: string,
  rawUserVer: string,
  privateCacheKey: string,
  fifteenDaysAgo: string
): Promise<PrivateNotifLoadResult> {
  // 1. L1 private bundle (keyed strictly by uVer — survives global announcement bumps)
  const l1Priv = getL1PrivateUserNotif<any>(emailLower, rawUserVer);
  if (l1Priv) {
    return { status: "ok", bundle: l1Priv, cacheState: "HIT-PRIV-L1" };
  }

  // 2. L2 Redis private bundle (keyed strictly by uVer — survives global announcement bumps)
  if (isRedisReady()) {
    try {
      const cachedPrivStr = await redisConnection.get(privateCacheKey);
      if (cachedPrivStr) {
        const parsed = JSON.parse(cachedPrivStr);
        if (
          parsed &&
          Array.isArray(parsed.privateItems) &&
          Array.isArray(parsed.readAnnIds)
        ) {
          const bundle: PrivateUserNotifBundle<any> = {
            privateItems: parsed.privateItems,
            readAnnIds: parsed.readAnnIds.map((id: unknown) => String(id)),
            userSignupTime: Number(parsed.userSignupTime || 0) || 0,
            isMonetized: Boolean(parsed.isMonetized),
          };
          setL1PrivateUserNotif(emailLower, bundle, rawUserVer);
          return { status: "ok", bundle, cacheState: "HIT-PRIV-L2" };
        }
      }
    } catch {}
  }

  // 3. DB fallback (only when this user's private cache missed or uVer bumped)
  const cachedProf = await getCachedProfile<any>(emailLower);
  if (cachedProf?.id) {
    primeUserIdCache(emailLower, String(cachedProf.id));
  }
  const userId = await resolveUserIdByEmail(emailLower);

  let privQuery = supabaseReadOnly
    .from("notifications")
    .select("*");
  privQuery = userId
    ? privQuery.eq("user_id", userId)
    : privQuery.eq("user_email", emailLower);

  const [user, privRes, readLogsRes] = await Promise.all([
    (async () => {
      if (cachedProf && (cachedProf.created_at !== undefined || cachedProf.monetized !== undefined)) {
        return cachedProf;
      }
      const { data } = await supabaseReadOnly
        .from("users")
        .select("id, created_at, monetized")
        .eq("email", emailLower)
        .maybeSingle();
      if (data?.id) {
        primeUserIdCache(emailLower, String(data.id));
      }
      return data;
    })(),
    privQuery
      .gte("created_at", fifteenDaysAgo)
      .order("created_at", { ascending: false })
      .limit(100),
    supabaseReadOnly
      .from("read_announcements")
      .select("announcement_id")
      .eq("user_email", emailLower)
      .limit(200),
  ]);

  if (!user) {
    return { status: "empty" };
  }

  if (privRes.error) {
    console.error("❌ Error fetching private notifications:", privRes.error);
    return { status: "error" };
  }

  if (readLogsRes.error) {
    console.error("❌ Error fetching read announcements logs:", readLogsRes.error);
    return { status: "error" };
  }

  const bundle: PrivateUserNotifBundle<any> = {
    privateItems: (privRes.data || []).map((n: any) => ({
      id: n.id,
      user_email: n.user_email,
      title: n.title,
      message: n.message,
      read: n.read,
      created_at: n.created_at,
      is_global: false,
    })),
    readAnnIds: (readLogsRes.data || []).map((log: any) => String(log.announcement_id)),
    userSignupTime: user.created_at ? new Date(user.created_at).getTime() : 0,
    isMonetized: user.monetized === "yes" || user.monetized === "true" || user.monetized === true,
  };

  setL1PrivateUserNotif(emailLower, bundle, rawUserVer);

  if (isRedisReady()) {
    redisConnection
      .set(privateCacheKey, JSON.stringify(bundle), "EX", USER_NOTIF_TTL_SECONDS)
      .catch(() => {});
  }

  return { status: "ok", bundle, cacheState: "MISS" };
}

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const { rawUserVer, globalVer, mergedVer, privateCacheKey } =
      await resolveNotifVersions(emailLower);

    // 0. Ultra-fast merged L1 In-Memory cache hit (<0.1ms) with version + ETag / 304 support
    const l1Hit = getL1UserNotifWithEtag<any>(emailLower, mergedVer);
    if (l1Hit) {
      return buildNotifResponse(req, l1Hit.data, l1Hit.etag, "HIT-L1");
    }

    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();

    // Load private user bundle (uVer) and global announcements (gVer) independently so a
    // global announcement never invalidates private notification caches across active users.
    const [privResult, rawGlobalAnnouncements] = await Promise.all([
      loadPrivateUserNotifBundle(emailLower, rawUserVer, privateCacheKey, fifteenDaysAgo),
      loadGlobalAnnouncements(fifteenDaysAgo, globalVer),
    ]);

    if (privResult.status === "empty") {
      return buildNotifResponse(req, [], computeWeakEtag([]), "EMPTY");
    }

    if (privResult.status === "error") {
      return NextResponse.json({ error: "Failed to fetch notifications" }, { status: 500 });
    }

    const { privateItems, readAnnIds, userSignupTime, isMonetized } = privResult.bundle;

    const globalAnnouncements = await filterAnnouncementsForViewer(
      rawGlobalAnnouncements || [],
      { emailLower, isMonetized, userSignupTime }
    );

    const readAnnIdSet = new Set(readAnnIds.map(String));

    const formattedGlobal = globalAnnouncements.map((ga) => ({
      id: ga.id,
      user_email: emailLower,
      title: ga.title,
      message: ga.message,
      read: readAnnIdSet.has(String(ga.id)),
      created_at: ga.created_at,
      is_global: true,
    }));

    // Merge and deduplicate in memory
    const merged = [...privateItems, ...formattedGlobal].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    const seenIds = new Set<string>();
    const seenContentKeys = new Set<string>();
    const deduplicated: typeof merged = [];

    for (const item of merged) {
      if (!item || !item.id) continue;
      const strId = String(item.id);
      if (seenIds.has(strId)) continue;
      seenIds.add(strId);

      const normTitle = (item.title || "").trim().toLowerCase();
      const normMsg = (item.message || "").trim().toLowerCase();
      const dateKey = item.created_at ? new Date(item.created_at).toISOString().slice(0, 10) : "";
      const contentKey = `${normTitle}:::${normMsg}:::${dateKey}`;

      if (seenContentKeys.has(contentKey)) {
        continue;
      }
      seenContentKeys.add(contentKey);

      deduplicated.push(item);
    }

    const etag = setL1UserNotif(emailLower, deduplicated, undefined, mergedVer);

    return buildNotifResponse(req, deduplicated, etag, privResult.cacheState);
  } catch (err: any) {
    console.warn("⚠️ Error in GET /api/notifications:", err?.message || err);
    return NextResponse.json([]);
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const body = await req.json();
    const { notificationId, all } = body;
    const userId = await resolveUserIdByEmail(emailLower);

    if (all) {
      let markAllQuery = supabaseAdmin
        .from("notifications")
        .update({ read: true });
      markAllQuery = userId
        ? markAllQuery.eq("user_id", userId)
        : markAllQuery.eq("user_email", emailLower);

      const [, userRes] = await Promise.all([
        markAllQuery,
        supabaseAdmin
          .from("users")
          .select("id, created_at, monetized")
          .eq("email", emailLower)
          .maybeSingle(),
      ]);

      const user = userRes.data;
      if (user?.id) {
        primeUserIdCache(emailLower, String(user.id));
      }
      if (user) {
        const userSignupDate = user.created_at
          ? new Date(new Date(user.created_at).getTime() - 60_000).toISOString()
          : new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
        const userSignupTime = user.created_at ? new Date(user.created_at).getTime() : 0;
        const isMonetized = user.monetized === "yes" || user.monetized === "true" || user.monetized === true;

        const { data: initialAnns, error: activeAnnErr } = await supabaseAdmin
          .from("global_announcements")
          .select("id, target, target_user_emails, created_at")
          .gte("created_at", userSignupDate)
          .limit(100);

        let activeAnns = initialAnns;
        if (
          activeAnnErr &&
          (activeAnnErr.code === "42703" ||
            String(activeAnnErr.message || "").includes("target_user_emails"))
        ) {
          const fallback = await supabaseAdmin
            .from("global_announcements")
            .select("id, target, created_at")
            .gte("created_at", userSignupDate)
            .limit(100);
          activeAnns = fallback.data as any;
        }

        const matchedAnns = await filterAnnouncementsForViewer(activeAnns || [], {
          emailLower,
          isMonetized,
          userSignupTime,
        });

        if (matchedAnns.length > 0) {
          const upsertPayload = matchedAnns.map((a) => ({
            user_email: emailLower,
            announcement_id: a.id,
          }));

          await supabaseAdmin
            .from("read_announcements")
            .upsert(upsertPayload, { onConflict: "user_email,announcement_id" });
        }
      }

      await invalidateUserNotificationCaches(emailLower);
      return NextResponse.json({ success: true, message: "All notifications marked as read." });
    } else if (notificationId) {
      const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
      const { globalVer } = await resolveNotifVersions(emailLower);
      const activeGlobals = await loadGlobalAnnouncements(fifteenDaysAgo, globalVer);
      const isGlobal = activeGlobals.some((g) => String(g.id) === String(notificationId));

      if (isGlobal) {
        await supabaseAdmin
          .from("read_announcements")
          .upsert(
            { user_email: emailLower, announcement_id: notificationId },
            { onConflict: "user_email,announcement_id" }
          );
      } else {
        let markOneQuery = supabaseAdmin
          .from("notifications")
          .update({ read: true })
          .eq("id", notificationId);
        markOneQuery = userId
          ? markOneQuery.eq("user_id", userId)
          : markOneQuery.eq("user_email", emailLower);
        await markOneQuery;
      }

      await invalidateUserNotificationCaches(emailLower);
      return NextResponse.json({ success: true, message: "Notification marked as read." });
    } else {
      return NextResponse.json({ error: "Missing notificationId or all parameters" }, { status: 400 });
    }
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/notifications:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { notificationIds, all } = body;

    const emailLower = email.toLowerCase().trim();
    const userId = await resolveUserIdByEmail(emailLower);

    if (all) {
      // Bounded batch deletion avoids long table/index locks at 500M scale
      for (let batch = 0; batch < 10; batch++) {
        let batchSelectQuery = supabaseAdmin
          .from("notifications")
          .select("id");
        batchSelectQuery = userId
          ? batchSelectQuery.eq("user_id", userId)
          : batchSelectQuery.eq("user_email", emailLower);
        const { data: batchRows, error: fetchErr } = await batchSelectQuery.limit(500);
        if (fetchErr) {
          console.error("❌ Error fetching notifications batch to delete:", fetchErr);
          return NextResponse.json({ error: "Failed to delete notifications" }, { status: 500 });
        }
        const batchIds = (batchRows || []).map((r: any) => r.id).filter(Boolean);
        if (batchIds.length === 0) break;
        let batchDelQuery = supabaseAdmin
          .from("notifications")
          .delete();
        batchDelQuery = userId
          ? batchDelQuery.eq("user_id", userId)
          : batchDelQuery.eq("user_email", emailLower);
        const { error: delErr } = await batchDelQuery.in("id", batchIds);
        if (delErr) {
          console.error("❌ Error deleting notifications batch:", delErr);
          return NextResponse.json({ error: "Failed to delete notifications" }, { status: 500 });
        }
        if (batchIds.length < 500) break;
      }

      try {
        const { data: activeAnns } = await supabaseAdmin
          .from("global_announcements")
          .select("id")
          .limit(50);
        if (activeAnns && activeAnns.length > 0) {
          await supabaseAdmin
            .from("read_announcements")
            .upsert(
              activeAnns.map((a) => ({ user_email: emailLower, announcement_id: a.id })),
              { onConflict: "user_email,announcement_id" }
            );
        }
      } catch {}

      await invalidateUserNotificationCaches(emailLower);
      return NextResponse.json({ success: true, message: "All notifications deleted successfully." });
    } else if (Array.isArray(notificationIds) && notificationIds.length > 0) {
      const cleanIds = Array.from(
        new Set(notificationIds.map((id: unknown) => String(id || "").trim()).filter(Boolean))
      ).slice(0, 500);
      if (cleanIds.length === 0) {
        return NextResponse.json({ error: "Missing notificationIds or all flag." }, { status: 400 });
      }

      let delSelectedQuery = supabaseAdmin
        .from("notifications")
        .delete();
      delSelectedQuery = userId
        ? delSelectedQuery.eq("user_id", userId)
        : delSelectedQuery.eq("user_email", emailLower);
      const { error: delErr } = await delSelectedQuery.in("id", cleanIds);

      if (delErr) {
        console.error("❌ Error deleting selected notifications:", delErr);
        return NextResponse.json({ error: "Failed to delete notifications" }, { status: 500 });
      }

      try {
        // Only record genuine global_announcement IDs in read_announcements (never private notification IDs)
        const { data: matchedAnns } = await supabaseAdmin
          .from("global_announcements")
          .select("id")
          .in("id", cleanIds)
          .limit(50);
        if (matchedAnns && matchedAnns.length > 0) {
          await supabaseAdmin
            .from("read_announcements")
            .upsert(
              matchedAnns.map((a: any) => ({ user_email: emailLower, announcement_id: a.id })),
              { onConflict: "user_email,announcement_id" }
            );
        }
      } catch {}

      await invalidateUserNotificationCaches(emailLower);
      return NextResponse.json({
        success: true,
        message: `${cleanIds.length} notification(s) deleted successfully.`,
      });
    } else {
      return NextResponse.json({ error: "Missing notificationIds or all flag." }, { status: 400 });
    }
  } catch (err: any) {
    console.error("❌ Unexpected error in DELETE /api/notifications:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
