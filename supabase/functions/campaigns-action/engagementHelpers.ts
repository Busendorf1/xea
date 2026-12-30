import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { getBufferRoutedAndLegacyKeysEdge, resolveBufferShardKeyEdge } from "../_shared/bufferShards.ts";
import { evictAdFromRedisCategoryPoolsEdge } from "../_shared/categoryPool.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { dbAcquireReplayGuard } from "../_shared/replayGuardDb.ts";
import { resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";

export type EdgeFeedProgressBurnStatus = "ok" | "duplicate" | "unavailable";

function isCampaignRedisConfigured(): boolean {
  return Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
}

function isCampaignProdEdge(): boolean {
  const env = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  if (env === "development" || env === "dev" || env === "test" || env === "local") return false;
  if (env === "production" || env === "prod") return true;
  if (Deno.env.get("DENO_DEPLOYMENT_ID")) return true;
  return (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co");
}

export async function tryBurnSeenFeedProgressWithStatus(
  token: string,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
  outMeta?: { usedDb?: boolean; owner?: string },
): Promise<EdgeFeedProgressBurnStatus> {
  if (!token) return "unavailable";
  let tokenHash = "";
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    tokenHash = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "unavailable";
  }
  if (!tokenHash) return "unavailable";
  const progressKey = `used:feed_progress:${tokenHash}`;
  const tryDbFallback = async (): Promise<EdgeFeedProgressBurnStatus> => {
    if (!supabase || typeof supabase.rpc !== "function") return "unavailable";
    const owner = crypto.randomUUID();
    const dbRes = await dbAcquireReplayGuard(supabase, {
      setNx: [{ key: progressKey, value: owner, ttlSeconds: 7500 }],
    });
    if (dbRes.ok) {
      if (outMeta) {
        outMeta.usedDb = true;
        outMeta.owner = owner;
      }
      return "ok";
    }
    return dbRes.unavailable ? "unavailable" : "duplicate";
  };
  if (!isCampaignRedisConfigured()) {
    return isCampaignProdEdge() ? await tryDbFallback() : "ok";
  }
  try {
    // EX 7500 matches POST /api/monetize & POST /api/earn 2h token lifetime + 5m clock skew.
    // Do NOT burn used:feed_token:* here; earn-payout treats used:feed_token:* as 409 TOKEN_REPLAYED.
    const res = await upstashPipeline([
      ["SET", progressKey, "1", "EX", 7500, "NX"],
    ]);
    const entry = Array.isArray(res) && res.length >= 1 ? res[0] : null;
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Boolean((entry as { error?: unknown }).error) ||
      !("result" in entry)
    ) {
      return await tryDbFallback();
    }
    return (entry as { result?: unknown }).result === "OK" ? "ok" : "duplicate";
  } catch {
    return await tryDbFallback();
  }
}

export async function tryBurnSeenFeedProgress(
  token: string,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<boolean> {
  return (await tryBurnSeenFeedProgressWithStatus(token, supabase)) === "ok";
}

let warnedFeedEarnSecretFallback = false;
let warnedFeedEarnSecretReuse = false;

export function getFeedSigningCandidateSecrets(): string[] {
  const dedicated = (Deno.env.get("EARN_TOKEN_SECRET") || "").trim();
  if (dedicated && dedicated !== "xea-default-auth0-secret-key-32ch") {
    const auth0Secret = (Deno.env.get("AUTH0_SECRET") || "").trim();
    const nextAuthSecret = (Deno.env.get("NEXTAUTH_SECRET") || "").trim();
    if (
      !warnedFeedEarnSecretReuse &&
      ((auth0Secret && dedicated === auth0Secret) ||
        (nextAuthSecret && dedicated === nextAuthSecret))
    ) {
      warnedFeedEarnSecretReuse = true;
      console.warn(
        "⚠️ SECURITY: EARN_TOKEN_SECRET matches AUTH0_SECRET/NEXTAUTH_SECRET in Edge campaigns-action. Rotate EARN_TOKEN_SECRET to a distinct 32+ byte secret."
      );
    }
    return [dedicated];
  }
  const legacy = [
    Deno.env.get("AUTH0_SECRET"),
    Deno.env.get("NEXTAUTH_SECRET"),
  ]
    .map((val) => (val || "").trim())
    .filter((val): val is string => Boolean(val && val !== "xea-default-auth0-secret-key-32ch"));
  const unique = Array.from(new Set(legacy));
  if (unique.length > 0 && !warnedFeedEarnSecretFallback) {
    warnedFeedEarnSecretFallback = true;
    console.warn(
      "⚠️ DEPRECATION: EARN_TOKEN_SECRET is unset in Edge campaigns-action; temporarily falling back to AUTH0_SECRET/NEXTAUTH_SECRET. Set a dedicated EARN_TOKEN_SECRET."
    );
  }
  return unique;
}

export function getFeedSigningSecret(): string {
  return getFeedSigningCandidateSecrets()[0] || "";
}

export async function verifyEdgeFeedHmac(
  token: string,
  payload: string,
  secret: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const clean = String(token || "").trim();
    const hashAlgo =
      /^[0-9a-fA-F]{96}$/.test(clean)
        ? "SHA-384"
        : /^[0-9a-fA-F]{64}$/.test(clean)
        ? "SHA-256"
        : null;
    if (!hashAlgo) return false;
    const hexMatch = clean.match(/.{2}/g);
    if (!hexMatch) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: hashAlgo },
      false,
      ["verify"],
    );
    const sigBytes = new Uint8Array(hexMatch.map((byte) => parseInt(byte, 16)));
    return await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
  } catch {
    return false;
  }
}

export type EdgeFeedTokenScope = "feed" | "bookmark" | "shared";

export function parseEdgeTokenScope(rawToken: string): {
  scope: EdgeFeedTokenScope;
  signature: string;
  payloadPrefix: string;
} {
  const clean = String(rawToken || "").trim();
  if (clean.startsWith("bm:")) {
    return { scope: "bookmark", signature: clean.slice(3), payloadPrefix: "bm:" };
  }
  if (clean.startsWith("sh:")) {
    return { scope: "shared", signature: clean.slice(3), payloadPrefix: "sh:" };
  }
  return { scope: "feed", signature: clean, payloadPrefix: "" };
}

