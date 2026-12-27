import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  getHighlightDailyViewsKey,
  getHighlightLifetimeViewsKey,
} from "@/lib/redis/clusterKeys";
import { bufferHighlightImpression, getPendingHighlightImpressionDeltas } from "@/lib/impressionBuffer";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { isHighlightCurrentlyActive } from "@/lib/highlights/highlightLifecycle";
import { checkPublisherBlockedByEmail } from "@/lib/ads/publisherBlockStatus";
import { registerL1HighlightMetaEvictionHandler } from "@/lib/utils/cache/evictionRegistry";
import {
  HIGHLIGHT_DAILY_IMP_CAP,
  HIGHLIGHT_IMP_DEDUP_SECONDS,
  HIGHLIGHT_LIFETIME_IMP_CAP,
  HIGHLIGHT_META_CACHE_TTL_SEC,
  HIGHLIGHT_META_NEG_TTL_SEC,
  verifyHighlightImpressionToken,
} from "@/lib/highlights/highlightImpressionToken";

export const dynamic = "force-dynamic";

interface CachedHighlightMeta {
  exists: boolean;
  ownerEmail?: string;
  impressionCount?: number;
}

const MAX_L1_META_ENTRIES = 2000;
const L1_META_TTL_MS = 30_000;
const l1HighlightMetaCache = new Map<string, { value: CachedHighlightMeta; expiresAt: number }>();

const l1HighlightImpLocks = new Map<string, number>();
const l1DailyImpCounts = new Map<string, { count: number; expiresAt: number }>();
const l1LifetimeImpCounts = new Map<string, { count: number; expiresAt: number }>();

registerL1HighlightMetaEvictionHandler((highlightId?: string) => {
  if (highlightId) {
    l1HighlightMetaCache.delete(highlightId);
  } else {
    l1HighlightMetaCache.clear();
  }
});

const CHECK_AND_INCR_HIGHLIGHT_CAPS_LUA = `
local daily = tonumber(redis.call("HGET", KEYS[1], ARGV[1]) or "0")
local lifetime = tonumber(redis.call("HGET", KEYS[2], ARGV[1]) or "0")
local dailyCap = tonumber(ARGV[2])
local lifetimeCap = tonumber(ARGV[3])
if daily >= dailyCap then
  return {0, "daily_cap", daily, lifetime}
end
if lifetime >= lifetimeCap then
  return {0, "lifetime_cap", daily, lifetime}
end
local nextDaily = redis.call("HINCRBY", KEYS[1], ARGV[1], 1)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[4]))
local nextLifetime = redis.call("HINCRBY", KEYS[2], ARGV[1], 1)
redis.call("EXPIRE", KEYS[2], tonumber(ARGV[5]))
return {1, "ok", nextDaily, nextLifetime}
`;

function setL1Meta(id: string, value: CachedHighlightMeta) {
  if (l1HighlightMetaCache.has(id)) {
    l1HighlightMetaCache.delete(id);
  } else if (l1HighlightMetaCache.size >= MAX_L1_META_ENTRIES) {
    const oldest = l1HighlightMetaCache.keys().next().value;
    if (oldest !== undefined) l1HighlightMetaCache.delete(oldest);
  }
  l1HighlightMetaCache.set(id, { value, expiresAt: Date.now() + L1_META_TTL_MS });
}

const MAX_L1_CAP_ENTRIES = 5000;

