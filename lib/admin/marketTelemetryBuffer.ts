import redisConnection, * as redisModule from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { recoverOrphanedProcessingKeys } from "@/lib/ads/impressionFlushWorker";

const REDIS_KEY_CTA_CLICKS = "buffer:admin_ad_cta_clicks";
const REDIS_KEY_USER_CTA_CLICKS_PENDING = "buffer:user_cta_clicks_pending";
const REDIS_KEY_IMP_FOCUS = "buffer:admin_imp_focus";
const REDIS_KEY_IMP_EARNED = "buffer:admin_imp_earned";
const REDIS_KEY_IMP_VIEWS = "buffer:admin_imp_views";
const REDIS_KEY_IMP_RETAINED = "buffer:admin_imp_retained";

const BATCH_CHUNK_SIZE = 500;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const LUA_RENAME_HASH_TO_PROCESSING = `
  local exists = redis.call('EXISTS', KEYS[1])
  if exists == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    return redis.call('HGETALL', KEYS[2])
  end
  return {}
`;

const LUA_RESTORE_INT_HASH = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  return true
`;

const LUA_RESTORE_FLOAT_HASH = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBYFLOAT', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  return true
`;

const LUA_DECREMENT_PENDING_USER_HASH = `
  local key = KEYS[1]
  for i = 1, #ARGV, 2 do
    local field = ARGV[i]
    local dec = tonumber(ARGV[i+1]) or 0
    if dec > 0 then
      local cur = tonumber(redis.call('HGET', key, field) or '0')
      local nxt = cur - dec
      if nxt <= 0 then
        redis.call('HDEL', key, field)
      else
        redis.call('HSET', key, field, nxt)
      end
    end
  end
  return true
`;

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") {
      return Boolean(readyFn());
    }
  } catch {}
  return Boolean(redisConnection && redisConnection.status === "ready");
}

function pairsArrayToObject(raw: unknown): Record<string, string> {
  if (!Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < raw.length - 1; i += 2) {
    const k = String(raw[i] ?? "");
    const v = String(raw[i + 1] ?? "");
    if (k) out[k] = v;
  }
  return out;
}

function isMissingRpcError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || "");
  const msg = String(error.message || "").toLowerCase();
  return code === "42883" || code === "PGRST202" || msg.includes("does not exist") || msg.includes("could not find the function");
}

/**
 * Buffers per-user CTA click telemetry in Redis (`HINCRBY`) for 500M+ write-behind flushing,
 * falling back directly to `record_ad_cta_click_atomic` when Redis is unavailable.
 */
export async function bufferAdCtaClick(
  adId: string,
  userEmail: string,
  clickType: string
): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  const cleanType = String(clickType || "product_cta").trim().toLowerCase() || "product_cta";
  if (!UUID_RE.test(cleanAdId) || !cleanEmail) return;

  if (isRedisAvailable() && typeof (redisConnection as any)?.hincrby === "function") {
    try {
      if (typeof (redisConnection as any)?.pipeline === "function") {
        const pipe = redisConnection.pipeline();
        pipe.hincrby(REDIS_KEY_CTA_CLICKS, `${cleanAdId}|${cleanEmail}|${cleanType}`, 1);
        pipe.hincrby(REDIS_KEY_USER_CTA_CLICKS_PENDING, cleanEmail, 1);
        await pipe.exec();
        return;
      }
      await redisConnection.hincrby(
        REDIS_KEY_CTA_CLICKS,
        `${cleanAdId}|${cleanEmail}|${cleanType}`,
        1
      );
      await redisConnection
        .hincrby(REDIS_KEY_USER_CTA_CLICKS_PENDING, cleanEmail, 1)
        .catch(() => {});
      return;
    } catch {}
  }

  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    await Promise.resolve(
      (supabaseAdmin as any).rpc("record_ad_cta_click_atomic", {
        p_ad_id: cleanAdId,
        p_user_email: cleanEmail,
        p_click_type: cleanType,
      })
    ).catch(() => {});
  }
}

/**
 * O(1) lookup of unflushed CTA clicks buffered in Redis for a specific user so
 * My Analytics reflects verified actions immediately before the write-behind cron flushes.
 */