export async function verifySignedFeedTokenEdge(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  cleanEmail: string;
  body: Record<string, unknown>;
  incrementFraudOnMissingToken: boolean;
}): Promise<
  | { ok: true; token: string; nowMs: number; tokenScope: EdgeFeedTokenScope }
  | { ok: false; response: Response }
> {
  const { supabase, adId, cleanEmail, body, incrementFraudOnMissingToken } = params;
  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  const parsedScope = parseEdgeTokenScope(token);

  if (!incrementFraudOnMissingToken) {
    const candidateSecrets = getFeedSigningCandidateSecrets();
    if (candidateSecrets.length === 0) {
      return { ok: false, response: errorResponse("Something went wrong, please try again.", 500) };
    }
    if (!token || servedAtRaw === undefined || servedAtRaw === null) {
      return { ok: false, response: errorResponse("Verification token and timestamp are required.", 403) };
    }
    const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
    const nowMs = Date.now();
    if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
      return {
        ok: false,
        response: errorResponse("Feed verification token expired. Please refresh feed.", 403),
      };
    }
    let validToken = false;
    for (const secret of candidateSecrets) {
      if (
        await verifyEdgeFeedHmac(
          parsedScope.signature,
          `${parsedScope.payloadPrefix}${adId}:${cleanEmail}:${servedAtRaw}`,
          secret,
        )
      ) {
        validToken = true;
        break;
      }
    }
    if (!validToken) {
      await Promise.resolve(
        supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
      ).catch(() => {});
      return {
        ok: false,
        response: errorResponse("Cryptographic feed token verification failed.", 403, {
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        }),
      };
    }
    return { ok: true, token, nowMs, tokenScope: parsedScope.scope };
  }

  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return {
      ok: false,
      response: errorResponse("Verification token and timestamp are required.", 403, {
        code: "FRAUD_INTERCEPTED",
        intercepted: true,
      }),
    };
  }
  const candidateSecrets = getFeedSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return { ok: false, response: errorResponse("Something went wrong, please try again.", 500) };
  }
  const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
    return {
      ok: false,
      response: errorResponse("Feed verification token expired. Please refresh feed.", 403),
    };
  }
  let validToken = false;
  for (const secret of candidateSecrets) {
    if (
      await verifyEdgeFeedHmac(
        parsedScope.signature,
        `${parsedScope.payloadPrefix}${adId}:${cleanEmail}:${servedAtRaw}`,
        secret,
      )
    ) {
      validToken = true;
      break;
    }
  }
  if (!validToken) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return {
      ok: false,
      response: errorResponse("Cryptographic feed token verification failed.", 403, {
        code: "FRAUD_INTERCEPTED",
        intercepted: true,
      }),
    };
  }
  return { ok: true, token, nowMs, tokenScope: parsedScope.scope };
}