function pruneBoundedMap(map: Map<string, { count: number; expiresAt: number }>, now: number) {
  if (map.size < MAX_L1_CAP_ENTRIES) return;
  for (const [k, v] of map) {
    if (v.expiresAt <= now) map.delete(k);
  }
  while (map.size >= MAX_L1_CAP_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function checkAndIncrL1Caps(
  emailKey: string,
  highlightId: string,
  dateStr: string,
  now: number
): { allowed: boolean; reason: "ok" | "daily_cap" | "lifetime_cap"; daily: number; lifetime: number } {
  const dailyKey = `${emailKey}:${dateStr}:${highlightId}`;
  const lifetimeKey = `${emailKey}:${highlightId}`;
  const curDaily = l1DailyImpCounts.get(dailyKey);
  const daily = curDaily && curDaily.expiresAt > now ? curDaily.count : 0;
  const curLife = l1LifetimeImpCounts.get(lifetimeKey);
  const lifetime = curLife && curLife.expiresAt > now ? curLife.count : 0;

  if (daily >= HIGHLIGHT_DAILY_IMP_CAP) {
    return { allowed: false, reason: "daily_cap", daily, lifetime };
  }
  if (lifetime >= HIGHLIGHT_LIFETIME_IMP_CAP) {
    return { allowed: false, reason: "lifetime_cap", daily, lifetime };
  }
  const nextDaily = daily + 1;
  const nextLifetime = lifetime + 1;
  l1DailyImpCounts.set(dailyKey, { count: nextDaily, expiresAt: now + 86_400_000 });
  l1LifetimeImpCounts.set(lifetimeKey, { count: nextLifetime, expiresAt: now + 90 * 86_400_000 });
  pruneBoundedMap(l1DailyImpCounts, now);
  pruneBoundedMap(l1LifetimeImpCounts, now);
  return { allowed: true, reason: "ok", daily: nextDaily, lifetime: nextLifetime };
}

async function isHighlightOwnerBlockedNow(ownerEmail: string): Promise<boolean> {
  const cleanOwner = ownerEmail.toLowerCase().trim();
  if (!cleanOwner) return false;
  if (isRedisReady() && typeof (redisConnection as any).mget === "function") {
    try {
      const flags = await (redisConnection as any).mget(
        `deactivated:${cleanOwner}`,
        `perm_banned:${cleanOwner}`
      );
      if (Array.isArray(flags) && (flags[0] || flags[1])) {
        return true;
      }
    } catch {}
  }
  return checkPublisherBlockedByEmail(cleanOwner);
}

async function resolveHighlightMeta(
  cleanHighlightId: string
): Promise<{ meta: CachedHighlightMeta | null; dbError: boolean }> {
  const now = Date.now();
  const metaRedisKey = `hl:meta:${cleanHighlightId}`;
  const l1 = l1HighlightMetaCache.get(cleanHighlightId);
  if (l1 && l1.expiresAt > now) {
    if (l1.value.exists && l1.value.ownerEmail && (await isHighlightOwnerBlockedNow(l1.value.ownerEmail))) {
      const blockedMeta: CachedHighlightMeta = { exists: false };
      setL1Meta(cleanHighlightId, blockedMeta);
      if (isRedisReady() && typeof (redisConnection as any).del === "function") {
        redisConnection.del(metaRedisKey).catch(() => {});
      }
      return { meta: blockedMeta, dbError: false };
    }
    return { meta: l1.value, dbError: false };
  }
  if (l1) l1HighlightMetaCache.delete(cleanHighlightId);

  if (isRedisReady()) {
    try {
      const cached = await redisConnection.get(metaRedisKey);
      if (cached) {
        const parsed = JSON.parse(cached) as CachedHighlightMeta;
        if (parsed && typeof parsed.exists === "boolean") {
          if (parsed.exists && parsed.ownerEmail && (await isHighlightOwnerBlockedNow(parsed.ownerEmail))) {
            const blockedMeta: CachedHighlightMeta = { exists: false };
            setL1Meta(cleanHighlightId, blockedMeta);
            if (typeof (redisConnection as any).del === "function") {
              redisConnection.del(metaRedisKey).catch(() => {});
            }
            return { meta: blockedMeta, dbError: false };
          }
          setL1Meta(cleanHighlightId, parsed);
          return { meta: parsed, dbError: false };
        }
      }
    } catch {}
  }

  let { data: ownerCheckRow, error: lookupErr } = await supabaseReadOnly
    .from("newsactive")
    .select(
      "id, user_email, impression_count, is_paused, admin_statement, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days"
    )
    .eq("id", cleanHighlightId)
    .maybeSingle();

  if (lookupErr && (lookupErr.code === "42703" || String(lookupErr.message || "").includes("does not exist"))) {
    const fb = await supabaseReadOnly
      .from("newsactive")
      .select("id, user_email, impression_count")
      .eq("id", cleanHighlightId)
      .maybeSingle();
    ownerCheckRow = fb.data as any;
    lookupErr = fb.error;
  }

  if (lookupErr) {
    return { meta: null, dbError: true };
  }

  const isActive = ownerCheckRow ? isHighlightCurrentlyActive(ownerCheckRow as any) : false;
  const ownerEmail =
    ownerCheckRow?.user_email ? String(ownerCheckRow.user_email).toLowerCase().trim() : "";
  const ownerBlocked = isActive && ownerEmail ? await isHighlightOwnerBlockedNow(ownerEmail) : false;
  const meta: CachedHighlightMeta =
    ownerCheckRow && isActive && !ownerBlocked
      ? {
          exists: true,
          ownerEmail,
          impressionCount: Math.max(0, Number((ownerCheckRow as any).impression_count || 0)),
        }
      : { exists: false };

  setL1Meta(cleanHighlightId, meta);
  if (isRedisReady()) {
    const ttl = meta.exists ? HIGHLIGHT_META_CACHE_TTL_SEC : HIGHLIGHT_META_NEG_TTL_SEC;
    redisConnection.set(metaRedisKey, JSON.stringify(meta), "EX", ttl).catch(() => {});
  }
  return { meta, dbError: false };
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const cleanHighlightId = String(body?.highlightId || body?.highlight_id || "").trim();
    if (!cleanHighlightId) {
      return NextResponse.json({ error: "Missing highlightId" }, { status: 400 });
    }
    if (cleanHighlightId.length > 128 || /[\s:]/.test(cleanHighlightId)) {
      return NextResponse.json({ error: "Invalid highlightId" }, { status: 400 });
    }

    const now = Date.now();
    const dateStr = new Date(now).toISOString().split("T")[0];
    const emailKey = email.toLowerCase().trim();

    // 1. Verify signed HMAC highlight impression token bound to (highlightId, viewerEmail, exp)
    const rawToken = body?.impression_token ?? body?.impressionToken ?? "";
    const tokenCheck = verifyHighlightImpressionToken(rawToken, cleanHighlightId, emailKey);
    if (!tokenCheck.valid) {
      return NextResponse.json(
        {
          error: "Invalid or expired highlight impression token.",
          code: "INVALID_IMPRESSION_TOKEN",
        },
        { status: 403, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    // 2. Per-user sliding rate limit
    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifier: emailKey,
      identifierPrefix: "highlight_impression",
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many highlight impression requests. Please try again shortly." },
        { status: 429 }
      );
    }

    // 3. Redis-cached highlight existence + owner lookup (negative-cached for missing IDs)
    const { meta, dbError } = await resolveHighlightMeta(cleanHighlightId);
    if (dbError) {
      return NextResponse.json({ error: "Unable to verify highlight right now." }, { status: 503 });
    }
    if (!meta || !meta.exists) {
      return NextResponse.json({ error: "Active highlight not found." }, { status: 404 });
    }

    const initialBaseCount = Math.max(0, Number(meta.impressionCount || 0));
    if (meta.ownerEmail && meta.ownerEmail === emailKey) {
      const pendingMap = await getPendingHighlightImpressionDeltas([cleanHighlightId]).catch(
        () => ({} as Record<string, number>)
      );
      const ownerViews = initialBaseCount + Math.max(0, Number(pendingMap[cleanHighlightId] || 0));
      return NextResponse.json(
        {
          success: true,
          isOwner: true,
          highlightId: cleanHighlightId,
          impressionCount: ownerViews,
          views: ownerViews,
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    const dailyRedisKey = getHighlightDailyViewsKey(emailKey, dateStr);
    const lifetimeRedisKey = getHighlightLifetimeViewsKey(emailKey);
    const dedupKey = `lock:hl:imp:${emailKey}:${cleanHighlightId}`;

    // 4. 15s deduplication lock per (user, highlightId) so strict-mode double renders never double-count
    let isDuplicate = false;
    const l1Expiry = l1HighlightImpLocks.get(dedupKey);
    if (l1Expiry && l1Expiry > now) {
      isDuplicate = true;
    } else {
      l1HighlightImpLocks.set(dedupKey, now + HIGHLIGHT_IMP_DEDUP_SECONDS * 1000);
      if (l1HighlightImpLocks.size >= MAX_L1_CAP_ENTRIES) {
        for (const [k, exp] of l1HighlightImpLocks) {
          if (exp <= now) l1HighlightImpLocks.delete(k);
        }
        while (l1HighlightImpLocks.size >= MAX_L1_CAP_ENTRIES) {
          const oldest = l1HighlightImpLocks.keys().next().value;
          if (oldest === undefined) break;
          l1HighlightImpLocks.delete(oldest);
        }
      }
      if (isRedisReady()) {
        try {
          const acquired = await redisConnection.set(
            dedupKey,
            "1",
            "EX",
            HIGHLIGHT_IMP_DEDUP_SECONDS,
            "NX"
          );
          if (!acquired) isDuplicate = true;
        } catch {}
      }
    }

    let newCount = 1;
    let lifetimeCount = 1;
    let impressionCount: number | undefined;

    if (!isDuplicate) {
      // 5. Enforce per-viewer per-highlight daily (3) & lifetime (10) caps atomically
      let capChecked = false;
      if (isRedisReady() && typeof (redisConnection as any).eval === "function") {
        try {
          const evalRes = await (redisConnection as any).eval(
            CHECK_AND_INCR_HIGHLIGHT_CAPS_LUA,
            2,
            dailyRedisKey,
            lifetimeRedisKey,
            cleanHighlightId,
            String(HIGHLIGHT_DAILY_IMP_CAP),
            String(HIGHLIGHT_LIFETIME_IMP_CAP),
            "86400",
            String(90 * 86400)
          );
          if (Array.isArray(evalRes) && evalRes.length >= 4) {
            capChecked = true;
            const allowed = Number(evalRes[0]) === 1;
            const reason = String(evalRes[1] || "");
            newCount = Number(evalRes[2] || 0);
            lifetimeCount = Number(evalRes[3] || 0);
            if (!allowed) {
              return NextResponse.json(
                {
                  error: "Highlight impression cap reached.",
                  code: reason === "lifetime_cap" ? "LIFETIME_CAP_REACHED" : "DAILY_CAP_REACHED",
                  capped: true,
                  duplicate: true,
                  highlightId: cleanHighlightId,
                  count: newCount,
                  lifetimeCount,
                },
                { status: 429, headers: { "Cache-Control": "no-store, max-age=0" } }
              );
            }
          }
        } catch (redisErr: any) {
          console.warn("⚠️ Redis highlight cap Lua error:", redisErr?.message || redisErr);
        }
      }

      if (!capChecked) {
        // Fail closed (503) on Redis/Lua outage in production or whenever Redis errored on a live connection
        const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
        if (isRedisReady() || isStrictProd) {
          l1HighlightImpLocks.delete(dedupKey);
          if (isRedisReady() && typeof (redisConnection as any).del === "function") {
            redisConnection.del(dedupKey).catch(() => {});
          }
          return NextResponse.json(
            {
              error: "Highlight impression cap verification temporarily unavailable. Please retry shortly.",
              code: "QUOTA_GUARD_UNAVAILABLE",
            },
            { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
          );
        }
        // Offline non-production local/dev fallback only
        const l1Cap = checkAndIncrL1Caps(emailKey, cleanHighlightId, dateStr, now);
        newCount = l1Cap.daily;
        lifetimeCount = l1Cap.lifetime;
        if (!l1Cap.allowed) {
          return NextResponse.json(
            {
              error: "Highlight impression cap reached.",
              code: l1Cap.reason === "lifetime_cap" ? "LIFETIME_CAP_REACHED" : "DAILY_CAP_REACHED",
              capped: true,
              duplicate: true,
              highlightId: cleanHighlightId,
              count: newCount,
              lifetimeCount,
            },
            { status: 429, headers: { "Cache-Control": "no-store, max-age=0" } }
          );
        }
      }

      try {
        await bufferHighlightImpression(cleanHighlightId, 1, { throwOnError: true });
      } catch (bufErr: any) {
        // Roll back dedup lock & cap increments so failed persistence never burns viewer quota
        l1HighlightImpLocks.delete(dedupKey);
        if (isRedisReady()) {
          if (typeof (redisConnection as any).del === "function") {
            redisConnection.del(dedupKey).catch(() => {});
          }
          if (capChecked && typeof (redisConnection as any).hincrby === "function") {
            redisConnection.hincrby(dailyRedisKey, cleanHighlightId, -1).catch(() => {});
            redisConnection.hincrby(lifetimeRedisKey, cleanHighlightId, -1).catch(() => {});
          }
        }
        if (!capChecked) {
          const dailyKey = `${emailKey}:${dateStr}:${cleanHighlightId}`;
          const lifetimeKey = `${emailKey}:${cleanHighlightId}`;
          const curD = l1DailyImpCounts.get(dailyKey);
          if (curD && curD.count > 0) {
            if (curD.count <= 1) l1DailyImpCounts.delete(dailyKey);
            else l1DailyImpCounts.set(dailyKey, { count: curD.count - 1, expiresAt: curD.expiresAt });
          }
          const curL = l1LifetimeImpCounts.get(lifetimeKey);
          if (curL && curL.count > 0) {
            if (curL.count <= 1) l1LifetimeImpCounts.delete(lifetimeKey);
            else l1LifetimeImpCounts.set(lifetimeKey, { count: curL.count - 1, expiresAt: curL.expiresAt });
          }
        }
        if (bufErr?.code === "HIGHLIGHT_UNAVAILABLE") {
          l1HighlightMetaCache.delete(cleanHighlightId);
          if (isRedisReady() && typeof (redisConnection as any).del === "function") {
            redisConnection.del(`hl:meta:${cleanHighlightId}`).catch(() => {});
          }
          return NextResponse.json({ error: "Active highlight not found." }, { status: 404 });
        }
        return NextResponse.json(
          { error: "Unable to record highlight impression right now." },
          { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
    } else if (isRedisReady()) {
      const [existingDaily, existingLife] = await Promise.all([
        redisConnection.hget(dailyRedisKey, cleanHighlightId).catch(() => null),
        redisConnection.hget(lifetimeRedisKey, cleanHighlightId).catch(() => null),
      ]);
      if (existingDaily) newCount = Math.max(1, parseInt(existingDaily, 10) || 1);
      if (existingLife) lifetimeCount = Math.max(1, parseInt(existingLife, 10) || 1);
    }

    try {
      const pendingMap = await getPendingHighlightImpressionDeltas([cleanHighlightId]).catch(
        () => ({} as Record<string, number>)
      );
      const pending = Math.max(0, Number(pendingMap[cleanHighlightId] || 0));
      if (initialBaseCount > 0 || pending > 0) {
        impressionCount = initialBaseCount + pending;
      }
    } catch {}

    return NextResponse.json(
      {
        success: true,
        duplicate: isDuplicate || undefined,
        highlightId: cleanHighlightId,
        count: newCount,
        lifetimeCount,
        impressionCount,
        views: impressionCount,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/highlights/impression:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}