export async function getPendingUserCtaClicks(userEmail: string): Promise<number> {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!cleanEmail || !isRedisAvailable()) return 0;
  try {
    if (typeof (redisConnection as any)?.hget === "function") {
      const raw = await (redisConnection as any).hget(REDIS_KEY_USER_CTA_CLICKS_PENDING, cleanEmail);
      const parsed = Math.floor(Number(raw) || 0);
      return parsed > 0 ? parsed : 0;
    }
  } catch {}
  return 0;
}

/**
 * Buffers per-user impression dwell focus time, earned delta, and view delta in Redis hashes,
 * falling back directly to `record_ad_impression_telemetry` when Redis is unavailable.
 */
export async function bufferAdImpressionTelemetry(
  adId: string,
  userEmail: string,
  focusSeconds: number,
  earnedDelta: number,
  viewDelta = 1,
  platformRetainedDelta = 0
): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdId) || !cleanEmail) return;

  const clampedFocus = Math.max(0, Math.min(120, Math.round(Number(focusSeconds) || 0)));
  const cleanEarned = Math.round(Math.max(0, Number(earnedDelta) || 0) * 100) / 100;
  const cleanViews = Math.max(0, Math.round(Number(viewDelta) || 0));
  const cleanRetained = Math.round(Math.max(0, Number(platformRetainedDelta) || 0) * 100) / 100;

  if (clampedFocus === 0 && cleanEarned === 0 && cleanViews === 0 && cleanRetained === 0) return;

  if (isRedisAvailable()) {
    try {
      const compositeKey = `${cleanAdId}|${cleanEmail}`;
      if (typeof (redisConnection as any)?.pipeline === "function") {
        const pipe = redisConnection.pipeline();
        if (clampedFocus > 0) pipe.hincrby(REDIS_KEY_IMP_FOCUS, compositeKey, clampedFocus);
        if (cleanEarned > 0) pipe.hincrbyfloat(REDIS_KEY_IMP_EARNED, compositeKey, cleanEarned);
        if (cleanViews > 0) pipe.hincrby(REDIS_KEY_IMP_VIEWS, compositeKey, cleanViews);
        if (cleanRetained > 0) pipe.hincrbyfloat(REDIS_KEY_IMP_RETAINED, compositeKey, cleanRetained);
        await pipe.exec();
        return;
      }
      if (typeof (redisConnection as any)?.hincrby === "function") {
        if (clampedFocus > 0) {
          await redisConnection.hincrby(REDIS_KEY_IMP_FOCUS, compositeKey, clampedFocus);
        }
        if (cleanEarned > 0 && typeof (redisConnection as any)?.hincrbyfloat === "function") {
          await redisConnection.hincrbyfloat(REDIS_KEY_IMP_EARNED, compositeKey, cleanEarned);
        }
        if (cleanViews > 0) {
          await redisConnection.hincrby(REDIS_KEY_IMP_VIEWS, compositeKey, cleanViews);
        }
        if (cleanRetained > 0 && typeof (redisConnection as any)?.hincrbyfloat === "function") {
          await redisConnection.hincrbyfloat(REDIS_KEY_IMP_RETAINED, compositeKey, cleanRetained);
        }
        return;
      }
    } catch {}
  }

  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    await Promise.resolve(
      (supabaseAdmin as any).rpc("record_ad_impression_telemetry", {
        p_ad_id: cleanAdId,
        p_user_email: cleanEmail,
        p_focus_seconds: clampedFocus,
        p_earned_delta: cleanEarned,
      })
    ).catch(() => {});
  }
}

const LUA_RESTORE_SUBSET_INT_HASH = `
  local src = KEYS[1]
  local dst = KEYS[2]
  local restored = 0
  for i = 1, #ARGV do
    local f = ARGV[i]
    local val = redis.call('HGET', src, f)
    if val then
      redis.call('HINCRBY', dst, f, tonumber(val))
      redis.call('HDEL', src, f)
      restored = restored + 1
    end
  end
  return restored
`;

const LUA_RESTORE_SUBSET_FLOAT_HASH = `
  local src = KEYS[1]
  local dst = KEYS[2]
  local restored = 0
  for i = 1, #ARGV do
    local f = ARGV[i]
    local val = redis.call('HGET', src, f)
    if val then
      redis.call('HINCRBYFLOAT', dst, f, tonumber(val))
      redis.call('HDEL', src, f)
      restored = restored + 1
    end
  end
  return restored
`;

function isAmbiguousTimeoutError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  return /timeout|timed out|abort|econnreset|etimedout|502|503|504|network|fetch failed/.test(msg);
}

