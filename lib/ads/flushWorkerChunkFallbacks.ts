import redisConnection from "../redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import supabaseAdmin from "../utils/dbAdmin";
import { isAmbiguousRpcError } from "./flushWorkerLuaAndErrors";

export function isMissingMutualAddsColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  return code === "42703" || msg.includes("mutual_adds_count");
}

async function incrementMutualAddsInTable(
  table: "addsactive" | "adds" | "completed_ads",
  adId: string,
  delta: number
): Promise<void> {
  const { data: row, error: selErr } = await supabaseAdmin
    .from(table)
    .select("mutual_adds_count")
    .eq("id", adId)
    .maybeSingle();

  if (selErr) {
    if (isMissingMutualAddsColumnError(selErr)) return;
    throw selErr;
  }
  if (!row) return;

  const nextCount = Math.max(0, Number((row as any).mutual_adds_count || 0)) + delta;
  const { error: updErr } = await supabaseAdmin
    .from(table)
    .update({ mutual_adds_count: nextCount })
    .eq("id", adId);

  if (updErr && !isMissingMutualAddsColumnError(updErr)) {
    throw updErr;
  }
}

export async function flushMutualAddsChunkFallback(
  chunk: Array<{ adId: string; delta: number }>,
  onSubChunkCommitted?: (adIds: string[]) => Promise<void>
): Promise<void> {
  const LEGACY_CHUNK_SIZE = 10;
  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async ({ adId, delta }) => {
        await incrementMutualAddsInTable("addsactive", adId, delta);
        await incrementMutualAddsInTable("adds", adId, delta);
        await incrementMutualAddsInTable("completed_ads", adId, delta);
        return adId;
      })
    );
    const succeededIds: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") succeededIds.push(s.value);
      else if (!firstErr) firstErr = s.reason;
    }
    if (onSubChunkCommitted && succeededIds.length > 0) {
      await onSubChunkCommitted(succeededIds);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
}

async function incrementMutualImpressionsInTable(
  table: "addsactive" | "adds" | "completed_ads",
  adId: string,
  delta: number
): Promise<boolean> {
  const { data: row, error: selErr } = await supabaseAdmin
    .from(table)
    .select("mutual_impression_count, mutual_targets")
    .eq("id", adId)
    .maybeSingle();

  if (selErr) {
    const code = String((selErr as any).code || "");
    const msg = String((selErr as any).message || "");
    if (code === "42703" || msg.includes("mutual_impression_count")) return false;
    throw selErr;
  }
  if (!row) return false;

  const cap = Array.isArray((row as any).mutual_targets) ? (row as any).mutual_targets.length : 0;
  const rawNext = Math.max(0, Number((row as any).mutual_impression_count || 0)) + delta;
  const nextCount = cap > 0 ? Math.min(cap, rawNext) : rawNext;
  const { error: updErr } = await supabaseAdmin
    .from(table)
    .update({ mutual_impression_count: nextCount })
    .eq("id", adId);

  if (updErr) {
    const code = String((updErr as any).code || "");
    const msg = String((updErr as any).message || "");
    if (code === "42703" || msg.includes("mutual_impression_count")) return false;
    throw updErr;
  }
  return true;
}

export async function flushMutualImpressionsChunkFallback(
  chunk: Array<{ adId: string; delta: number }>,
  onSubChunkCommitted?: (adIds: string[]) => Promise<void>
): Promise<void> {
  const LEGACY_CHUNK_SIZE = 10;
  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async ({ adId, delta }) => {
        const bulkOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_bulk", {
          p_ad_id: adId,
          p_delta: delta,
        });
        if (!bulkOut?.error) return adId;
        if (isAmbiguousRpcError(bulkOut.error)) {
          throw bulkOut.error;
        }
        const activeUpdated = await incrementMutualImpressionsInTable("addsactive", adId, delta);
        if (activeUpdated) {
          await incrementMutualImpressionsInTable("adds", adId, delta).catch(() => {});
        } else {
          await incrementMutualImpressionsInTable("completed_ads", adId, delta);
          await incrementMutualImpressionsInTable("adds", adId, delta).catch(() => {});
        }
        return adId;
      })
    );
    const succeededIds: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") succeededIds.push(s.value);
      else if (!firstErr) firstErr = s.reason;
    }
    if (onSubChunkCommitted && succeededIds.length > 0) {
      await onSubChunkCommitted(succeededIds);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
}

export async function flushUserAdImpressionsChunkFallback(
  chunk: Array<{ field: string; adId: string; userEmail: string; delta: number }>,
  onSubChunkCommitted?: (fields: string[]) => Promise<void>
): Promise<number> {
  const LEGACY_CHUNK_SIZE = 10;
  let flushedCount = 0;
  const nowIso = new Date().toISOString();
  const todayUtc = nowIso.slice(0, 10);

  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async (item) => {
        if (item.delta === 1) {
          const singleOut = await supabaseAdmin.rpc("record_user_ad_impression_atomic", {
            p_ad_id: item.adId,
            p_user_email: item.userEmail,
          });
          if (!singleOut?.error) {
            return item;
          }
          if (isAmbiguousRpcError(singleOut.error)) {
            throw singleOut.error;
          }
        }
        const { data: existingImp, error: selErr } = await supabaseAdmin
          .from("ad_impressions")
          .select("id, view_count, today_view_count, last_viewed_at")
          .eq("ad_id", item.adId)
          .eq("user_email", item.userEmail)
          .maybeSingle();
        if (selErr) {
          throw selErr;
        }
        if (existingImp?.id) {
          const impLastDate = existingImp.last_viewed_at
            ? String(existingImp.last_viewed_at).slice(0, 10)
            : "";
          const nextTodayViews =
            impLastDate === todayUtc
              ? Number(existingImp.today_view_count || 0) + item.delta
              : item.delta;
          const { error: updErr } = await supabaseAdmin
            .from("ad_impressions")
            .update({
              view_count: Number(existingImp.view_count || 0) + item.delta,
              today_view_count: nextTodayViews,
              last_viewed_at: nowIso,
            })
            .eq("id", existingImp.id);
          if (updErr) {
            throw updErr;
          }
        } else {
          const { error: insErr } = await supabaseAdmin.from("ad_impressions").insert({
            ad_id: item.adId,
            user_email: item.userEmail,
            view_count: item.delta,
            today_view_count: item.delta,
            last_viewed_at: nowIso,
          });
          if (insErr) {
            throw insErr;
          }
        }
        return item;
      })
    );
    const succeededFields: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        succeededFields.push(s.value.field);
        flushedCount += s.value.delta;
      } else if (!firstErr) {
        firstErr = s.reason;
      }
    }
    if (onSubChunkCommitted && succeededFields.length > 0) {
      await onSubChunkCommitted(succeededFields);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
  return flushedCount;
}

