import { env } from "../env";

export const connectionOptions = {
  host: env.REDIS_HOST,
  port: env.REDIS_PORT,
  password: env.REDIS_PASSWORD || undefined,
  tls:
    env.REDIS_TLS === "true"
      ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED === "false" ? false : true }
      : undefined,
  maxRetriesPerRequest: null,
};

/**
 * Tuned BullMQ idle polling options to avoid exhausting Upstash/managed Redis
 * request quotas with tight default evalsha/stalled-check loops.
 */
export const BULLMQ_IDLE_POLL_OPTIONS = {
  drainDelay: 30,
  stalledInterval: 120_000,
};

const QUOTA_BACKOFF_MS = 15 * 60 * 1000; // 15 minutes
const workerQuotaCooldownUntil = new Map<string, number>();

export function isRedisQuotaExceededError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || "").toLowerCase();
  return (
    msg.includes("max requests limit exceeded") ||
    msg.includes("request limit exceeded") ||
    msg.includes("quota exceeded") ||
    msg.includes("oom command not allowed")
  );
}

export function attachWorkerQuotaBackoff(
  workerName: string,
  worker: {
    on: (event: "error", listener: (err: Error) => void) => unknown;
    pause?: () => Promise<void>;
    resume?: () => void;
    isPaused?: () => boolean;
  }
): void {
  worker.on("error", (err: unknown) => {
    if (!isRedisQuotaExceededError(err)) {
      console.error(`❌ [${workerName}] Worker error:`, (err as Error)?.message || err);
      return;
    }
    const now = Date.now();
    const cooldownUntil = workerQuotaCooldownUntil.get(workerName) || 0;
    if (now < cooldownUntil) return;

    workerQuotaCooldownUntil.set(workerName, now + QUOTA_BACKOFF_MS);
    console.warn(
      `⚠️ [${workerName}] Redis quota exceeded — pausing worker polling for ${QUOTA_BACKOFF_MS / 60_000}m to stop request storm.`
    );
    try {
      if (typeof worker.pause === "function") {
        void worker.pause().catch(() => {});
      }
      const timer = setTimeout(() => {
        workerQuotaCooldownUntil.delete(workerName);
        try {
          if (typeof worker.resume === "function" && (!worker.isPaused || worker.isPaused())) {
            worker.resume();
            console.log(`🔄 [${workerName}] Resuming worker after Redis quota backoff.`);
          }
        } catch {}
      }, QUOTA_BACKOFF_MS);
      if (typeof (timer as any).unref === "function") {
        (timer as any).unref();
      }
    } catch {}
  });
}

export interface FeedJobData {
  adId: string;
  email: string;
  type: "earn" | "mutual" | "seen" | "action-click";
  clickType?: string;
  amount?: number;
  deviceId?: string;
  cpi?: number;
}

export interface CampaignJobPayload {
  user_email: string;
  is_admin_post?: boolean;
  [key: string]: unknown;
}

export interface CampaignJobData {
  type: "ad" | "highlight";
  payload: CampaignJobPayload;
}

export interface HlsJobData {
  sourceUrl: string;
  mediaId: string;
  bucketName?: string;
  tableName?: string;
  recordId?: string;
}

export interface PaymentJobData {
  type: "p2p_transfer" | "transfer-settlement";
  senderEmail: string;
  recipientEmail: string;
  amount: number;
  amountKobo?: number;
  reference: string;
  timestamp?: string;
  settledImmediately?: boolean;
}

export interface AdRatingJobData {
  adId: string;
  advertiserEmail: string;
  starRating: number;
  lastEmail?: string | null;
  totalUpdated?: number;
  batchCount?: number;
  increment?: number;
  chunksCompleted?: boolean;
}
