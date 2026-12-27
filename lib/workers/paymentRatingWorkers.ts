import crypto from "crypto";
import { Worker } from "bullmq";
import supabaseAdmin from "../utils/dbAdmin";
import { invalidateCachedProfile } from "../utils/cache";
import { AdRatingJobData, BULLMQ_IDLE_POLL_OPTIONS, PaymentJobData, attachWorkerQuotaBackoff, connectionOptions } from "./config";
import {
  syncSqlAtwUpgradeNotifications,
  snapshotUserLevelsByEmails,
  notifyUpgradedUsersFromLevelMap,
} from "../notifications/milestoneNotifications";

const RELEASE_LOCK_IF_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

async function releaseOwnedLock(redisClient: any, lockKey: string, ownerToken: string): Promise<void> {
  if (!ownerToken) return;
  if (typeof redisClient.eval === "function") {
    try {
      await redisClient.eval(RELEASE_LOCK_IF_OWNER_LUA, 1, lockKey, ownerToken);
    } catch (err) {
      console.warn(`⚠️ Payment Worker: Failed Lua lock release for [${lockKey}]:`, (err as Error)?.message || err);
    }
    return;
  }
  const cur = await redisClient.get(lockKey).catch(() => null);
  if (cur === ownerToken) {
    await redisClient.del(lockKey).catch(() => {});
  }
}

export const paymentWorker = new Worker<PaymentJobData>(
  "payment-processing",
  async (job) => {
    const { type, senderEmail, recipientEmail, amount, reference, amountKobo } = job.data;
    const finalAmountKobo = amountKobo ?? Math.round(amount * 100);
    const transferRef = reference || job.id || `tx_${Date.now()}`;
    console.log(`💳 Payment Worker: Processing ${type} job [${transferRef}]...`);

    const idempotencyKey = `idempotency:transfer:${transferRef}`;
    const lockKey = `lock:transfer:${transferRef}`;
    const lockOwnerToken = crypto.randomUUID();
    const { default: redisClient, isRedisReady } = await import("../redis");

    if (!isRedisReady()) {
      throw new Error(`Payment Worker lock guard unavailable for transfer [${transferRef}] (Redis offline/cooldown). Retrying.`);
    }

    const alreadyCompleted = await redisClient.get(idempotencyKey);
    if (alreadyCompleted === "completed") {
      console.log(`ℹ️ Payment Worker: Transfer [${transferRef}] already settled and audited. Skipping duplicate job.`);
      return;
    }

    const lockAcquired = await redisClient.set(lockKey, lockOwnerToken, "EX", 300, "NX");
    if (!lockAcquired) {
      throw new Error(`Payment Worker: Transfer [${transferRef}] lock unavailable or currently held by another worker. Retrying.`);
    }

    try {
      if (type === "p2p_transfer" || type === "transfer-settlement") {
        const [{ data: senderUser }, { data: recipientUser }] = await Promise.all([
          supabaseAdmin.from("users").select("balance, username").eq("email", senderEmail.toLowerCase().trim()).maybeSingle(),
          supabaseAdmin.from("users").select("balance, username").eq("email", recipientEmail.toLowerCase().trim()).maybeSingle(),
        ]);

        if (!job.data.settledImmediately && senderUser && recipientUser) {
          const cleanSender = senderEmail.toLowerCase().trim();
          const cleanRecipient = recipientEmail.toLowerCase().trim();
          const { data: deductRes, error: deductErr } = await supabaseAdmin.rpc("deduct_wallet_atomic", {
            p_user_email: cleanSender,
            p_amount: amount,
            p_reason: "p2p_transfer",
            p_reference: transferRef,
          });
          if (deductErr || !deductRes?.success) {
            throw new Error(deductErr?.message || deductRes?.error || "Atomic wallet deduction failed");
          }

          if (!deductRes.already_processed) {
            const { data: creditRes, error: creditErr } = await supabaseAdmin.rpc("refund_wallet_atomic", {
              p_user_email: cleanRecipient,
              p_amount: amount,
              p_reason: "p2p_transfer_credit",
              p_reference: `${transferRef}_rcv`,
            });
            if (creditErr || !creditRes?.success) {
              await Promise.resolve(
                supabaseAdmin.rpc("refund_wallet_atomic", {
                  p_user_email: cleanSender,
                  p_amount: amount,
                  p_reason: "p2p_transfer_rollback",
                  p_reference: `${transferRef}_rollback`,
                })
              ).catch(() => {});
              throw new Error(creditErr?.message || creditRes?.error || "Atomic recipient credit failed");
            }
          }
        }

        const senderRef = transferRef;
        const recipientRef = `${transferRef}_rcv`;
        const senderHandle = senderUser?.username
          ? `@${String(senderUser.username).replace(/^@/, "")}`
          : "Paayh User";
        const recipientHandle = recipientUser?.username
          ? `@${String(recipientUser.username).replace(/^@/, "")}`
          : "Paayh User";

        // Preserve existing @username transfer descriptions written by /api/payments/transfer (never overwrite with raw PII emails)
        await Promise.all([
          supabaseAdmin.from("payments").upsert(
            {
              user_email: senderEmail.toLowerCase().trim(),
              reference: senderRef,
              amount,
              status: "success",
              type: "transfer_sent",
              description: `Transfer to ${recipientHandle}`,
              metadata: {
                recipient_username: recipientHandle,
                amount,
                amount_kobo: finalAmountKobo,
                transfer_type: "outbound",
                idempotency_key: transferRef,
              },
            },
            { onConflict: "reference", ignoreDuplicates: true }
          ),
          supabaseAdmin.from("payments").upsert(
            {
              user_email: recipientEmail.toLowerCase().trim(),
              reference: recipientRef,
              amount,
              status: "success",
              type: "transfer_received",
              description: `Transfer from ${senderHandle}`,
              metadata: {
                sender_username: senderHandle,
                amount,
                amount_kobo: finalAmountKobo,
                transfer_type: "inbound",
                idempotency_key: transferRef,
              },
            },
            { onConflict: "reference", ignoreDuplicates: true }
          ),
        ]);

        await Promise.all([
          invalidateCachedProfile(senderEmail),
          invalidateCachedProfile(recipientEmail),
        ]);

        await redisClient.set(idempotencyKey, "completed", "EX", 86400);
        await releaseOwnedLock(redisClient, lockKey, lockOwnerToken);

        console.log(`✅ Payment Worker: Completed P2P transfer audit and cache sync for reference [${transferRef}].`);
      }
    } catch (err: unknown) {
      await releaseOwnedLock(redisClient, lockKey, lockOwnerToken);
      console.error(`❌ Payment Worker: Error processing transfer job [${transferRef}]:`, (err as Error)?.message || err);
      throw err;
    }
  },
  {
    connection: connectionOptions,
    concurrency: 5,
    ...BULLMQ_IDLE_POLL_OPTIONS,
  }
);