export async function syncUserClickProgressBatchSideEffects(
  results: unknown,
  isRedisFlushAvailable: () => boolean
): Promise<void> {
  if (!Array.isArray(results) || results.length === 0) return;

  const cacheOps: Promise<unknown>[] = [];
  const milestoneTasks: Promise<unknown>[] = [];

  for (const raw of results) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, any>;
    if (row.success === false) continue;

    const emailLower = String(row.email || "").toLowerCase().trim();
    if (!emailLower) continue;

    const prevMonetized = Boolean(row.prev_monetized);
    const isNowMonetized = Boolean(row.is_now_monetized);
    const prevTier = row.prev_atw_tier ? String(row.prev_atw_tier) : undefined;
    const nextTier = row.atw_tier ? String(row.atw_tier) : undefined;
    const wasReset = Boolean(row.was_reset);
    const sqlMonNotified = Boolean(row.monetization_notified);
    const sqlAtwNotified = Boolean(row.atw_notified);

    const statusChanged =
      wasReset ||
      prevMonetized !== isNowMonetized ||
      Boolean(prevTier && nextTier && prevTier !== nextTier);

    if (statusChanged) {
      try {
        const cacheMod = await import("@/lib/utils/cache");
        if (typeof (cacheMod as any).evictL1ProfileCache === "function") {
          (cacheMod as any).evictL1ProfileCache(emailLower);
        }
      } catch {}
      if (isRedisFlushAvailable() && redisConnection && typeof (redisConnection as any).del === "function") {
        const keysToDel = [
          `monetize:status:v2:${emailLower}`,
          `monetize:status:${emailLower}`,
          `user:profile:${emailLower}`,
          `profile:${emailLower}`,
        ];
        // On a 30-day inactivity reset, drop live_clicks so next read re-seeds cleanly from DB.
        // On ordinary non-reset flushes, NEVER overwrite live_clicks (prevents clobbering concurrent INCRBYs).
        if (wasReset) {
          keysToDel.push(`user:live_clicks:v2:${emailLower}`);
        }
        cacheOps.push(deleteRedisKeysClusterSafe(redisConnection, keysToDel));
      }
    }

    if (sqlMonNotified || sqlAtwNotified) {
      milestoneTasks.push(
        import("@/lib/notifications/milestoneNotifications")
          .then(({ checkAndNotifyClickAndAtwMilestones }) =>
            checkAndNotifyClickAndAtwMilestones({
              email: emailLower,
              prevClicks: Number(row.prev_clicks ?? 0),
              prevMonetized,
              prevAtwTier: prevTier,
              nextClicks: Number(row.new_click_count ?? 0),
              nextMonetized: isNowMonetized,
              nextAtwTier: nextTier,
              attentionWorthScore: Number(row.attention_worth_score ?? 0.1),
              isExempt: Boolean(row.is_exempt),
              hasCancelled: Boolean(row.has_cancelled),
              sqlMonetizationNotified: sqlMonNotified,
              sqlAtwNotified,
            })
          )
          .catch(() => {})
      );
    }
  }

  if (cacheOps.length > 0 || milestoneTasks.length > 0) {
    await Promise.allSettled([...cacheOps, ...milestoneTasks]);
  }
}

export async function flushUserClickProgressChunkFallback(
  chunk: Array<{ email: string; delta: number }>,
  isRedisFlushAvailable: () => boolean,
  onSubChunkCommitted?: (emails: string[]) => Promise<void>
): Promise<number> {
  const LEGACY_CHUNK_SIZE = 10;
  let flushedCount = 0;

  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async (item) => {
        const rpcOut = await supabaseAdmin.rpc("increment_user_click_progress", {
          p_email: item.email,
          p_count: item.delta,
        });
        if (rpcOut?.error) {
          throw rpcOut.error;
        }
        const rawData = rpcOut?.data;
        const firstItem = Array.isArray(rawData) ? rawData[0] : rawData;
        if (firstItem && typeof firstItem === "object") {
          await syncUserClickProgressBatchSideEffects(
            [{ ...(firstItem as Record<string, any>), email: item.email }],
            isRedisFlushAvailable
          ).catch(() => {});
        }
        return item;
      })
    );
    const succeededEmails: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        succeededEmails.push(s.value.email);
        flushedCount += s.value.delta;
      } else if (!firstErr) {
        firstErr = s.reason;
      }
    }
    if (onSubChunkCommitted && succeededEmails.length > 0) {
      await onSubChunkCommitted(succeededEmails);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
  return flushedCount;
}
