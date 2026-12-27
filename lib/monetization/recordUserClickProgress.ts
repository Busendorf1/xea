import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import * as cacheModule from "@/lib/utils/cache";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { computeAtwTierDetails, DEFAULT_ATTENTION_WORTH_SCORE } from "@/lib/attentionTierEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";
import {
  getBufferRoutedAndLegacyKeys,
  REDIS_KEY_USER_CLICK_PROGRESS,
  resolveBufferShardKey,
} from "@/lib/impressions/constants";

export interface RecordUserClickProgressInput {
  email: string;
  count?: number;
  nowIso?: string;
  /**
   * - `"immediate"` (default): calls `increment_user_click_progress` RPC synchronously.
   * - `"buffered"`: buffers click progress delta in Redis (`buffer:{user_click_progress}`)
   *   and updates `user:live_clicks:v2:<email>` atomically on the hot path (zero per-request
   *   `users FOR UPDATE` row lock!). Automatically falls back to `"immediate"` when:
   *     - Redis is unavailable or buffer pipeline fails (zero silent loss),
   *     - cold cache miss where the `users` row cannot be read, or
   *     - the event crosses a monetization unlock (`<500 -> >=500`) or ATW tier upgrade milestone.
   */
  mode?: "immediate" | "buffered";
  /**
   * When the caller already knows the account is admin-disabled (`monetized === "no"`),
   * skip `increment_user_click_progress` RPC so Postgres cannot flip `'no'` back to `'true'` or `'false'`.
   */
  isMonetizationDisabled?: boolean;
}

export interface RecordUserClickProgressResult {
  clicksCount: number;
  prevClicks: number;
  isMonetized: boolean;
  prevMonetized: boolean;
  hasCancelled: boolean;
  monetizationDisabled?: boolean;
  isExempt: boolean;
  atwTier: string;
  prevAtwTier: string | null | undefined;
  attentionWorthScore: number;
  monetizationUnlocked: boolean;
  atwUpgraded: boolean;
  milestoneNotified: boolean;
  wasReset: boolean;
}

// Single-key Redis Cluster-safe Lua script: atomically claims & clears one user's
// pending write-behind click progress delta before calling immediate Postgres RPC.
const CLAIM_USER_PROGRESS_LUA = `
local v = redis.call('HGET', KEYS[1], ARGV[1])
if v and tonumber(v) and tonumber(v) > 0 then
  redis.call('HDEL', KEYS[1], ARGV[1])
  return tonumber(v)
end
return 0
`;

function isAmbiguousRpcError(err: unknown): boolean {
  const errMsg = String((err as any)?.message || err || "").toLowerCase();
  const code = String((err as any)?.code || "").toLowerCase();
  return (
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnaborted" ||
    code === "57014" ||
    errMsg.includes("timeout") ||
    errMsg.includes("timed out") ||
    errMsg.includes("fetch failed") ||
    errMsg.includes("connection") ||
    errMsg.includes("network") ||
    errMsg.includes("aborted")
  );
}

async function claimPendingUserClickProgress(emailLower: string): Promise<number> {
  if (!isRedisReady() || !redisConnection || typeof (redisConnection as any).eval !== "function") {
    return 0;
  }
  const targetKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower);
  let total = 0;
  for (const key of targetKeys) {
    try {
      const raw = await (redisConnection as any).eval(
        CLAIM_USER_PROGRESS_LUA,
        1,
        key,
        emailLower
      );
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        total += Math.floor(parsed);
      }
    } catch {}
  }
  return total;
}

async function restorePendingUserClickProgress(emailLower: string, delta: number): Promise<void> {
  if (
    delta <= 0 ||
    !isRedisReady() ||
    !redisConnection ||
    typeof (redisConnection as any).hincrby !== "function"
  ) {
    return;
  }
  try {
    const targetKey = resolveBufferShardKey(REDIS_KEY_USER_CLICK_PROGRESS, emailLower);
    await (redisConnection as any).hincrby(targetKey, emailLower, delta);
  } catch {}
}