export async function applySeenFallbackWrites(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  cleanEmail: string;
  capBefore: number;
  isMutualView?: boolean;
  hasMutualImpressionColumn?: boolean;
}): Promise<number | undefined> {
  const { supabase, adId, cleanEmail, capBefore, isMutualView = false, hasMutualImpressionColumn = true } = params;
  let impressionCount: number | undefined;
  const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
  let existingImpQuery = supabase
    .from("ad_impressions")
    .select("id, view_count, today_view_count, last_viewed_at")
    .eq("ad_id", adId);
  existingImpQuery = userId
    ? existingImpQuery.eq("user_id", userId)
    : existingImpQuery.eq("user_email", cleanEmail);

  const [adQueryRes, { data: existingImp }] = await Promise.all([
    supabase
      .from("addsactive")
      .select(
        hasMutualImpressionColumn
          ? "id, is_admin_post, impression_count, impressions, mutual_targets, mutual_impression_count, user_frequency_cap, daily_impression_count, last_reset_date"
          : "id, is_admin_post, impression_count, impressions, mutual_targets, user_frequency_cap, daily_impression_count, last_reset_date",
      )
      .eq("id", adId)
      .maybeSingle(),
    existingImpQuery.maybeSingle(),
  ]);

  let adRow = adQueryRes?.data;
  let canWriteMutualImpCol = hasMutualImpressionColumn;
  if (adQueryRes?.error && !adRow) {
    canWriteMutualImpCol = false;
    const fb = await supabase
      .from("addsactive")
      .select("id, is_admin_post, impression_count, impressions, mutual_targets, user_frequency_cap, daily_impression_count, last_reset_date")
      .eq("id", adId)
      .maybeSingle();
    adRow = fb?.data;
  }

  const nowIso = new Date().toISOString();
  const todayUtc = nowIso.slice(0, 10);
  const parsedMutuals = Array.isArray(adRow?.mutual_targets)
    ? adRow.mutual_targets
    : typeof adRow?.mutual_targets === "string"
      ? adRow.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const resolvedMutual =
    isMutualView ||
    parsedMutuals.some(
      (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
    );
  const cap = resolvedMutual
    ? 1
    : Math.max(capBefore, Number(adRow?.user_frequency_cap ?? adRow?.frequency_cap ?? 1));
  if (!existingImp || Number(existingImp.view_count || 0) < cap) {
    if (existingImp?.id) {
      const lastDate = existingImp.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
      const nextToday = lastDate === todayUtc ? Number(existingImp.today_view_count || 0) + 1 : 1;
      await supabase
        .from("ad_impressions")
        .update({
          view_count: Number(existingImp.view_count || 0) + 1,
          today_view_count: nextToday,
          last_viewed_at: nowIso,
        })
        .eq("id", existingImp.id);
    } else {
      await supabase
        .from("ad_impressions")
        .insert({
          ad_id: adId,
          user_email: cleanEmail,
          ...(userId ? { user_id: userId } : {}),
          view_count: 1,
          today_view_count: 1,
          last_viewed_at: nowIso,
        });
    }
    if (adRow) {
      if (resolvedMutual) {
        // Mutual view: increment ONLY mutual_impression_count via atomic RPC (never paid impression_count or completed_at)
        impressionCount = Number(adRow.impression_count || 0);
        if (canWriteMutualImpCol) {
          const { error: mutualBulkErr } = await supabase.rpc(
            "increment_ad_mutual_impressions_bulk",
            { p_ad_id: adId, p_delta: 1 },
          );
          if (mutualBulkErr) {
            console.error("[applySeenFallbackWrites] increment_ad_mutual_impressions_bulk failed:", {
              adId,
              error: mutualBulkErr,
            });
          }
        }
      } else {
        const { data: impBulkData, error: impBulkErr } = await supabase.rpc(
          "increment_ad_impressions_bulk",
          { p_ad_id: adId, p_delta: 1 },
        );
        if (impBulkErr) {
          console.error("[applySeenFallbackWrites] increment_ad_impressions_bulk failed:", {
            adId,
            error: impBulkErr,
          });
        } else {
          const impRow = Array.isArray(impBulkData) ? impBulkData[0] : impBulkData;
          const parsedImp = Number(
            (impRow as { new_impression_count?: number } | null)?.new_impression_count,
          );
          if (Number.isFinite(parsedImp) && parsedImp >= 0) {
            impressionCount = parsedImp;
          }
          const isExhausted =
            !adRow.is_admin_post &&
            Boolean((impRow as { is_exhausted?: boolean } | null)?.is_exhausted);
          if (isExhausted) {
            await Promise.resolve(supabase.rpc("archive_completed_ad", { p_ad_id: adId })).catch(() => {});
          }
        }
      }
    }
  }

  return impressionCount;
}

// 3-state atomic budget reservation matching lib/impressions/budgetReservation.ts:
// returns {1, nextRem} on success, {0, 0} if exhausted, {-1, 0} if uninitialized.
const HELPER_RESERVE_BUDGET_IF_INIT_LUA = `
local cur = redis.call("GET", KEYS[1])
if not cur then
  return {-1, 0}
end
local rem = tonumber(cur)
if not rem or rem <= 0 then
  return {0, 0}
end
local nextRem = redis.call("DECR", KEYS[1])
return {1, nextRem}
`;

const HELPER_RELEASE_BUDGET_IF_EXISTS_LUA = `
if redis.call("EXISTS", KEYS[1]) == 1 then
  return redis.call("INCR", KEYS[1])
end
return -1
`;

export async function evictExhaustedAdCachesEdge(
  adId: string,
  adRow?: Record<string, unknown> | null,
): Promise<void> {
  if (!adId) return;
  await Promise.allSettled([
    upstashPipeline([
      ["DEL", `ad:detail:${adId}`],
      ["DEL", "campaigns:shared_pool:v1"],
    ]).catch(() => null),
    evictAdFromRedisCategoryPoolsEdge(adId, {
      adType: adRow?.ad_type,
      isAdminPost: Boolean(adRow?.is_admin_post),
      country:
        typeof adRow?.country === "string" || Array.isArray(adRow?.country)
          ? (adRow.country as string | string[])
          : null,
    }),
  ]);
}

export async function reserveCampaignBudgetSlotEdge(
  // deno-lint-ignore no-explicit-any
  adRow: Record<string, any>,
  adId: string,
): Promise<{ reserved: boolean; exhausted: boolean; fallbackToDbCounter: boolean }> {
  const target = Number(adRow?.impressions || 0);
  if (!adId || adRow?.is_admin_post || target <= 0) {
    return { reserved: false, exhausted: false, fallbackToDbCounter: false };
  }
  const budgetKey = `ad:budget_rem:${adId}`;
  const firstRes = await upstashPipeline([
    ["EVAL", HELPER_RESERVE_BUDGET_IF_INIT_LUA, 1, budgetKey],
  ]).catch(() => null);
  if (!firstRes || firstRes[0]?.error) {
    return { reserved: false, exhausted: false, fallbackToDbCounter: true };
  }
  let evalVal = firstRes[0]?.result as unknown;
  let code = Array.isArray(evalVal) ? Number(evalVal[0]) : -2;

  if (code === -1) {
    const impKeys = getBufferRoutedAndLegacyKeysEdge("buffer:{ad_impressions}", adId);
    const bufRes = await upstashPipeline(impKeys.map((k) => ["HGET", k, adId])).catch(() => null);
    const bufferedCount = Array.isArray(bufRes)
      ? bufRes.reduce(
          (sum, r) => sum + (!r?.error ? Math.max(0, Number(r?.result || 0) || 0) : 0),
          0,
        )
      : 0;
    const remaining = Math.max(0, target - Number(adRow?.impression_count || 0) - bufferedCount);
    const initRes = await upstashPipeline([
      ["SET", budgetKey, String(remaining), "EX", 1800, "NX"],
      ["EVAL", HELPER_RESERVE_BUDGET_IF_INIT_LUA, 1, budgetKey],
    ]).catch(() => null);
    evalVal = initRes && !initRes[1]?.error ? initRes[1]?.result : null;
    code = Array.isArray(evalVal) ? Number(evalVal[0]) : -2;
  }

  if (code === 1) return { reserved: true, exhausted: false, fallbackToDbCounter: false };
  if (code === 0) return { reserved: false, exhausted: true, fallbackToDbCounter: false };
  return { reserved: false, exhausted: false, fallbackToDbCounter: true };
}

export async function releaseCampaignBudgetSlotEdge(adId: string): Promise<void> {
  if (!adId) return;
  await upstashPipeline([
    ["EVAL", HELPER_RELEASE_BUDGET_IF_EXISTS_LUA, 1, `ad:budget_rem:${adId}`],
  ]).catch(() => null);
}

export async function finalizeSeenUserProgress(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  // deno-lint-ignore no-explicit-any
  user: Record<string, any>;
  cleanEmail: string;
  // deno-lint-ignore no-explicit-any
  clickProgress: any;
  impressionCount: number | undefined;
  isMutualView?: boolean;
  mutualImpressionCount?: number;
  adId?: string;
  isPlatformPost?: boolean;
  currentViews?: number;
  maxPossibleCap?: number;
  budgetAlreadyReserved?: boolean;
  extraPayload?: Record<string, unknown>;
}): Promise<Response> {
  const {
    supabase,
    user,
    cleanEmail,
    clickProgress,
    impressionCount,
    isMutualView,
    mutualImpressionCount,
    adId,
    isPlatformPost = false,
    currentViews = 0,
    maxPossibleCap = 1,
    budgetAlreadyReserved = false,
    extraPayload,
  } = params;
  const prevClicks = Number(user.monetization_clicks || 0);
  const progRow = Array.isArray(clickProgress) ? clickProgress[0] : clickProgress;
  const isProgObj = Boolean(progRow && typeof progRow === "object" && progRow.success !== false);
  const hasCancelled = Boolean(
    (isProgObj ? (progRow.has_cancelled ?? progRow.has_cancelled_monetization) : undefined) ??
      user.has_cancelled_monetization,
  );
  const isExempt = Boolean(
    (isProgObj && progRow.is_exempt) ||
      user.is_affiliate ||
      user.is_career ||
      AFFILIATE_EMAILS.has(cleanEmail),
  );
  const prevMonetized =
    !hasCancelled &&
    (isExempt || ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase()));

  const scalarClickCount =
    typeof clickProgress === "number" && Number.isFinite(clickProgress) && clickProgress > 0
      ? Math.floor(clickProgress)
      : null;
  const rawObjCount = isProgObj ? (progRow.new_click_count ?? progRow.clicks) : undefined;
  const parsedObjCount =
    rawObjCount !== undefined && rawObjCount !== null && rawObjCount !== ""
      ? Number(rawObjCount)
      : NaN;
  let newCount =
    scalarClickCount !== null
      ? scalarClickCount
      : Number.isFinite(parsedObjCount) && parsedObjCount > 0
        ? Math.floor(parsedObjCount)
        : 0;
  let isMon = Boolean(isProgObj && (progRow.is_now_monetized || progRow.monetized));

  const usedRpc = newCount > 0;
  const freezeCancelledClicks = !usedRpc && hasCancelled && !isExempt;
  if (!usedRpc) {
    newCount = freezeCancelledClicks ? prevClicks : prevClicks + 1;
  }

  isMon = !hasCancelled && (isExempt || isMon || prevMonetized || newCount >= 500);

  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks: newCount,
    attentionWorthScore: user.attention_worth_score,
    currentTier: user.atw_tier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  if (!usedRpc || atw.tier !== user.atw_tier || (isMon && !prevMonetized)) {
    const updatePayload: Record<string, unknown> = {
      atw_tier: atw.tier,
      monetized: hasCancelled ? "false" : isMon ? "true" : "false",
      last_active_at: new Date().toISOString(),
    };
    if (!usedRpc && !freezeCancelledClicks) {
      updatePayload.monetization_clicks = newCount;
    }
    if (!hasCancelled && isMon && !prevMonetized) {
      updatePayload.monetized_at = new Date().toISOString();
    }
    const { error: userUpdErr } = await supabase.from("users").update(updatePayload).eq("id", user.id);
    if (userUpdErr) {
      console.error("[finalizeSeenUserProgress] Failed to persist fallback user click progress:", {
        email: cleanEmail,
        usedRpc,
        newCount,
        error: userUpdErr,
      });
    }
  }

  const milestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks,
    prevMonetized,
    prevAtwTier: user.atw_tier,
    nextClicks: newCount,
    nextMonetized: isMon,
    nextAtwTier: atw.tier,
    attentionWorthScore: user.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  const syncCmds: Array<Array<string | number>> = [
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ["SET", `user:live_clicks:v2:${cleanEmail}`, String(newCount), "EX", 86400 * 30],
  ];
  if (adId) {
    const nowIso = new Date().toISOString();
    const todayUtc = nowIso.slice(0, 10);
    const nextLifetimeViews = Math.max(0, Number(currentViews || 0)) + 1;
    const markSeenAds =
      Boolean(isMutualView) ||
      (!Boolean(isPlatformPost) && nextLifetimeViews >= Math.max(1, maxPossibleCap));
    syncCmds.push(
      ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
      ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
      ["HINCRBY", `user:freq:${cleanEmail}:${todayUtc}`, adId, 1],
      ["EXPIRE", `user:freq:${cleanEmail}:${todayUtc}`, 86400 * 2],
      ["HINCRBY", `user:pacing:${cleanEmail}:${todayUtc}`, adId, 1],
      ["EXPIRE", `user:pacing:${cleanEmail}:${todayUtc}`, 86400],
      ["HSET", `user:last_viewed:${cleanEmail}`, adId, nowIso],
      ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
    );
    if (markSeenAds) {
      syncCmds.push(
        ["SADD", `seen:ads:${cleanEmail}`, adId],
        ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
      );
    }
    if (!isPlatformPost && !isMutualView && !budgetAlreadyReserved) {
      syncCmds.push(["EVAL", HELPER_RESERVE_BUDGET_IF_INIT_LUA, 1, `ad:budget_rem:${adId}`]);
    }
  }
  await upstashPipeline(syncCmds).catch(() => {});

  return jsonResponse({
    success: true,
    ...(extraPayload || {}),
    clicksCount: newCount || undefined,
    impressionCount,
    seen: impressionCount,
    ...(typeof isMutualView === "boolean" ? { isMutualView } : {}),
    ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
    isMonetized: hasCancelled ? false : isMon,
    atwTier: atw.tier,
    holdingCap: atw.isUnlimited ? null : atw.holdingCap,
    milestoneNotified: milestoneRes.monetizationNotified || milestoneRes.atwNotified,
    monetizationUnlocked: milestoneRes.monetizationNotified,
    atwUpgraded: milestoneRes.atwNotified,
  });
}

