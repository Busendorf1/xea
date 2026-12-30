import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { getBufferRoutedAndLegacyKeysEdge } from "../_shared/bufferShards.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { dbIncrReplayGuard } from "../_shared/replayGuardDb.ts";

export const MAX_POH_RETRIES = 2;
const MAX_LOCAL_POH_L1 = 5000;
export const POH_CHALLENGE_TYPES = ["swipe", "hold", "tap"] as const;
const localPohRetries = new Map<string, { count: number; expiresAt: number }>();

const RESERVE_BUDGET_LUA = `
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

const RELEASE_BUDGET_LUA = `
if redis.call("EXISTS", KEYS[1]) == 1 then
  return redis.call("INCR", KEYS[1])
end
return -1
`;

export async function reserveEdgeAdBudgetSlot(
  adId: string,
  // deno-lint-ignore no-explicit-any
  adRow: Record<string, any>,
): Promise<{ reserved: boolean; exhausted: boolean; skipAdCounter: boolean }> {
  const target = Number(adRow.impressions || 0);
  if (!adId || adRow.is_admin_post || target <= 0) {
    return { reserved: false, exhausted: false, skipAdCounter: false };
  }
  const budgetKey = `ad:budget_rem:${adId}`;
  const firstRes = await upstashPipeline([
    ["EVAL", RESERVE_BUDGET_LUA, 1, budgetKey],
  ]);
  if (!firstRes || firstRes[0]?.error) {
    return { reserved: false, exhausted: false, skipAdCounter: false };
  }
  let evalVal = firstRes[0]?.result as unknown;
  let code = Array.isArray(evalVal) ? Number(evalVal[0]) : -2;

  if (code === -1) {
    // Subtract unflushed buffered impressions before re-seeding ad:budget_rem so 30m TTL expiry cannot over-deliver
    const impKeys = getBufferRoutedAndLegacyKeysEdge("buffer:{ad_impressions}", adId);
    const bufRes = await upstashPipeline(impKeys.map((k) => ["HGET", k, adId]));
    const bufferedCount = Array.isArray(bufRes)
      ? bufRes.reduce(
          (sum, r) => sum + (!r?.error ? Math.max(0, Number(r?.result || 0) || 0) : 0),
          0,
        )
      : 0;
    const remaining = Math.max(0, target - Number(adRow.impression_count || 0) - bufferedCount);
    const initRes = await upstashPipeline([
      ["SET", budgetKey, String(remaining), "EX", 1800, "NX"],
      ["EVAL", RESERVE_BUDGET_LUA, 1, budgetKey],
    ]);
    evalVal = initRes && !initRes[1]?.error ? initRes[1]?.result : null;
    code = Array.isArray(evalVal) ? Number(evalVal[0]) : -2;
  }

  if (code === 1) return { reserved: true, exhausted: false, skipAdCounter: true };
  if (code === 0) return { reserved: false, exhausted: true, skipAdCounter: false };
  return { reserved: false, exhausted: false, skipAdCounter: false };
}

export async function releaseEdgeAdBudgetSlot(adId: string): Promise<void> {
  if (!adId) return;
  // Use Lua EXISTS+INCR so an expired key is never resurrected as TTL-less "1"
  await upstashPipeline([
    ["EVAL", RELEASE_BUDGET_LUA, 1, `ad:budget_rem:${adId}`],
  ]).catch(() => {});
}

export async function incrementEdgePerAdPohRetry(
  cleanEmail: string,
  adId: string,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<number> {
  const retryKey = `user:poh_retries:${cleanEmail}:${adId}`;
  const res = await upstashPipeline([
    ["INCR", retryKey],
    ["EXPIRE", retryKey, 300],
  ]).catch(() => null);
  if (Array.isArray(res) && res.length >= 1 && res[0] && !res[0].error) {
    const count = Number(res[0]?.result ?? 0);
    if (Number.isFinite(count) && count > 0) return count;
  }

  if (supabase && typeof supabase.rpc === "function") {
    const dbIncr = await dbIncrReplayGuard(supabase, retryKey, 300);
    if (dbIncr.ok && dbIncr.count > 0) return dbIncr.count;
  }

  const now = Date.now();
  const existing = localPohRetries.get(retryKey);
  const nextCount = existing && existing.expiresAt > now ? existing.count + 1 : 1;
  if (!localPohRetries.has(retryKey) && localPohRetries.size >= MAX_LOCAL_POH_L1) {
    const oldest = localPohRetries.keys().next().value;
    if (oldest) localPohRetries.delete(oldest);
  }
  localPohRetries.set(retryKey, { count: nextCount, expiresAt: now + 300_000 });
  return nextCount;
}

export async function clearEdgePerAdPohRetry(
  cleanEmail: string,
  adId: string,
  body?: Record<string, unknown>,
): Promise<void> {
  const retryKey = `user:poh_retries:${cleanEmail}:${adId}`;
  const hadLocalRetry = localPohRetries.delete(retryKey);
  const maybeHadRemoteRetry =
    hadLocalRetry ||
    Boolean(body?.isPohRetry || body?.retryAttempt || Number(body?.pohRetryAttempt || 0) > 0);
  if (!maybeHadRemoteRetry) return;
  await upstashPipeline([["DEL", retryKey]]).catch(() => {});
}

export async function checkPollVoteSatisfiedEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  // deno-lint-ignore no-explicit-any
  adRow: Record<string, any>,
): Promise<boolean> {
  let pollOpts: string[] = [];
  if (Array.isArray(adRow.poll_options)) {
    pollOpts = adRow.poll_options.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
  } else if (typeof adRow.poll_options === "string" && adRow.poll_options.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(adRow.poll_options);
      if (Array.isArray(parsed)) {
        pollOpts = parsed.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
      }
    } catch {}
  }

  if (pollOpts.length < 2) return true;

  let hasVoted = false;
  const pollKey = `poll:voted:${adId}:${cleanEmail}`;
  const rRes = await upstashPipeline([["GET", pollKey]]).catch(() => null);
  const pollVal = rRes && !rRes[0]?.error ? rRes[0]?.result : null;
  if (pollVal !== null && pollVal !== undefined && pollVal !== "") {
    hasVoted = true;
  }

  if (!hasVoted) {
    try {
      const { data: voteRow, error: voteErr } = await supabase
        .from("ad_poll_votes")
        .select("option_index")
        .eq("ad_id", adId)
        .eq("user_email", cleanEmail)
        .maybeSingle();
      if (!voteErr && voteRow && typeof voteRow.option_index === "number") {
        hasVoted = true;
      }
    } catch {}
  }

  return hasVoted;
}

export async function enrichRpcEarningPaymentMetadata(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  cleanEmail: string;
  rpcTxRef: string;
  baseMeta: Record<string, unknown> | null;
  agentCommissionDeducted: number;
  netCredited: number;
  skipAmountUpdate?: boolean;
}): Promise<void> {
  const {
    supabase,
    cleanEmail,
    rpcTxRef,
    baseMeta,
    agentCommissionDeducted,
    netCredited,
    skipAmountUpdate = false,
  } = params;
  const shouldUpdateAmount = !skipAmountUpdate && agentCommissionDeducted > 0;
  try {
    const nextMeta = baseMeta ? { ...baseMeta } : {};
    let resolvedBrand = typeof nextMeta.brand_name === "string" ? nextMeta.brand_name : "Advertiser";
    if (
      resolvedBrand === "Advertiser" &&
      typeof nextMeta.advertiser_email === "string" &&
      nextMeta.advertiser_email
    ) {
      try {
        const { data: advRow } = await supabase
          .from("users")
          .select('business_name, "firstName", username')
          .eq("email", String(nextMeta.advertiser_email).toLowerCase().trim())
          .maybeSingle();
        if (advRow) {
          const decFirst = await decryptSensitiveFieldEdge(advRow.firstName);
          const candidate =
            (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name))
              ? String(advRow.business_name).trim()
              : "") ||
            (decFirst && !/^enc:v[12]:/.test(decFirst) ? decFirst.trim() : "") ||
            (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
          if (candidate) resolvedBrand = candidate;
        }
      } catch {}
    }
    nextMeta.brand_name = resolvedBrand;
    if (shouldUpdateAmount) {
      nextMeta.agent_commission_deducted = agentCommissionDeducted;
      nextMeta.net_amount = netCredited;
    }
    const sourceLabel =
      typeof nextMeta.earning_source_label === "string" ? nextMeta.earning_source_label : "Ad View";
    const categoryLabel =
      typeof nextMeta.ad_category_label === "string" ? nextMeta.ad_category_label : "Business";
    const { error: updateErr } = await supabase
      .from("payments")
      .update({
        ...(shouldUpdateAmount ? { amount: netCredited } : {}),
        description: `Earned from ${resolvedBrand} (${categoryLabel} • ${sourceLabel})`,
        metadata: nextMeta,
      })
      .eq("reference", rpcTxRef)
      .eq("user_email", cleanEmail);
    if (updateErr) {
      console.error("Failed to enrich earning payment metadata:", {
        rpcTxRef,
        cleanEmail,
        error: updateErr.message || updateErr,
      });
    }
  } catch (err) {
    console.error("Exception enriching earning payment metadata:", {
      rpcTxRef,
      cleanEmail,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