async function hdelFields(key: string, fields: string[]): Promise<boolean> {
  if (
    fields.length === 0 ||
    !redisConnection ||
    typeof (redisConnection as any).hdel !== "function"
  ) {
    return true;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await (redisConnection as any).hdel(key, ...fields);
      return true;
    } catch {
      if (attempt === 2) {
        console.error(
          `[marketTelemetryBuffer] CRITICAL: Failed to HDEL ${fields.length} committed field(s) from ${key} after 3 attempts; leaving isolated to prevent double-count restore.`
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  return false;
}

/**
 * Drains buffered CTA clicks and impression dwell/earning telemetry from Redis to PostgreSQL
 * in bulk UNNEST batches of 500 rows with orphan recovery and rollback on DB failures.
 */
export async function flushMarketTelemetryBuffersToDB(): Promise<{
  flushedCtaClicks: number;
  flushedImpressions: number;
}> {
  if (
    !isRedisAvailable() ||
    !redisConnection ||
    typeof (redisConnection as any).eval !== "function"
  ) {
    return { flushedCtaClicks: 0, flushedImpressions: 0 };
  }

  // Recover any orphaned processing hashes from crashed workers first
  await Promise.all([
    recoverOrphanedProcessingKeys(REDIS_KEY_CTA_CLICKS, LUA_RESTORE_INT_HASH).catch(() => 0),
    recoverOrphanedProcessingKeys(REDIS_KEY_IMP_FOCUS, LUA_RESTORE_INT_HASH).catch(() => 0),
    recoverOrphanedProcessingKeys(REDIS_KEY_IMP_EARNED, LUA_RESTORE_FLOAT_HASH).catch(() => 0),
    recoverOrphanedProcessingKeys(REDIS_KEY_IMP_VIEWS, LUA_RESTORE_INT_HASH).catch(() => 0),
    recoverOrphanedProcessingKeys(REDIS_KEY_IMP_RETAINED, LUA_RESTORE_FLOAT_HASH).catch(() => 0),
  ]);

  const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let flushedCtaClicks = 0;
  let flushedImpressions = 0;

  // --------------------------------------------------------------------------
  // 1. Flush CTA Clicks
  // --------------------------------------------------------------------------
  const procClickKey = `${REDIS_KEY_CTA_CLICKS}:processing:${batchId}`;
  const committedClickFields = new Set<string>();
  let clickAmbiguousOrHdelFail = false;
  try {
    const rawClicks = await (redisConnection as any).eval(
      LUA_RENAME_HASH_TO_PROCESSING,
      2,
      REDIS_KEY_CTA_CLICKS,
      procClickKey
    );
    const clickObj = pairsArrayToObject(rawClicks);
    const clickEntries = Object.entries(clickObj);

    if (clickEntries.length > 0) {
      for (let i = 0; i < clickEntries.length; i += BATCH_CHUNK_SIZE) {
        const chunk = clickEntries.slice(i, i + BATCH_CHUNK_SIZE);
        const adIds: string[] = [];
        const userEmails: string[] = [];
        const clickTypes: string[] = [];
        const deltas: number[] = [];
        const chunkKeys: string[] = [];

        for (const [k, rawVal] of chunk) {
          const parts = k.split("|");
          if (parts.length < 3) {
            chunkKeys.push(k);
            continue;
          }
          const adId = parts[0];
          const clickType = parts[parts.length - 1] || "product_cta";
          const userEmail = parts.slice(1, -1).join("|");
          const delta = Math.max(0, Math.floor(Number(rawVal) || 0));
          chunkKeys.push(k);
          if (!UUID_RE.test(adId) || !userEmail || delta <= 0) continue;
          adIds.push(adId);
          userEmails.push(userEmail);
          clickTypes.push(clickType);
          deltas.push(delta);
        }

        if (adIds.length === 0) {
          const removed = await hdelFields(procClickKey, chunkKeys);
          if (!removed) {
            clickAmbiguousOrHdelFail = true;
            break;
          }
          continue;
        }

        const { error: rpcErr } = await (supabaseAdmin as any).rpc("flush_ad_cta_clicks_batch", {
          p_ad_ids: adIds,
          p_user_emails: userEmails,
          p_click_types: clickTypes,
          p_deltas: deltas,
        });

        const clearPendingForChunk = async () => {
          const perUser = new Map<string, number>();
          for (let j = 0; j < userEmails.length; j++) {
            const em = userEmails[j];
            const d = deltas[j] || 0;
            if (em && d > 0) perUser.set(em, (perUser.get(em) || 0) + d);
          }
          if (perUser.size === 0) return;
          const args: Array<string | number> = [];
          for (const [em, d] of perUser) {
            args.push(em, d);
          }
          await (redisConnection as any)
            .eval(LUA_DECREMENT_PENDING_USER_HASH, 1, REDIS_KEY_USER_CTA_CLICKS_PENDING, ...args)
            .catch(() => {});
        };

        if (!rpcErr) {
          flushedCtaClicks += deltas.reduce((s, d) => s + d, 0);
          chunkKeys.forEach((k) => committedClickFields.add(k));
          // Mirror committed CTA clicks to ClickHouse for long-term OLAP analytics (non-blocking)
          import("@/lib/clickhouse")
            .then((ch) =>
              typeof ch.streamCtaClicksToClickHouse === "function"
                ? ch.streamCtaClicksToClickHouse(
                    adIds.map((adId, idx) => ({
                      ad_id: adId,
                      user_email: userEmails[idx],
                      click_type: clickTypes[idx],
                      click_delta: deltas[idx],
                    }))
                  )
                : false
            )
            .catch(() => {});
          const removed = await hdelFields(procClickKey, chunkKeys);
          await clearPendingForChunk();
          if (!removed) {
            clickAmbiguousOrHdelFail = true;
            break;
          }
        } else if (isMissingRpcError(rpcErr)) {
          let fallbackHadError = false;
          for (let j = 0; j < adIds.length; j++) {
            for (let c = 0; c < Math.min(deltas[j], 20); c++) {
              const fbRes = await Promise.resolve(
                (supabaseAdmin as any).rpc("record_ad_cta_click_atomic", {
                  p_ad_id: adIds[j],
                  p_user_email: userEmails[j],
                  p_click_type: clickTypes[j],
                })
              ).catch((e: any) => ({ error: e }));
              if (fbRes?.error) {
                fallbackHadError = true;
                break;
              }
            }
            if (fallbackHadError) break;
            flushedCtaClicks += deltas[j];
          }
          if (fallbackHadError) {
            clickAmbiguousOrHdelFail = true;
            break;
          }
          chunkKeys.forEach((k) => committedClickFields.add(k));
          import("@/lib/clickhouse")
            .then((ch) =>
              typeof ch.streamCtaClicksToClickHouse === "function"
                ? ch.streamCtaClicksToClickHouse(
                    adIds.map((adId, idx) => ({
                      ad_id: adId,
                      user_email: userEmails[idx],
                      click_type: clickTypes[idx],
                      click_delta: deltas[idx],
                    }))
                  )
                : false
            )
            .catch(() => {});
          const removed = await hdelFields(procClickKey, chunkKeys);
          await clearPendingForChunk();
          if (!removed) {
            clickAmbiguousOrHdelFail = true;
            break;
          }
        } else if (isAmbiguousTimeoutError(rpcErr)) {
          // Do NOT restore on ambiguous timeout (avoids double-counting if DB committed)
          clickAmbiguousOrHdelFail = true;
          console.error("[marketTelemetryBuffer] Ambiguous RPC timeout flushing CTA clicks; skipping restore:", rpcErr?.message || rpcErr);
          break;
        } else {
          // Restore ONLY uncommitted chunk keys from this point forward
          const uncommitted = clickEntries.slice(i).map(([k]) => k).filter((k) => !committedClickFields.has(k));
          if (uncommitted.length > 0) {
            await (redisConnection as any)
              .eval(LUA_RESTORE_SUBSET_INT_HASH, 2, procClickKey, REDIS_KEY_CTA_CLICKS, ...uncommitted)
              .catch(() => {});
          }
          break;
        }
      }
      if (!clickAmbiguousOrHdelFail) {
        await (redisConnection as any).del?.(procClickKey).catch(() => {});
      }
    }
  } catch (err) {
    if (!clickAmbiguousOrHdelFail && committedClickFields.size === 0 && !isAmbiguousTimeoutError(err)) {
      await (redisConnection as any)
        .eval(LUA_RESTORE_INT_HASH, 2, procClickKey, REDIS_KEY_CTA_CLICKS)
        .catch(() => {});
    }
  }

  // --------------------------------------------------------------------------
  // 2. Flush Impression Focus Time, Earned & View Counters
  // --------------------------------------------------------------------------
  const procFocusKey = `${REDIS_KEY_IMP_FOCUS}:processing:${batchId}`;
  const procEarnedKey = `${REDIS_KEY_IMP_EARNED}:processing:${batchId}`;
  const procViewsKey = `${REDIS_KEY_IMP_VIEWS}:processing:${batchId}`;
  const procRetainedKey = `${REDIS_KEY_IMP_RETAINED}:processing:${batchId}`;
  const committedImpFields = new Set<string>();
  let impAmbiguousOrHdelFail = false;

  try {
    const [rawFocus, rawEarned, rawViews, rawRetained] = await Promise.all([
      (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 2, REDIS_KEY_IMP_FOCUS, procFocusKey),
      (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 2, REDIS_KEY_IMP_EARNED, procEarnedKey),
      (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 2, REDIS_KEY_IMP_VIEWS, procViewsKey),
      (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 2, REDIS_KEY_IMP_RETAINED, procRetainedKey),
    ]);

    const focusMap = pairsArrayToObject(rawFocus);
    const earnedMap = pairsArrayToObject(rawEarned);
    const viewsMap = pairsArrayToObject(rawViews);
    const retainedMap = pairsArrayToObject(rawRetained);

    const allCompositeKeys = Array.from(
      new Set([
        ...Object.keys(focusMap),
        ...Object.keys(earnedMap),
        ...Object.keys(viewsMap),
        ...Object.keys(retainedMap),
      ])
    );

    if (allCompositeKeys.length > 0) {
      for (let i = 0; i < allCompositeKeys.length; i += BATCH_CHUNK_SIZE) {
        const chunkKeys = allCompositeKeys.slice(i, i + BATCH_CHUNK_SIZE);
        const adIds: string[] = [];
        const userEmails: string[] = [];
        const focusDeltas: number[] = [];
        const earnedDeltas: number[] = [];
        const viewDeltas: number[] = [];
        const retainedDeltas: number[] = [];

        for (const k of chunkKeys) {
          const sepIdx = k.indexOf("|");
          if (sepIdx <= 0) continue;
          const adId = k.slice(0, sepIdx);
          const userEmail = k.slice(sepIdx + 1);
          const focus = Math.max(0, Math.round(Number(focusMap[k] || 0) || 0));
          const earned = Math.round(Math.max(0, Number(earnedMap[k] || 0) || 0) * 100) / 100;
          const views = Math.max(0, Math.round(Number(viewsMap[k] || 0) || 0));
          const retained = Math.round(Math.max(0, Number(retainedMap[k] || 0) || 0) * 100) / 100;
          if (!UUID_RE.test(adId) || !userEmail) continue;
          if (focus === 0 && earned === 0 && views === 0 && retained === 0) continue;
          adIds.push(adId);
          userEmails.push(userEmail);
          focusDeltas.push(focus);
          earnedDeltas.push(earned);
          viewDeltas.push(views);
          retainedDeltas.push(retained);
        }

        if (adIds.length === 0) {
          const delOk = await Promise.all([
            hdelFields(procFocusKey, chunkKeys),
            hdelFields(procEarnedKey, chunkKeys),
            hdelFields(procViewsKey, chunkKeys),
            hdelFields(procRetainedKey, chunkKeys),
          ]);
          if (delOk.some((ok) => !ok)) {
            impAmbiguousOrHdelFail = true;
            break;
          }
          continue;
        }

        let impErr: any = null;
        const rpcParams: Record<string, any> = {
          p_ad_ids: adIds,
          p_user_emails: userEmails,
          p_focus_deltas: focusDeltas,
          p_earned_deltas: earnedDeltas,
          p_view_deltas: viewDeltas,
        };
        if (retainedDeltas.some((d) => d > 0)) {
          rpcParams.p_retained_deltas = retainedDeltas;
        }

        ({ error: impErr } = await (supabaseAdmin as any).rpc(
          "flush_ad_impression_telemetry_batch",
          rpcParams
        ));

        if (impErr && rpcParams.p_retained_deltas && isMissingRpcError(impErr)) {
          delete rpcParams.p_retained_deltas;
          ({ error: impErr } = await (supabaseAdmin as any).rpc(
            "flush_ad_impression_telemetry_batch",
            rpcParams
          ));
        }

        if (!impErr) {
          flushedImpressions += adIds.length;
          chunkKeys.forEach((k) => committedImpFields.add(k));
          const delOk = await Promise.all([
            hdelFields(procFocusKey, chunkKeys),
            hdelFields(procEarnedKey, chunkKeys),
            hdelFields(procViewsKey, chunkKeys),
            hdelFields(procRetainedKey, chunkKeys),
          ]);
          if (delOk.some((ok) => !ok)) {
            impAmbiguousOrHdelFail = true;
            break;
          }
        } else if (isMissingRpcError(impErr)) {
          let fbErr = false;
          for (let j = 0; j < adIds.length; j++) {
            const fbRes = await Promise.resolve(
              (supabaseAdmin as any).rpc("record_ad_impression_telemetry", {
                p_ad_id: adIds[j],
                p_user_email: userEmails[j],
                p_focus_seconds: Math.min(120, focusDeltas[j]),
                p_earned_delta: earnedDeltas[j],
              })
            ).catch((e: any) => ({ error: e }));
            if (fbRes?.error) {
              fbErr = true;
              break;
            }
            flushedImpressions += 1;
          }
          if (fbErr) {
            impAmbiguousOrHdelFail = true;
            break;
          }
          chunkKeys.forEach((k) => committedImpFields.add(k));
          const delOk = await Promise.all([
            hdelFields(procFocusKey, chunkKeys),
            hdelFields(procEarnedKey, chunkKeys),
            hdelFields(procViewsKey, chunkKeys),
            hdelFields(procRetainedKey, chunkKeys),
          ]);
          if (delOk.some((ok) => !ok)) {
            impAmbiguousOrHdelFail = true;
            break;
          }
        } else if (isAmbiguousTimeoutError(impErr)) {
          impAmbiguousOrHdelFail = true;
          console.error("[marketTelemetryBuffer] Ambiguous RPC timeout flushing impressions; skipping restore:", impErr?.message || impErr);
          break;
        } else {
          const uncommitted = allCompositeKeys.slice(i).filter((k) => !committedImpFields.has(k));
          if (uncommitted.length > 0) {
            await Promise.all([
              (redisConnection as any).eval(LUA_RESTORE_SUBSET_INT_HASH, 2, procFocusKey, REDIS_KEY_IMP_FOCUS, ...uncommitted).catch(() => {}),
              (redisConnection as any).eval(LUA_RESTORE_SUBSET_FLOAT_HASH, 2, procEarnedKey, REDIS_KEY_IMP_EARNED, ...uncommitted).catch(() => {}),
              (redisConnection as any).eval(LUA_RESTORE_SUBSET_INT_HASH, 2, procViewsKey, REDIS_KEY_IMP_VIEWS, ...uncommitted).catch(() => {}),
              (redisConnection as any).eval(LUA_RESTORE_SUBSET_FLOAT_HASH, 2, procRetainedKey, REDIS_KEY_IMP_RETAINED, ...uncommitted).catch(() => {}),
            ]);
          }
          break;
        }
      }

      if (!impAmbiguousOrHdelFail) {
        await Promise.all([
          (redisConnection as any).del?.(procFocusKey).catch(() => {}),
          (redisConnection as any).del?.(procEarnedKey).catch(() => {}),
          (redisConnection as any).del?.(procViewsKey).catch(() => {}),
          (redisConnection as any).del?.(procRetainedKey).catch(() => {}),
        ]);
      }
    }
  } catch (err) {
    if (!impAmbiguousOrHdelFail && committedImpFields.size === 0 && !isAmbiguousTimeoutError(err)) {
      await Promise.all([
        (redisConnection as any).eval(LUA_RESTORE_INT_HASH, 2, procFocusKey, REDIS_KEY_IMP_FOCUS).catch(() => {}),
        (redisConnection as any).eval(LUA_RESTORE_FLOAT_HASH, 2, procEarnedKey, REDIS_KEY_IMP_EARNED).catch(() => {}),
        (redisConnection as any).eval(LUA_RESTORE_INT_HASH, 2, procViewsKey, REDIS_KEY_IMP_VIEWS).catch(() => {}),
        (redisConnection as any).eval(LUA_RESTORE_FLOAT_HASH, 2, procRetainedKey, REDIS_KEY_IMP_RETAINED).catch(() => {}),
      ]);
    }
  }

  return { flushedCtaClicks, flushedImpressions };
}