function parseBoolFlag(val: unknown): boolean {
  return (
    val === true ||
    val === "true" ||
    val === "yes" ||
    val === "1" ||
    val === "t" ||
    val === 1
  );
}

function isExplicitlyDisabledFlag(val: unknown): boolean {
  return typeof val === "string" && val.trim().toLowerCase() === "no";
}

async function getProgressEpoch(emailLower: string): Promise<string> {
  if (!isRedisReady() || !redisConnection || typeof (redisConnection as any).get !== "function") {
    return "0";
  }
  try {
    const raw = await redisConnection.get(`user:progress_epoch:${emailLower}`).catch(() => null);
    return raw !== null && raw !== undefined && String(raw).trim() !== "" ? String(raw).trim() : "0";
  } catch {
    return "0";
  }
}

async function tryBufferUserClickProgress(
  emailLower: string,
  count: number
): Promise<RecordUserClickProgressResult | { skipBuffer: "admin_disabled" } | null> {
  if (!isRedisReady() || !redisConnection) {
    return null;
  }

  const liveClicksKey = `user:live_clicks:v2:${emailLower}`;
  const startEpoch = await getProgressEpoch(emailLower);

  try {
    const [liveClicksRaw, profileRaw] = await Promise.all([
      typeof (redisConnection as any).get === "function"
        ? redisConnection.get(liveClicksKey).catch(() => null)
        : Promise.resolve(null),
      typeof (redisConnection as any).get === "function"
        ? redisConnection.get(`user:profile:${emailLower}`).catch(() => null)
        : Promise.resolve(null),
    ]);

    let profileObj: Record<string, any> | null = null;
    if (profileRaw) {
      try {
        const parsed = JSON.parse(profileRaw);
        if (parsed && typeof parsed === "object") {
          profileObj = parsed;
        }
      } catch {}
    }

    const parsedLiveClicks =
      liveClicksRaw !== null && liveClicksRaw !== undefined && String(liveClicksRaw).trim() !== ""
        ? Number(liveClicksRaw)
        : NaN;
    const hasLiveKey = Number.isFinite(parsedLiveClicks) && parsedLiveClicks >= 0;

    let baseUserRow: Record<string, any> | null = profileObj;
    let prevClicks = hasLiveKey ? Math.floor(parsedLiveClicks) : 0;

    // Read-only SELECT (NO FOR UPDATE row lock!) whenever live_clicks OR profile cache is missing:
    // - On cold live_clicks miss: seeds DB clicks + pending buffer delta accurately AND checks
    //   last_active_at so 30-day inactivity resets escalate immediately instead of showing stale clicks.
    // - On warm live_clicks + missing user:profile: prevents silently dropping has_cancelled_monetization,
    //   is_affiliate/is_career exemptions, or atw_tier / attention_worth_score rating boosts.
    let dbBaseClicks = 0;
    if (!hasLiveKey || !profileObj) {
      const { data: userRow, error: userErr } = await supabaseAdmin
        .from("users")
        .select(
          "id, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career, last_active_at"
        )
        .eq("email", emailLower)
        .maybeSingle();

      if (userErr || !userRow) {
        return null;
      }

      baseUserRow = userRow as Record<string, any>;
      dbBaseClicks = Math.max(0, Math.floor(Number(userRow.monetization_clicks || 0)));

      if (!hasLiveKey) {
        const readKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower);
        const pendingRaws =
          typeof (redisConnection as any).hget === "function"
            ? await Promise.all(
                readKeys.map((k) => redisConnection.hget(k, emailLower).catch(() => null))
              )
            : [];
        let pendingClicks = 0;
        for (const pendingRaw of pendingRaws) {
          if (pendingRaw !== null && pendingRaw !== undefined && String(pendingRaw).trim() !== "") {
            pendingClicks += Math.max(0, Math.floor(Number(pendingRaw) || 0));
          }
        }
        prevClicks = dbBaseClicks + pendingClicks;
      }
    }

    const hasCancelled = Boolean(baseUserRow?.has_cancelled_monetization);
    const isAdminDisabled =
      isExplicitlyDisabledFlag(baseUserRow?.monetized) ||
      Boolean(baseUserRow?.monetization_disabled);
    if (isAdminDisabled) {
      // Never buffer admin-disabled accounts into `buffer:{user_click_progress}`, because
      // an unpatched `increment_user_click_progress_batch` RPC would overwrite `'no'`.
      return { skipBuffer: "admin_disabled" };
    }
    const isExempt = isExemptFromBarriersAndInactivity(emailLower, baseUserRow as any);
    const prevMonetized =
      !hasCancelled &&
      !isAdminDisabled &&
      Boolean(isExempt || parseBoolFlag(baseUserRow?.monetized) || prevClicks >= 500);

    // Escalate to immediate RPC if cold/profile-miss row shows >= 30 days inactivity reset eligibility.
    if (!isExempt && !hasCancelled && !isAdminDisabled && baseUserRow?.last_active_at) {
      const lastActiveMs = new Date(baseUserRow.last_active_at).getTime();
      if (Number.isFinite(lastActiveMs)) {
        const daysInactive = Math.floor((Date.now() - lastActiveMs) / 86_400_000);
        if (daysInactive >= 30 && (prevMonetized || dbBaseClicks > 0 || prevClicks > 0)) {
          return null;
        }
      }
    }
    const prevAtwTier = baseUserRow?.atw_tier ?? (isExempt ? "Unlimited" : undefined);
    const attentionWorthScore = Number(
      baseUserRow?.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE
    );

    const projectedClicks = hasCancelled && !isExempt ? prevClicks : prevClicks + count;
    const prevTierDetails = computeAtwTierDetails(
      prevClicks,
      prevAtwTier,
      isExempt,
      attentionWorthScore
    );
    const nextTierDetails = computeAtwTierDetails(
      projectedClicks,
      prevAtwTier,
      isExempt,
      attentionWorthScore
    );

    // Only escalate to the immediate RPC on lifetime milestone crossings (500 unlock or ATW level up)
    // so congratulatory notifications and authoritative unlocks fire synchronously.
    const crossesMonetizationUnlock =
      !isExempt && !hasCancelled && !isAdminDisabled && prevClicks < 500 && projectedClicks >= 500;
    const crossesAtwUpgrade =
      !isExempt &&
      !hasCancelled &&
      !isAdminDisabled &&
      nextTierDetails.level >= 2 &&
      nextTierDetails.level > prevTierDetails.level;

    if (crossesMonetizationUnlock || crossesAtwUpgrade) {
      return null;
    }

    // Guard flush-generation epoch: if user cancelled/resumed mid-flight, do NOT buffer
    // or resurrect stale live_clicks — fall back to immediate RPC against authoritative DB state.
    const currentEpochBeforeWrite = await getProgressEpoch(emailLower);
    if (currentEpochBeforeWrite !== startEpoch) {
      return null;
    }

    let clicksCount = projectedClicks;
    const shouldIncrementLiveKey = !(hasCancelled && !isExempt);

    const progressBufferKey = resolveBufferShardKey(REDIS_KEY_USER_CLICK_PROGRESS, emailLower);
    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = (redisConnection as any).pipeline();
      let incrCmdIdx = -1;
      let cmdIdx = 0;

      pipe.hincrby(progressBufferKey, emailLower, count);
      cmdIdx++;

      if (shouldIncrementLiveKey) {
        if (typeof pipe.incrby === "function") {
          if (!hasLiveKey) {
            pipe.set(liveClicksKey, String(prevClicks), "EX", 86400 * 30, "NX");
            cmdIdx++;
          }
          incrCmdIdx = cmdIdx;
          pipe.incrby(liveClicksKey, count);
          cmdIdx++;
          if (typeof pipe.expire === "function") {
            pipe.expire(liveClicksKey, 86400 * 30);
            cmdIdx++;
          }
        } else {
          pipe.set(liveClicksKey, String(projectedClicks), "EX", 86400 * 30);
          cmdIdx++;
        }
      }

      pipe.del(`monetize:status:v2:${emailLower}`);
      pipe.del(`monetize:status:${emailLower}`);

      const pipeRes = await pipe.exec();
      if (pipeRes === null) {
        return null;
      }
      if (Array.isArray(pipeRes) && pipeRes.length > 0) {
        const bufferRes = pipeRes[0];
        if (Array.isArray(bufferRes) && bufferRes[0]) {
          return null;
        }
        if (incrCmdIdx >= 0 && Array.isArray(pipeRes[incrCmdIdx]) && !pipeRes[incrCmdIdx][0]) {
          const liveVal = Number(pipeRes[incrCmdIdx][1]);
          if (Number.isFinite(liveVal) && liveVal >= 0) {
            clicksCount = Math.floor(liveVal);
          }
        }
      }
    } else if (typeof (redisConnection as any).hincrby === "function") {
      await redisConnection.hincrby(progressBufferKey, emailLower, count);
      if (shouldIncrementLiveKey) {
        if (typeof (redisConnection as any).incrby === "function") {
          if (!hasLiveKey) {
            await redisConnection
              .set(liveClicksKey, String(prevClicks), "EX", 86400 * 30, "NX")
              .catch(() => {});
          }
          const liveVal = Number(await redisConnection.incrby(liveClicksKey, count));
          if (Number.isFinite(liveVal) && liveVal >= 0) {
            clicksCount = Math.floor(liveVal);
          }
          if (typeof (redisConnection as any).expire === "function") {
            await redisConnection.expire(liveClicksKey, 86400 * 30).catch(() => {});
          }
        } else {
          await redisConnection
            .set(liveClicksKey, String(projectedClicks), "EX", 86400 * 30)
            .catch(() => {});
        }
      }
      await Promise.allSettled([
        redisConnection.del(`monetize:status:v2:${emailLower}`),
        redisConnection.del(`monetize:status:${emailLower}`),
      ]);
    } else {
      return null;
    }

    const finalTierDetails = computeAtwTierDetails(
      clicksCount,
      prevAtwTier,
      isExempt,
      attentionWorthScore
    );

    return {
      clicksCount,
      prevClicks,
      isMonetized:
        hasCancelled || isAdminDisabled
          ? false
          : Boolean(isExempt || prevMonetized || clicksCount >= 500),
      prevMonetized,
      hasCancelled,
      monetizationDisabled: isAdminDisabled,
      isExempt,
      atwTier: finalTierDetails.tierCode,
      prevAtwTier,
      attentionWorthScore,
      monetizationUnlocked: false,
      atwUpgraded: false,
      milestoneNotified: false,
      wasReset: false,
    };
  } catch {
    return null;
  }
}