attachWorkerQuotaBackoff("payment", paymentWorker);

paymentWorker.on("completed", (job) => {
  console.log(`✅ Payment Worker: Job [${job.name}] successfully completed.`);
});

paymentWorker.on("failed", async (job, err) => {
  console.error(`❌ Payment Worker: Job [${job?.name}] failed:`, err.message);
  if (job && job.attemptsMade >= (job.opts?.attempts || 5)) {
    try {
      const { default: redisConnection } = await import("../redis");
      const dlqKey = "queue:dlq:payment_transfers";
      await redisConnection.hset(
        dlqKey,
        job.id || `job_${Date.now()}`,
        JSON.stringify({
          id: job.id,
          name: job.name,
          data: job.data,
          failedReason: err.message,
          failedAt: new Date().toISOString(),
        })
      );
      console.log(`📥 Routed failed payment job [${job.id}] to Payment Dead Letter Queue (DLQ).`);
    } catch (dlqErr) {
      console.error("❌ Failed to push payment job to DLQ:", dlqErr);
    }
  }
});

async function persistAdRatingCursor(
  job: { updateData?: (data: AdRatingJobData) => Promise<void> },
  nextData: AdRatingJobData,
  adId: string,
  batchCount: number
): Promise<void> {
  if (typeof job.updateData !== "function") return;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await job.updateData(nextData);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
  const reason = (lastErr as Error)?.message || String(lastErr);
  console.error(
    `❌ Ad Rating Worker: Failed to persist cursor progress for ad [${adId}] at batch ${batchCount} (lastEmail=${nextData.lastEmail ?? "START"}, updatedSoFar=${nextData.totalUpdated ?? 0}): ${reason}`
  );
  throw new Error(`Failed to persist ad rating cursor at batch ${batchCount}: ${reason}`);
}

