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

export const adRatingWorker = new Worker<AdRatingJobData>(
  "ad-rating-events",
  async (job) => {
    const { adId, advertiserEmail, starRating } = job.data;
    console.log(`⭐ Ad Rating Worker: Processing ${starRating}-star audience rating for ad [${adId}]...`);

    try {
      let hasMore = true;
      let lastEmail: string | null = null;
      let totalUpdated = 0;
      let batchCount = 0;
      const CHUNK_SIZE = 5000;
      let increment = 0;
      let usedChunked = false;
      let sqlReturnedUpgradedList = false;

      // Capture lightweight snapshot for legacy unmigrated DB fallback (capped at 500 rows)
      const { data: impRows } = await supabaseAdmin
        .from("ad_impressions")
        .select("user_email")
        .eq("ad_id", adId)
        .limit(500);
      const fallbackSnapshot =
        impRows && impRows.length > 0 && impRows.length <= 500
          ? await snapshotUserLevelsByEmails(impRows.map((r: any) => String(r.user_email || "")))
          : new Map<string, number>();

      while (hasMore) {
        batchCount++;
        const { data: chunkRes, error: chunkErr } = await supabaseAdmin.rpc("apply_ad_rating_chunk", {
          p_ad_id: adId,
          p_star_rating: starRating,
          p_batch_size: CHUNK_SIZE,
          p_last_email: lastEmail,
        });

        if (chunkErr) {
          console.warn(`⚠️ Ad Rating Worker: Chunked RPC not available (${chunkErr.message}), falling back to direct RPC.`);
          break;
        }

        usedChunked = true;
        const res = chunkRes as {
          updated_count: number;
          last_email: string | null;
          has_more: boolean;
          increment: number;
          upgraded_users?: Array<{ email: string; atw_tier: string; level: number }>;
        };
        totalUpdated += res?.updated_count || 0;
        increment = res?.increment || 0;
        hasMore = Boolean(res?.has_more && res?.last_email);
        lastEmail = res?.last_email || null;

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

      if (usedChunked) {
        if (!sqlReturnedUpgradedList && fallbackSnapshot.size > 0) {
          await notifyUpgradedUsersFromLevelMap(fallbackSnapshot).catch(() => {});
        }
        await supabaseAdmin.from("completed_ads_ratings").upsert(
          {
            ad_id: adId,
            advertiser_email: advertiserEmail.toLowerCase(),
            star_rating: starRating,
            score_increment: increment,
            listeners_count: totalUpdated,
          },
          { onConflict: "ad_id,advertiser_email" }
        );

        console.log(`✅ Ad Rating Worker: Successfully updated ${totalUpdated} listeners across ${batchCount} streaming chunk(s) (+${increment} ATW).`);
        return { totalUpdated, increment, mode: "chunked_streaming" };
      }

      const { data: legacyIncrement, error: rpcErr } = await supabaseAdmin.rpc("apply_ad_rating_to_listeners", {
        p_ad_id: adId,
        p_advertiser_email: advertiserEmail,
        p_star_rating: starRating,
      });

      if (rpcErr) {
        console.error(`❌ Ad Rating Worker RPC error for ad [${adId}]:`, rpcErr);
        throw new Error(rpcErr.message || "Failed to apply ad rating to listeners");
      }

      if (fallbackSnapshot.size > 0) {
        await notifyUpgradedUsersFromLevelMap(fallbackSnapshot).catch(() => {});
      }

      console.log(`✅ Ad Rating Worker: Successfully applied +${legacyIncrement} ATW score increment to listeners of ad [${adId}].`);
      return { increment: legacyIncrement, mode: "legacy_set" };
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