/**
 * Single authoritative click-progress helper for `/api/seen`, `/api/campaigns/click`, and `/api/campaigns/poll/vote`.
 * - In `"buffered"` mode (used by `/api/seen`), writes deltas into Redis `buffer:{user_click_progress}`
 *   to eliminate per-request `users FOR UPDATE` row locks, falling back safely to the immediate RPC on
 *   Redis unavailability, buffer failure, cold-miss unknown user, or milestone crossings.
 * - In `"immediate"` mode (default), calls `increment_user_click_progress` once (handling both rich JSONB
 *   and legacy scalar/row returns), awaits milestone notifications, updates `user:live_clicks:v2:<email>` +
 *   clears `monetize:status:v2:<email>` in 1 Redis pipeline, and ONLY deletes `user:profile:<email>` when
 *   `monetized` or `atw_tier` changed.
 */
export async function recordUserClickProgress(
  input: RecordUserClickProgressInput
): Promise<RecordUserClickProgressResult> {
  const emailLower = String(input.email || "").toLowerCase().trim();
  const count = Math.max(1, Math.floor(Number(input.count ?? 1) || 1));
  const nowIso = input.nowIso || new Date().toISOString();

  let isKnownAdminDisabled = Boolean(input.isMonetizationDisabled);
  if (input.mode === "buffered" && !isKnownAdminDisabled) {
    const bufferedResult = await tryBufferUserClickProgress(emailLower, count);
    if (bufferedResult && "skipBuffer" in bufferedResult) {
      isKnownAdminDisabled = true;
    } else if (bufferedResult) {
      return bufferedResult;
    }
  }

  const startEpoch = await getProgressEpoch(emailLower);

  // Atomically claim any pending write-behind delta in `buffer:{user_click_progress}` before
  // calling the immediate RPC so escalated milestones (e.g. 499 -> 500) and /click or /poll/vote
  // never drop pending views or regress `user:live_clicks:v2:<email>` backwards.
  const claimedPending = await claimPendingUserClickProgress(emailLower);
  const totalCount = count + claimedPending;

  // Never call increment_user_click_progress RPC for admin-disabled (`monetized === "no"`) accounts,
  // because unpatched SQL RPCs would overwrite `'no'` with `'true'` at >=500 clicks (or `'false'`).
  if (isKnownAdminDisabled) {
    const { data: disabledUser, error: disabledErr } = await supabaseAdmin
      .from("users")
      .select(
        "id, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career"
      )
      .eq("email", emailLower)
      .maybeSingle();

    if (disabledErr) {
      if (claimedPending > 0) {
        const epochNow = await getProgressEpoch(emailLower);
        if (epochNow === startEpoch) {
          await restorePendingUserClickProgress(emailLower, claimedPending);
        }
      }
      throw disabledErr;
    }

    if (!disabledUser) {
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`monetize:status:v2:${emailLower}`).catch(() => {}),
          redisConnection.del(`monetize:status:${emailLower}`).catch(() => {}),
        ]);
      }
      return {
        clicksCount: 0,
        prevClicks: 0,
        isMonetized: false,
        prevMonetized: false,
        hasCancelled: false,
        monetizationDisabled: true,
        isExempt: isExemptFromBarriersAndInactivity(emailLower),
        atwTier: "ATW1",
        prevAtwTier: undefined,
        attentionWorthScore: DEFAULT_ATTENTION_WORTH_SCORE,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
        wasReset: false,
      };
    }

    const prevClicks = Math.max(0, Number(disabledUser.monetization_clicks || 0));
    const hasCancelled = Boolean(disabledUser.has_cancelled_monetization);
    const isExempt = isExemptFromBarriersAndInactivity(emailLower, disabledUser as any);
    const effectiveDelta = hasCancelled && !isExempt ? 0 : totalCount;
    const clicksCount = prevClicks + effectiveDelta;
    const attentionWorthScore = Number(
      disabledUser.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE
    );
    const tierDetails = computeAtwTierDetails(
      clicksCount,
      disabledUser.atw_tier,
      isExempt,
      attentionWorthScore
    );
    const epochBeforeWrite = await getProgressEpoch(emailLower);
    if (epochBeforeWrite === startEpoch) {
      const updatePayload: Record<string, unknown> = {
        last_active_at: nowIso,
      };
      if (effectiveDelta > 0) {
        updatePayload.monetization_clicks = clicksCount;
        updatePayload.atw_tier = tierDetails.tierCode;
      }
      const updateQuery = disabledUser.id
        ? supabaseAdmin.from("users").update(updatePayload).eq("id", disabledUser.id)
        : supabaseAdmin.from("users").update(updatePayload).eq("email", emailLower);
      await Promise.resolve(updateQuery).catch(() => {});
    }

    if (isRedisReady()) {
      const epochNow = await getProgressEpoch(emailLower);
      const ops: Promise<unknown>[] = [
        redisConnection.del(`monetize:status:v2:${emailLower}`).catch(() => {}),
        redisConnection.del(`monetize:status:${emailLower}`).catch(() => {}),
      ];
      if (epochNow === startEpoch && !hasCancelled && effectiveDelta > 0) {
        ops.push(
          redisConnection
            .set(`user:live_clicks:v2:${emailLower}`, String(clicksCount), "EX", 86400 * 30)
            .catch(() => {})
        );
      }
      await Promise.allSettled(ops);
    }

    return {
      clicksCount,
      prevClicks,
      isMonetized: false,
      prevMonetized: false,
      hasCancelled,
      monetizationDisabled: true,
      isExempt,
      atwTier: tierDetails.tierCode,
      prevAtwTier: disabledUser.atw_tier,
      attentionWorthScore,
      monetizationUnlocked: false,
      atwUpgraded: false,
      milestoneNotified: false,
      wasReset: false,
    };
  }

  let rpcRes: any;
  try {
    rpcRes = await supabaseAdmin.rpc("increment_user_click_progress", {
      p_email: emailLower,
      p_count: totalCount,
    });
  } catch (rpcErr) {
    if (claimedPending > 0 && !isAmbiguousRpcError(rpcErr)) {
      const epochNow = await getProgressEpoch(emailLower);
      if (epochNow === startEpoch) {
        await restorePendingUserClickProgress(emailLower, claimedPending);
      }
    }
    throw rpcErr;
  }

  const rawData = rpcRes?.data;
  const firstItem = Array.isArray(rawData) ? rawData[0] : rawData;

  const isRichJsonb =
    !rpcRes?.error &&
    firstItem &&
    typeof firstItem === "object" &&
    ("prev_clicks" in firstItem ||
      "attention_worth_score" in firstItem ||
      "atw_tier" in firstItem ||
      "was_reset" in firstItem ||
      "success" in firstItem);

  let prevClicks = 0;
  let clicksCount = 0;
  let prevMonetized = false;
  let isMonetized = false;
  let hasCancelled = false;
  let isAdminDisabled = Boolean(input.isMonetizationDisabled);
  let isExempt = isExemptFromBarriersAndInactivity(emailLower);
  let prevAtwTier: string | null | undefined;
  let atwTier = isExempt ? "Unlimited" : "ATW1";
  let attentionWorthScore = DEFAULT_ATTENTION_WORTH_SCORE;
  let sqlMonetizationNotified = false;
  let sqlAtwNotified = false;
  let wasReset = false;

  if (isRichJsonb && (firstItem as any).success !== false) {
    const row = firstItem as Record<string, any>;
    prevClicks = Math.max(0, Number(row.prev_clicks ?? 0));
    clicksCount = Math.max(0, Number(row.new_click_count ?? 0));
    hasCancelled = Boolean(row.has_cancelled);
    prevMonetized = parseBoolFlag(row.prev_monetized);
    isAdminDisabled =
      isAdminDisabled ||
      isExplicitlyDisabledFlag(row.monetized) ||
      Boolean(row.monetization_disabled);
    isExempt = Boolean(row.is_exempt) || isExemptFromBarriersAndInactivity(emailLower);
    isMonetized =
      hasCancelled || isAdminDisabled
        ? false
        : Boolean(row.is_now_monetized || isExempt || clicksCount >= 500);
    prevAtwTier = row.prev_atw_tier ?? undefined;
    attentionWorthScore = Number(row.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE);
    wasReset = Boolean(row.was_reset);
    sqlMonetizationNotified = Boolean(row.monetization_notified);
    sqlAtwNotified = Boolean(row.atw_notified);

    const tierDetails = computeAtwTierDetails(
      clicksCount,
      (row.atw_tier as string | undefined) || prevAtwTier,
      isExempt,
      attentionWorthScore
    );
    atwTier = String(row.atw_tier || tierDetails.tierCode);
  } else {
    // Legacy scalar / [{ new_click_count, is_now_monetized }] / fallback path
    const { data: prevUserRow } = await supabaseAdmin
      .from("users")
      .select(
        "id, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career"
      )
      .eq("email", emailLower)
      .maybeSingle();

    prevClicks = Math.max(0, Number(prevUserRow?.monetization_clicks || 0));
    prevMonetized = parseBoolFlag(prevUserRow?.monetized);
    hasCancelled = Boolean(prevUserRow?.has_cancelled_monetization);
    isAdminDisabled = isAdminDisabled || isExplicitlyDisabledFlag(prevUserRow?.monetized);
    prevAtwTier = prevUserRow?.atw_tier;
    attentionWorthScore = Number(
      prevUserRow?.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE
    );
    isExempt = isExemptFromBarriersAndInactivity(emailLower, prevUserRow as any);

    const legacyRpcCount =
      !rpcRes?.error && typeof rawData === "number"
        ? Number(rawData)
        : !rpcRes?.error &&
          firstItem &&
          typeof firstItem === "object" &&
          typeof (firstItem as any).new_click_count === "number"
        ? Number((firstItem as any).new_click_count)
        : null;

    if (legacyRpcCount !== null && legacyRpcCount >= 0) {
      clicksCount = legacyRpcCount;
      isMonetized =
        hasCancelled || isAdminDisabled
          ? false
          : Boolean(
              isExempt ||
                (firstItem && typeof firstItem === "object" && (firstItem as any).is_now_monetized) ||
                prevMonetized ||
                clicksCount >= 500
            );
    } else {
      const effectiveDelta = hasCancelled && !isExempt ? 0 : totalCount;
      clicksCount = prevClicks + effectiveDelta;
      isMonetized =
        hasCancelled || isAdminDisabled
          ? false
          : Boolean(isExempt || prevMonetized || clicksCount >= 500);
      if (prevUserRow?.id && (effectiveDelta > 0 || (!isAdminDisabled && isMonetized && !prevMonetized))) {
        let fallbackFailed = false;
        try {
          const fallbackPayload: Record<string, unknown> = {
            monetization_clicks: clicksCount,
          };
          if (!isAdminDisabled) {
            fallbackPayload.monetized = isMonetized ? "true" : "false";
            if (isMonetized && !prevMonetized) {
              fallbackPayload.monetized_at = nowIso;
            }
          }
          const updOut = await supabaseAdmin
            .from("users")
            .update(fallbackPayload)
            .eq("id", prevUserRow.id);
          if (updOut?.error) {
            fallbackFailed = true;
          }
        } catch {
          fallbackFailed = true;
        }
        if (fallbackFailed && claimedPending > 0 && !isAmbiguousRpcError(rpcRes?.error)) {
          const epochNow = await getProgressEpoch(emailLower);
          if (epochNow === startEpoch) {
            await restorePendingUserClickProgress(emailLower, claimedPending);
          }
        }
      } else if (claimedPending > 0 && !isAmbiguousRpcError(rpcRes?.error)) {
        const epochNow = await getProgressEpoch(emailLower);
        if (epochNow === startEpoch) {
          await restorePendingUserClickProgress(emailLower, claimedPending);
        }
      }
    }

    const tierDetails = computeAtwTierDetails(
      clicksCount,
      prevAtwTier,
      isExempt,
      attentionWorthScore
    );
    atwTier = tierDetails.tierCode;

    const needsUserSync =
      (Boolean(atwTier) && atwTier !== prevAtwTier) ||
      (!hasCancelled && !isAdminDisabled && Boolean(isMonetized || isExempt) && !prevMonetized);

    if (needsUserSync) {
      const syncPayload: Record<string, unknown> = { atw_tier: atwTier };
      if (!hasCancelled && !isAdminDisabled && (isMonetized || isExempt) && !prevMonetized) {
        syncPayload.monetized = "true";
        syncPayload.monetized_at = nowIso;
      }
      const updateQuery = prevUserRow?.id
        ? supabaseAdmin.from("users").update(syncPayload).eq("id", prevUserRow.id)
        : supabaseAdmin.from("users").update(syncPayload).eq("email", emailLower);
      await Promise.resolve(updateQuery).catch(() => {});
    }
  }

  let monetizationUnlocked = false;
  let atwUpgraded = false;
  let milestoneNotified = false;

  if (typeof checkAndNotifyClickAndAtwMilestones === "function") {
    const milestoneRes = await checkAndNotifyClickAndAtwMilestones({
      email: emailLower,
      prevClicks,
      prevMonetized,
      prevAtwTier,
      nextClicks: clicksCount,
      nextMonetized: isMonetized,
      nextAtwTier: atwTier,
      attentionWorthScore,
      isExempt,
      hasCancelled,
      sqlMonetizationNotified,
      sqlAtwNotified,
    }).catch(() => null);

    if (milestoneRes) {
      monetizationUnlocked = Boolean(milestoneRes.monetizationNotified);
      atwUpgraded = Boolean(milestoneRes.atwNotified);
      milestoneNotified = monetizationUnlocked || atwUpgraded;
    }
  }

  const monetizedChanged = prevMonetized !== isMonetized;
  const tierChanged = Boolean(prevAtwTier && atwTier && prevAtwTier !== atwTier);
  const profileInvalidated = monetizedChanged || tierChanged || wasReset;

  if (profileInvalidated) {
    try {
      if ("evictL1ProfileCache" in cacheModule && typeof (cacheModule as any).evictL1ProfileCache === "function") {
        (cacheModule as any).evictL1ProfileCache(emailLower);
      }
    } catch {}
  }

  if (isRedisReady()) {
    try {
      // Flush-generation epoch fence: if user cancelled/resumed while this call was in flight,
      // do NOT overwrite the reset `0` cache or resurrect stale pre-cancel click counts.
      const epochNow = await getProgressEpoch(emailLower);
      const epochUnchanged = epochNow === startEpoch;

      // If we did not drain a pending buffer entry and there was no 30d reset, avoid regressing
      // user:live_clicks:v2:<email> backwards behind an in-flight `:processing:*` flush batch.
      let shouldSetLiveClicks = epochUnchanged && clicksCount >= 0;
      if (
        shouldSetLiveClicks &&
        !wasReset &&
        claimedPending === 0 &&
        typeof (redisConnection as any).get === "function"
      ) {
        const curLiveRaw = await (redisConnection as any)
          .get(`user:live_clicks:v2:${emailLower}`)
          .catch(() => null);
        const curLive =
          curLiveRaw !== null && curLiveRaw !== undefined && String(curLiveRaw).trim() !== ""
            ? Number(curLiveRaw)
            : NaN;
        if (Number.isFinite(curLive) && curLive > clicksCount) {
          shouldSetLiveClicks = false;
        }
      }

      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        if (shouldSetLiveClicks) {
          pipe.set(`user:live_clicks:v2:${emailLower}`, String(clicksCount), "EX", 86400 * 30);
        }
        pipe.del(`monetize:status:v2:${emailLower}`);
        pipe.del(`monetize:status:${emailLower}`);
        if (profileInvalidated) {
          pipe.del(`user:profile:${emailLower}`);
          pipe.del(`profile:${emailLower}`);
        }
        await pipe.exec().catch(() => {});
      } else {
        const ops: Promise<unknown>[] = [
          redisConnection.del(`monetize:status:v2:${emailLower}`),
          redisConnection.del(`monetize:status:${emailLower}`),
        ];
        if (shouldSetLiveClicks) {
          ops.unshift(
            redisConnection.set(`user:live_clicks:v2:${emailLower}`, String(clicksCount), "EX", 86400 * 30)
          );
        }
        if (profileInvalidated) {
          ops.push(
            redisConnection.del(`user:profile:${emailLower}`),
            redisConnection.del(`profile:${emailLower}`)
          );
        }
        await Promise.allSettled(ops);
      }
    } catch {}
  }

  return {
    clicksCount,
    prevClicks,
    isMonetized: hasCancelled || isAdminDisabled ? false : isMonetized,
    prevMonetized,
    hasCancelled,
    monetizationDisabled: isAdminDisabled,
    isExempt,
    atwTier,
    prevAtwTier,
    attentionWorthScore,
    monetizationUnlocked,
    atwUpgraded,
    milestoneNotified,
    wasReset,
  };
}