export const adRatingWorker = new Worker<AdRatingJobData>(
  "ad-rating-events",
  async (job) => {
    const jobData = job.data;
    const { adId, advertiserEmail, starRating } = jobData;
    console.log(`⭐ Ad Rating Worker: Processing ${starRating}-star audience rating for ad [${adId}]...`);

    try {
      let hasMore = jobData.chunksCompleted !== true;
      let lastEmail: string | null =
        typeof jobData.lastEmail === "string" && jobData.lastEmail.length > 0
          ? jobData.lastEmail
          : null;
      let totalUpdated = Number.isFinite(Number(jobData.totalUpdated))
        ? Math.max(0, Number(jobData.totalUpdated))
        : 0;
      let batchCount = Number.isFinite(Number(jobData.batchCount))
        ? Math.max(0, Number(jobData.batchCount))
        : 0;
      const CHUNK_SIZE = 5000;
      const MAX_WORKER_CHUNKS = 2000;
      let increment = Number.isFinite(Number(jobData.increment)) ? Number(jobData.increment) : 0;
      let sqlReturnedUpgradedList = false;

      // Capture lightweight snapshot for older chunk RPC builds that omit upgraded_users (capped at 500 rows)
      let fallbackSnapshot = new Map<string, number>();
      if (hasMore && lastEmail === null) {
        const { data: impRows } = await supabaseAdmin
          .from("ad_impressions")
          .select("user_email")
          .eq("ad_id", adId)
          .limit(500);
        if (impRows && impRows.length > 0 && impRows.length <= 500) {
          fallbackSnapshot = await snapshotUserLevelsByEmails(
            impRows.map((r: any) => String(r.user_email || ""))
          );
        }
      }

      let chunksThisAttempt = 0;
      while (hasMore && chunksThisAttempt < MAX_WORKER_CHUNKS) {
        chunksThisAttempt++;
        batchCount++;
        const { data: chunkRes, error: chunkErr } = await supabaseAdmin.rpc("apply_ad_rating_chunk", {
          p_ad_id: adId,
          p_star_rating: starRating,
          p_batch_size: CHUNK_SIZE,
          p_last_email: lastEmail,
        });

        if (chunkErr || !chunkRes || typeof chunkRes !== "object") {
          const reason = chunkErr?.message || "Invalid response from apply_ad_rating_chunk";
          console.error(
            `❌ Ad Rating Worker: apply_ad_rating_chunk failed for ad [${adId}] at batch ${batchCount} (lastEmail=${lastEmail ?? "START"}, updatedSoFar=${totalUpdated}): ${reason}`
          );
          throw new Error(`Chunked ad rating failed at batch ${batchCount}: ${reason}`);
        }

        const res = chunkRes as {
          updated_count?: number;
          last_email?: string | null;
          has_more?: boolean;
          increment?: number;
          upgraded_users?: Array<{ email: string; atw_tier: string; level: number }>;
        };
        totalUpdated += Number(res?.updated_count || 0);
        if (Number.isFinite(Number(res?.increment)) && Number(res?.increment) > 0) {
          increment = Number(res.increment);
        }
        const nextLastEmail =
          typeof res?.last_email === "string" && res.last_email.length > 0
            ? res.last_email
            : null;
        const cursorAdvanced = nextLastEmail !== null && nextLastEmail !== lastEmail;
        if (res?.has_more && !cursorAdvanced) {
          console.error(
            `❌ Ad Rating Worker: Non-advancing cursor for ad [${adId}] at batch ${batchCount} (lastEmail=${lastEmail ?? "START"})`
          );
          throw new Error(`Chunked ad rating cursor did not advance at batch ${batchCount}`);
        }
        hasMore = Boolean(res?.has_more && cursorAdvanced);
        // Never reset a non-null cursor back to null on an empty terminal chunk
        if (nextLastEmail !== null) {
          lastEmail = nextLastEmail;
        }

        await persistAdRatingCursor(
          job,
          {
            ...jobData,
            lastEmail,
            totalUpdated,
            batchCount,
            increment,
            chunksCompleted: !hasMore,
          },
          adId,
          batchCount
        );

        if (Array.isArray(res?.upgraded_users)) {
          sqlReturnedUpgradedList = true;
          if (res.upgraded_users.length > 0) {
            await syncSqlAtwUpgradeNotifications(res.upgraded_users).catch(() => {});
          }
        }

        if (hasMore) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }

      if (hasMore) {
        console.error(
          `❌ Ad Rating Worker: Reached max chunk cap (${MAX_WORKER_CHUNKS}) for ad [${adId}] with remaining listeners (lastEmail=${lastEmail}, updatedSoFar=${totalUpdated}).`
        );
        throw new Error(
          `Chunked ad rating exceeded max ${MAX_WORKER_CHUNKS} chunks; resume queued from saved cursor.`
        );
      }

      if (!sqlReturnedUpgradedList && fallbackSnapshot.size > 0) {
        await notifyUpgradedUsersFromLevelMap(fallbackSnapshot).catch(() => {});
      }

      const { error: upsertErr } = await supabaseAdmin.from("completed_ads_ratings").upsert(
        {
          ad_id: adId,
          advertiser_email: advertiserEmail.toLowerCase().trim(),
          star_rating: starRating,
          score_increment: increment,
          listeners_count: totalUpdated,
        },
        { onConflict: "ad_id,advertiser_email" }
      );
      if (upsertErr) {
        console.error(
          `❌ Ad Rating Worker: Failed to record completed_ads_ratings for ad [${adId}]: ${upsertErr.message}`
        );
        throw new Error(`Failed to persist completed_ads_ratings: ${upsertErr.message}`);
      }

      console.log(`✅ Ad Rating Worker: Successfully updated ${totalUpdated} listeners across ${batchCount} streaming chunk(s) (+${increment} ATW).`);
      return { totalUpdated, increment, batchCount, mode: "chunked_streaming" };
    } catch (err: unknown) {
      console.error(`❌ Ad Rating Worker: Error rating ad [${adId}]:`, (err as Error)?.message || err);
      throw err;
    }
  },
  {
    connection: connectionOptions,
    concurrency: 5,
    ...BULLMQ_IDLE_POLL_OPTIONS,
  }
);

attachWorkerQuotaBackoff("adRating", adRatingWorker);

adRatingWorker.on("completed", (job) => {
  console.log(`✅ Ad Rating Worker: Job [${job.name}] successfully completed.`);
});

adRatingWorker.on("failed", (job, err) => {
  console.error(`❌ Ad Rating Worker: Job [${job?.name}] failed:`, err.message);
});