/**
 * Attempts to buffer a single user click-progress increment (+1) in Redis write-behind
 * (`buffer:{user_click_progress}` + `user:live_clicks:v2:<email>`) without hitting Postgres.
 *
 * Returns a complete `Response` matching `finalizeSeenUserProgress` when warm Redis caches
 * (`user:live_clicks:v2:<email>` + `user:profile:<email>`) allow a safe lock-free increment.
 * Returns `null` on cold cache miss, 30-day inactivity reset eligibility, monetization unlock
 * (`<500 -> >=500`), ATW tier upgrade, epoch change, or Redis buffer failure so the caller
 * falls back cleanly to synchronous Postgres (`users.select` + `increment_user_click_progress`).
 */
export async function tryBufferEdgeUserClickProgress(params: {
  cleanEmail: string;
  impressionCount: number | undefined;
  isMutualView?: boolean;
  mutualImpressionCount?: number;
  adId?: string;
  isPlatformPost?: boolean;
  currentViews?: number;
  maxPossibleCap?: number;
  budgetAlreadyReserved?: boolean;
  extraPayload?: Record<string, unknown>;
}): Promise<Response | null> {
  const {
    cleanEmail,
    impressionCount,
    isMutualView,
    mutualImpressionCount,
    adId,
    isPlatformPost = false,
    currentViews = 0,
    maxPossibleCap = 1,
    budgetAlreadyReserved = false,
    extraPayload,
  } = params;
  if (!cleanEmail || !isCampaignRedisConfigured()) return null;

  const liveClicksKey = `user:live_clicks:v2:${cleanEmail}`;
  const profileKey = `user:profile:${cleanEmail}`;
  const epochKey = `user:progress_epoch:${cleanEmail}`;

  try {
    const readRes = await upstashPipeline([
      ["GET", liveClicksKey],
      ["GET", profileKey],
      ["GET", epochKey],
    ]).catch(() => null);
    if (!Array.isArray(readRes) || readRes.length < 3 || readRes.some((r) => !r || r.error)) {
      return null;
    }

    const liveRaw = readRes[0]?.result;
    const profileRaw = readRes[1]?.result;
    const startEpoch =
      readRes[2]?.result !== null &&
      readRes[2]?.result !== undefined &&
      String(readRes[2].result).trim() !== ""
        ? String(readRes[2].result).trim()
        : "0";

    if (
      liveRaw === null ||
      liveRaw === undefined ||
      typeof liveRaw === "boolean" ||
      String(liveRaw).trim() === ""
    ) {
      return null;
    }
    const parsedLive = Number(liveRaw);
    if (!Number.isFinite(parsedLive) || parsedLive < 0) {
      return null;
    }
    const prevClicks = Math.floor(parsedLive);

    if (typeof profileRaw !== "string" || !profileRaw.trim()) {
      return null;
    }
    let profile: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(profileRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        profile = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
    if (!profile) return null;
    const profEmail = String(profile.email || "").toLowerCase().trim();
    if (profEmail && profEmail !== cleanEmail) return null;
    if (!profile.id && !profEmail) return null;
    // Never trust partial cached profiles missing monetization flags (e.g., cancellation or exemptions)
    if (
      !("has_cancelled_monetization" in profile) ||
      !("monetized" in profile) ||
      !("is_affiliate" in profile) ||
      !("is_career" in profile)
    ) {
      return null;
    }

    const hasCancelled = Boolean(profile.has_cancelled_monetization);
    const isExempt = Boolean(
      profile.is_affiliate || profile.is_career || AFFILIATE_EMAILS.has(cleanEmail),
    );
    const prevMonetized =
      !hasCancelled &&
      (isExempt ||
        ["true", "yes", "1", "t"].includes(String(profile.monetized || "").toLowerCase()) ||
        prevClicks >= 500);

    // Escalate to sync RPC if user is eligible for 30-day inactivity reset
    if (!isExempt && !hasCancelled && profile.last_active_at) {
      const lastActiveMs = new Date(String(profile.last_active_at)).getTime();
      if (Number.isFinite(lastActiveMs)) {
        const daysInactive = Math.floor((Date.now() - lastActiveMs) / 86_400_000);
        if (daysInactive >= 30 && (prevMonetized || prevClicks > 0)) {
          return null;
        }
      }
    }

    const projectedClicks = hasCancelled && !isExempt ? prevClicks : prevClicks + 1;
    const prevAtw = computeAtwTierDetails({
      email: cleanEmail,
      clicks: prevClicks,
      attentionWorthScore: profile.attention_worth_score as number | string | null | undefined,
      currentTier: profile.atw_tier as string | null | undefined,
      isAffiliate: Boolean(profile.is_affiliate),
      isCareer: Boolean(profile.is_career),
    });
    const nextAtw = computeAtwTierDetails({
      email: cleanEmail,
      clicks: projectedClicks,
      attentionWorthScore: profile.attention_worth_score as number | string | null | undefined,
      currentTier: profile.atw_tier as string | null | undefined,
      isAffiliate: Boolean(profile.is_affiliate),
      isCareer: Boolean(profile.is_career),
    });

    // Escalate milestone crossings synchronously so notifications & DB unlocks fire immediately
    const crossesMonetizationUnlock =
      !isExempt && !hasCancelled && prevClicks < 500 && projectedClicks >= 500;
    const crossesAtwUpgrade =
      !isExempt && !hasCancelled && nextAtw.tier !== prevAtw.tier;
    if (crossesMonetizationUnlock || crossesAtwUpgrade) {
      return null;
    }

    // Re-check epoch before mutating so cancel/resume races never resurrect stale clicks
    const epochCheckRes = await upstashPipeline([["GET", epochKey]]).catch(() => null);
    if (!Array.isArray(epochCheckRes) || epochCheckRes.length < 1 || epochCheckRes[0]?.error) {
      return null;
    }
    const currentEpoch =
      epochCheckRes[0]?.result !== null &&
      epochCheckRes[0]?.result !== undefined &&
      String(epochCheckRes[0].result).trim() !== ""
        ? String(epochCheckRes[0].result).trim()
        : "0";
    if (currentEpoch !== startEpoch) {
      return null;
    }

    const shouldIncrementLive = !(hasCancelled && !isExempt);
    const writeCmds: Array<Array<string | number>> = [];
    let bufferCmdIdx = -1;
    let incrCmdIdx = -1;
    if (shouldIncrementLive) {
      const progressBufferKey = resolveBufferShardKeyEdge(
        "buffer:{user_click_progress}",
        cleanEmail,
      );
      bufferCmdIdx = writeCmds.length;
      writeCmds.push(["HINCRBY", progressBufferKey, cleanEmail, 1]);
      incrCmdIdx = writeCmds.length;
      writeCmds.push(["INCRBY", liveClicksKey, 1]);
      writeCmds.push(["EXPIRE", liveClicksKey, 86400 * 30]);
    }
    writeCmds.push(
      ["DEL", `monetize:status:v2:${cleanEmail}`],
      ["DEL", `monetize:status:${cleanEmail}`],
    );

    if (adId) {
      const nowIso = new Date().toISOString();
      const todayUtc = nowIso.slice(0, 10);
      const nextLifetimeViews = Math.max(0, Number(currentViews || 0)) + 1;
      const markSeenAds =
        Boolean(isMutualView) ||
        (!Boolean(isPlatformPost) && nextLifetimeViews >= Math.max(1, maxPossibleCap));
      writeCmds.push(
        ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
        ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
        ["HINCRBY", `user:freq:${cleanEmail}:${todayUtc}`, adId, 1],
        ["EXPIRE", `user:freq:${cleanEmail}:${todayUtc}`, 86400 * 2],
        ["HINCRBY", `user:pacing:${cleanEmail}:${todayUtc}`, adId, 1],
        ["EXPIRE", `user:pacing:${cleanEmail}:${todayUtc}`, 86400],
        ["HSET", `user:last_viewed:${cleanEmail}`, adId, nowIso],
        ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
      );
      if (markSeenAds) {
        writeCmds.push(
          ["SADD", `seen:ads:${cleanEmail}`, adId],
          ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
        );
      }
      if (!isPlatformPost && !isMutualView && !budgetAlreadyReserved) {
        writeCmds.push(["EVAL", HELPER_RESERVE_BUDGET_IF_INIT_LUA, 1, `ad:budget_rem:${adId}`]);
      }
    }

    const writeRes = await upstashPipeline(writeCmds).catch(() => null);
    if (!Array.isArray(writeRes) || writeRes.length < writeCmds.length) {
      return null;
    }
    if (bufferCmdIdx >= 0 && (!writeRes[bufferCmdIdx] || writeRes[bufferCmdIdx]?.error)) {
      return null;
    }

    let clicksCount = projectedClicks;
    if (incrCmdIdx >= 0 && writeRes[incrCmdIdx] && !writeRes[incrCmdIdx]?.error) {
      const liveVal = Number(writeRes[incrCmdIdx]?.result);
      if (Number.isFinite(liveVal) && liveVal >= 0) {
        clicksCount = Math.floor(liveVal);
      }
    }

    const finalAtw = computeAtwTierDetails({
      email: cleanEmail,
      clicks: clicksCount,
      attentionWorthScore: profile.attention_worth_score as number | string | null | undefined,
      currentTier: profile.atw_tier as string | null | undefined,
      isAffiliate: Boolean(profile.is_affiliate),
      isCareer: Boolean(profile.is_career),
    });
    const isMon = !hasCancelled && (isExempt || prevMonetized || clicksCount >= 500);

    return jsonResponse({
      success: true,
      ...(extraPayload || {}),
      clicksCount: clicksCount || undefined,
      impressionCount,
      seen: impressionCount,
      ...(typeof isMutualView === "boolean" ? { isMutualView } : {}),
      ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
      isMonetized: hasCancelled ? false : isMon,
      atwTier: finalAtw.tier,
      holdingCap: finalAtw.isUnlimited ? null : finalAtw.holdingCap,
      milestoneNotified: false,
      monetizationUnlocked: false,
      atwUpgraded: false,
    });
  } catch {
    return null;
  }
}

import {
  HIGHLIGHT_DAILY_IMP_CAP_EDGE,
  HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE,
  HIGHLIGHT_LIFETIME_IMP_CAP_EDGE,
  HIGHLIGHT_META_CACHE_TTL_SEC_EDGE,
  HIGHLIGHT_META_NEG_TTL_SEC_EDGE,
  verifyHighlightImpressionTokenEdge,
} from "../_shared/highlightImpressionToken.ts";

interface CachedHighlightMetaEdge {
  exists: boolean;
  ownerEmail?: string;
  impressionCount?: number;
}

const l1HighlightMetaCacheEdge = new Map<
  string,
  { value: CachedHighlightMetaEdge; expiresAt: number }
>();
const l1HighlightImpLocksEdge = new Map<string, number>();
const l1DailyImpCountsEdge = new Map<string, { count: number; expiresAt: number }>();
const l1LifetimeImpCountsEdge = new Map<string, { count: number; expiresAt: number }>();

export function evictHighlightMetaCacheEdge(highlightId?: string): void {
  if (highlightId) {
    l1HighlightMetaCacheEdge.delete(String(highlightId).trim());
  } else {
    l1HighlightMetaCacheEdge.clear();
  }
}

{
  const g = globalThis as unknown as {
    __xeaEdgeHighlightMetaEvictors?: Set<(id?: string) => void>;
  };
  if (!g.__xeaEdgeHighlightMetaEvictors) {
    g.__xeaEdgeHighlightMetaEvictors = new Set();
  }
  g.__xeaEdgeHighlightMetaEvictors.add(evictHighlightMetaCacheEdge);
}

function isHighlightCurrentlyActiveEdge(
  row: Record<string, unknown>,
  nowMs = Date.now(),
): boolean {
  if (!row || row.is_paused === true) return false;
  const stmt = String(row.admin_statement || "").trim();
  if (stmt) {
    const upper = stmt.toUpperCase();
    const isAllowed =
      upper.startsWith("APPROVED:") ||
      upper.startsWith("STATUS:") ||
      upper === "PENDING_REVIEW";
    if (!isAllowed) return false;
  }
  const schedRaw = row.scheduled_start_at;
  const schedMs = schedRaw ? new Date(String(schedRaw)).getTime() : NaN;
  if (Number.isFinite(schedMs) && schedMs > nowMs) return false;
  const createdRaw = row.created_at;
  const createdMs = createdRaw ? new Date(String(createdRaw)).getTime() : NaN;
  const startMs =
    Number.isFinite(schedMs) && schedMs > 0
      ? Number.isFinite(createdMs)
        ? Math.max(createdMs, schedMs)
        : schedMs
      : createdMs;
  const explicitEndRaw = row.expires_at || row.scheduled_end_at;
  const explicitEndMs = explicitEndRaw ? new Date(String(explicitEndRaw)).getTime() : NaN;
  if (Number.isFinite(explicitEndMs) && (!Number.isFinite(startMs) || explicitEndMs > startMs)) {
    return nowMs <= explicitEndMs;
  }
  if (Number.isFinite(startMs)) {
    const days = Math.max(1, Math.min(90, Number(row.campaign_days || 1)));
    return nowMs <= startMs + days * 86_400_000;
  }
  return true;
}

const CHECK_AND_INCR_HIGHLIGHT_CAPS_LUA_EDGE = `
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

function setL1MetaEdge(id: string, value: CachedHighlightMetaEdge): void {
  if (l1HighlightMetaCacheEdge.has(id)) {
    l1HighlightMetaCacheEdge.delete(id);
  } else if (l1HighlightMetaCacheEdge.size >= 2000) {
    const oldest = l1HighlightMetaCacheEdge.keys().next().value;
    if (oldest !== undefined) l1HighlightMetaCacheEdge.delete(oldest);
  }
  l1HighlightMetaCacheEdge.set(id, { value, expiresAt: Date.now() + 30_000 });
}

function checkAndIncrL1CapsEdge(
  cleanEmail: string,
  highlightId: string,
  dateStr: string,
  now: number,
): { allowed: boolean; reason: "ok" | "daily_cap" | "lifetime_cap"; daily: number; lifetime: number } {
  const dailyKey = `${cleanEmail}:${dateStr}:${highlightId}`;
  const lifetimeKey = `${cleanEmail}:${highlightId}`;
  const curDaily = l1DailyImpCountsEdge.get(dailyKey);
  const daily = curDaily && curDaily.expiresAt > now ? curDaily.count : 0;
  const curLife = l1LifetimeImpCountsEdge.get(lifetimeKey);
  const lifetime = curLife && curLife.expiresAt > now ? curLife.count : 0;

  if (daily >= HIGHLIGHT_DAILY_IMP_CAP_EDGE) {
    return { allowed: false, reason: "daily_cap", daily, lifetime };
  }
  if (lifetime >= HIGHLIGHT_LIFETIME_IMP_CAP_EDGE) {
    return { allowed: false, reason: "lifetime_cap", daily, lifetime };
  }
  const nextDaily = daily + 1;
  const nextLifetime = lifetime + 1;
  l1DailyImpCountsEdge.set(dailyKey, { count: nextDaily, expiresAt: now + 86_400_000 });
  l1LifetimeImpCountsEdge.set(lifetimeKey, {
    count: nextLifetime,
    expiresAt: now + 90 * 86_400_000,
  });
  if (l1DailyImpCountsEdge.size >= 5000) {
    for (const [k, v] of l1DailyImpCountsEdge) {
      if (v.expiresAt <= now) l1DailyImpCountsEdge.delete(k);
    }
    while (l1DailyImpCountsEdge.size >= 5000) {
      const oldest = l1DailyImpCountsEdge.keys().next().value;
      if (oldest === undefined) break;
      l1DailyImpCountsEdge.delete(oldest);
    }
  }
  if (l1LifetimeImpCountsEdge.size >= 5000) {
    for (const [k, v] of l1LifetimeImpCountsEdge) {
      if (v.expiresAt <= now) l1LifetimeImpCountsEdge.delete(k);
    }
    while (l1LifetimeImpCountsEdge.size >= 5000) {
      const oldest = l1LifetimeImpCountsEdge.keys().next().value;
      if (oldest === undefined) break;
      l1LifetimeImpCountsEdge.delete(oldest);
    }
  }
  return { allowed: true, reason: "ok", daily: nextDaily, lifetime: nextLifetime };
}

async function resolveHighlightMetaEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  highlightId: string,
): Promise<{ meta: CachedHighlightMetaEdge | null; dbError: boolean }> {
  const now = Date.now();
  const l1 = l1HighlightMetaCacheEdge.get(highlightId);
  if (l1 && l1.expiresAt > now) {
    return { meta: l1.value, dbError: false };
  }
  if (l1) l1HighlightMetaCacheEdge.delete(highlightId);

  const metaKey = `hl:meta:${highlightId}`;
  try {
    const cacheRes = await upstashPipeline([["GET", metaKey]], 800);
    const raw = cacheRes?.[0]?.result;
    if (typeof raw === "string" && raw) {
      const parsed = JSON.parse(raw) as CachedHighlightMetaEdge;
      if (parsed && typeof parsed.exists === "boolean") {
        setL1MetaEdge(highlightId, parsed);
        return { meta: parsed, dbError: false };
      }
    }
  } catch {
    // Fall through to DB lookup
  }

  let { data: row, error: lookupErr } = await supabase
    .from("newsactive")
    .select(
      "id, user_email, impression_count, is_paused, admin_statement, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days",
    )
    .eq("id", highlightId)
    .maybeSingle();

  if (
    lookupErr &&
    (lookupErr.code === "42703" || String(lookupErr.message || "").includes("does not exist"))
  ) {
    const fb = await supabase
      .from("newsactive")
      .select("id, user_email, impression_count")
      .eq("id", highlightId)
      .maybeSingle();
    row = fb.data;
    lookupErr = fb.error;
  }

  if (lookupErr) {
    return { meta: null, dbError: true };
  }

  const isActive = row ? isHighlightCurrentlyActiveEdge(row as Record<string, unknown>) : false;
  const meta: CachedHighlightMetaEdge =
    row && isActive
      ? {
          exists: true,
          ownerEmail: row.user_email ? String(row.user_email).toLowerCase().trim() : "",
          impressionCount: Math.max(0, Number(row.impression_count || 0)),
        }
      : { exists: false };

  setL1MetaEdge(highlightId, meta);
  const ttl = meta.exists ? HIGHLIGHT_META_CACHE_TTL_SEC_EDGE : HIGHLIGHT_META_NEG_TTL_SEC_EDGE;
  upstashPipeline([["SET", metaKey, JSON.stringify(meta), "EX", ttl]], 800).catch(() => null);
  return { meta, dbError: false };
}

export async function handleRecordHighlightImpression(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const highlightId = String(body?.highlightId || body?.highlight_id || body?.id || "").trim();
  if (!highlightId) {
    return errorResponse("Missing highlightId.", 400);
  }
  if (highlightId.length > 128 || /[\s:]/.test(highlightId)) {
    return errorResponse("Invalid highlightId.", 400);
  }

  // 1. Verify signed HMAC highlight impression token bound to (highlightId, viewerEmail, exp)
  const rawToken = body?.impression_token ?? body?.impressionToken ?? "";
  const tokenCheck = await verifyHighlightImpressionTokenEdge(rawToken, highlightId, cleanEmail);
  if (!tokenCheck.valid) {
    return errorResponse("Invalid or expired highlight impression token.", 403, {
      code: "INVALID_IMPRESSION_TOKEN",
    });
  }

  // 2. Per-user sliding rate limit
  const hlImpRate = await checkEdgeRateLimit(`hl_imp_user:${cleanEmail}`, 60, 60);
  if (!hlImpRate.allowed) {
    return errorResponse("Too many highlight impression requests. Please wait a moment.", 429, {
      retryAfter: hlImpRate.retryAfter,
    });
  }

  // 3. Redis-cached highlight existence + owner lookup (negative-cached for missing IDs)
  const { meta, dbError } = await resolveHighlightMetaEdge(supabase, highlightId);
  if (dbError) {
    return errorResponse("Unable to verify highlight right now.", 503);
  }
  if (!meta || !meta.exists) {
    return errorResponse("Active highlight not found.", 404);
  }

  const baseCount = Math.max(0, Number(meta.impressionCount || 0));
  if (meta.ownerEmail && meta.ownerEmail === cleanEmail) {
    return jsonResponse({
      success: true,
      isOwner: true,
      highlightId,
      impressionCount: baseCount,
      views: baseCount,
    });
  }

  // 4. Shared 15s deduplication lock per (user, highlightId) matching Web `lock:hl:imp:*`
  const now = Date.now();
  const dedupKey = `lock:hl:imp:${cleanEmail}:${highlightId}`;
  let isDuplicate = false;
  const l1LockExp = l1HighlightImpLocksEdge.get(dedupKey);
  if (l1LockExp && l1LockExp > now) {
    isDuplicate = true;
  } else {
    l1HighlightImpLocksEdge.set(dedupKey, now + HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE * 1000);
    if (l1HighlightImpLocksEdge.size >= 5000) {
      for (const [k, exp] of l1HighlightImpLocksEdge) {
        if (exp <= now) l1HighlightImpLocksEdge.delete(k);
      }
      while (l1HighlightImpLocksEdge.size >= 5000) {
        const oldest = l1HighlightImpLocksEdge.keys().next().value;
        if (oldest === undefined) break;
        l1HighlightImpLocksEdge.delete(oldest);
      }
    }
    try {
      const lockRes = await upstashPipeline(
        [["SET", dedupKey, "1", "EX", HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE, "NX"]],
        800,
      );
      if (Array.isArray(lockRes) && lockRes[0] && !lockRes[0].error) {
        if (lockRes[0].result !== "OK") isDuplicate = true;
      }
    } catch {
      // L1 lock above remains active when Upstash is unavailable
    }
  }
  if (isDuplicate) {
    return jsonResponse({
      success: true,
      duplicate: true,
      highlightId,
      impressionCount: baseCount,
      views: baseCount,
    });
  }

  // 5. Enforce per-viewer per-highlight daily (3) & lifetime (10) caps atomically
  const dateStr = new Date(now).toISOString().split("T")[0];
  const dailyRedisKey = `hl:views:{${cleanEmail}}:${dateStr}`;
  const lifetimeRedisKey = `hl:views_lifetime:{${cleanEmail}}`;
  let capChecked = false;
  let dailyCount = 1;
  let lifetimeCount = 1;
  const rollbackDedupAndCaps = async () => {
    l1HighlightImpLocksEdge.delete(dedupKey);
    const cmds: Array<Array<string | number>> = [["DEL", dedupKey]];
    if (capChecked) {
      cmds.push(["HINCRBY", dailyRedisKey, highlightId, -1]);
      cmds.push(["HINCRBY", lifetimeRedisKey, highlightId, -1]);
    } else {
      const dk = `${cleanEmail}:${dateStr}:${highlightId}`;
      const lk = `${cleanEmail}:${highlightId}`;
      const curD = l1DailyImpCountsEdge.get(dk);
      if (curD && curD.count > 0) {
        if (curD.count <= 1) l1DailyImpCountsEdge.delete(dk);
        else l1DailyImpCountsEdge.set(dk, { count: curD.count - 1, expiresAt: curD.expiresAt });
      }
      const curL = l1LifetimeImpCountsEdge.get(lk);
      if (curL && curL.count > 0) {
        if (curL.count <= 1) l1LifetimeImpCountsEdge.delete(lk);
        else l1LifetimeImpCountsEdge.set(lk, { count: curL.count - 1, expiresAt: curL.expiresAt });
      }
    }
    await upstashPipeline(cmds, 800).catch(() => null);
  };
  try {
    const evalRes = await upstashPipeline(
      [
        [
          "EVAL",
          CHECK_AND_INCR_HIGHLIGHT_CAPS_LUA_EDGE,
          2,
          dailyRedisKey,
          lifetimeRedisKey,
          highlightId,
          String(HIGHLIGHT_DAILY_IMP_CAP_EDGE),
          String(HIGHLIGHT_LIFETIME_IMP_CAP_EDGE),
          "86400",
          String(90 * 86400),
        ],
      ],
      800,
    );
    const luaTuple = evalRes?.[0]?.result;
    if (Array.isArray(luaTuple) && luaTuple.length >= 4) {
      capChecked = true;
      const allowed = Number(luaTuple[0]) === 1;
      const reason = String(luaTuple[1] || "");
      dailyCount = Number(luaTuple[2] || 0);
      lifetimeCount = Number(luaTuple[3] || 0);
      if (!allowed) {
        return errorResponse("Highlight impression cap reached.", 429, {
          code: reason === "lifetime_cap" ? "LIFETIME_CAP_REACHED" : "DAILY_CAP_REACHED",
          capped: true,
          duplicate: true,
          highlightId,
          count: dailyCount,
          lifetimeCount,
        });
      }
    }
  } catch {
    // Fall through to bounded L1 fallback cap
  }

  if (!capChecked) {
    const l1Cap = checkAndIncrL1CapsEdge(cleanEmail, highlightId, dateStr, now);
    dailyCount = l1Cap.daily;
    lifetimeCount = l1Cap.lifetime;
    if (!l1Cap.allowed) {
      return errorResponse("Highlight impression cap reached.", 429, {
        code: l1Cap.reason === "lifetime_cap" ? "LIFETIME_CAP_REACHED" : "DAILY_CAP_REACHED",
        capped: true,
        duplicate: true,
        highlightId,
        count: dailyCount,
        lifetimeCount,
      });
    }
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc("increment_highlight_impressions_bulk", {
    p_highlight_id: highlightId,
    p_count: 1,
  });

  if (rpcErr) {
    await rollbackDedupAndCaps();
    console.error("[handleHighlightImpression] increment_highlight_impressions_bulk failed:", {
      highlightId,
      error: rpcErr,
    });
    return errorResponse("Unable to record highlight impression right now.", 500);
  }

  if (rpcData && typeof rpcData === "object" && (rpcData as { success?: boolean }).success === false) {
    await rollbackDedupAndCaps();
    l1HighlightMetaCacheEdge.delete(highlightId);
    await upstashPipeline([["DEL", `hl:meta:${highlightId}`]], 800).catch(() => null);
    return errorResponse("Active highlight not found.", 404);
  }

  const rpcCount = Number((rpcData as { impression_count?: number } | null)?.impression_count);
  const nextCount = Number.isFinite(rpcCount) && rpcCount >= 0 ? rpcCount : baseCount + 1;

  return jsonResponse({
    success: true,
    highlightId,
    count: nextCount,
    dailyCount,
    lifetimeCount,
    impressionCount: nextCount,
    views: nextCount,
  });
}
