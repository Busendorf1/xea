import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import * as cacheModule from "@/lib/utils/cache";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { computeAtwTierDetails, DEFAULT_ATTENTION_WORTH_SCORE } from "@/lib/attentionTierEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";

export interface RecordUserClickProgressInput {
  email: string;
  count?: number;
  nowIso?: string;
}

export interface RecordUserClickProgressResult {
  clicksCount: number;
  prevClicks: number;
  isMonetized: boolean;
  prevMonetized: boolean;
  hasCancelled: boolean;
  isExempt: boolean;
  atwTier: string;
  prevAtwTier: string | null | undefined;
  attentionWorthScore: number;
  monetizationUnlocked: boolean;
  atwUpgraded: boolean;
  milestoneNotified: boolean;
  wasReset: boolean;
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

/**
 * Single authoritative click-progress helper for `/api/seen`, `/api/campaigns/click`, and `/api/campaigns/poll/vote`.
 * Calls `increment_user_click_progress` once (handling both rich JSONB and legacy scalar/row returns),
 * awaits milestone notifications, updates `user:live_clicks:v2:<email>` + clears `monetize:status:v2:<email>`
 * in 1 Redis pipeline, and ONLY deletes `user:profile:<email>` when `monetized` or `atw_tier` changed.
 */
export async function recordUserClickProgress(
  input: RecordUserClickProgressInput
): Promise<RecordUserClickProgressResult> {
  const emailLower = String(input.email || "").toLowerCase().trim();
  const count = Math.max(1, Math.floor(Number(input.count ?? 1) || 1));
  const nowIso = input.nowIso || new Date().toISOString();

  const rpcRes = await supabaseAdmin.rpc("increment_user_click_progress", {
    p_email: emailLower,
    p_count: count,
  });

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
    isExempt = Boolean(row.is_exempt) || isExemptFromBarriersAndInactivity(emailLower);
    isMonetized = hasCancelled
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
      isMonetized = hasCancelled
        ? false
        : Boolean(
            isExempt ||
              (firstItem && typeof firstItem === "object" && (firstItem as any).is_now_monetized) ||
              prevMonetized ||
              clicksCount >= 500
          );
    } else {
      clicksCount = prevClicks + count;
      isMonetized = hasCancelled ? false : Boolean(isExempt || prevMonetized || clicksCount >= 500);
      if (prevUserRow?.id) {
        await Promise.resolve(
          supabaseAdmin
            .from("users")
            .update({
              monetization_clicks: clicksCount,
              monetized: isMonetized ? "true" : "false",
              ...(isMonetized && !prevMonetized ? { monetized_at: nowIso } : {}),
            })
            .eq("id", prevUserRow.id)
        ).catch(() => {});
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
      (!hasCancelled && Boolean(isMonetized || isExempt) && !prevMonetized);

    if (needsUserSync) {
      const syncPayload: Record<string, unknown> = { atw_tier: atwTier };
      if (!hasCancelled && (isMonetized || isExempt) && !prevMonetized) {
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
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        if (clicksCount >= 0) {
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
          redisConnection.set(`user:live_clicks:v2:${emailLower}`, String(clicksCount), "EX", 86400 * 30),
          redisConnection.del(`monetize:status:v2:${emailLower}`),
          redisConnection.del(`monetize:status:${emailLower}`),
        ];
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
    isMonetized,
    prevMonetized,
    hasCancelled,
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
