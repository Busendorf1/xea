import { NextRequest, NextResponse } from "next/server";
import redisConnection from "@/lib/redis";
import {
  feedQueue,
  campaignsQueue,
  paymentQueue,
  adRatingQueue,
  hlsQueue,
} from "@/lib/queue";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { hasAdminPermission, requireAdminAccess } from "@/lib/security/adminRbac";
import { z } from "zod";
import { Queue } from "bullmq";

export const dynamic = "force-dynamic";

const MAX_DLQ_SCAN_ITEMS = 500;
const DLQ_RETRY_CONCURRENCY = 10;

async function scanDlqEntries(
  dlqKey: string,
  limit: number = MAX_DLQ_SCAN_ITEMS
): Promise<Array<[string, string]>> {
  const deduped = new Map<string, string>();
  if (typeof (redisConnection as any)?.hscan === "function") {
    let cursor = "0";
    const seenCursors = new Set<string>();
    do {
      seenCursors.add(cursor);
      const [nextCursor, flat] = await (redisConnection as any).hscan(
        dlqKey,
        cursor,
        "COUNT",
        100
      );
      cursor = String(nextCursor ?? "0");
      if (Array.isArray(flat)) {
        for (let i = 0; i + 1 < flat.length && deduped.size < limit; i += 2) {
          deduped.set(String(flat[i]), String(flat[i + 1]));
        }
      }
    } while (cursor !== "0" && !seenCursors.has(cursor) && deduped.size < limit);
    return Array.from(deduped.entries());
  }
  const fallback = await redisConnection.hgetall(dlqKey);
  return Object.entries(fallback || {}).slice(0, limit);
}

const dlqActionSchema = z.object({
  action: z.enum(["retry_all", "clear_all", "retry_job"]),
  jobId: z.string().optional(),
});

function resolveTargetQueue(queueName?: unknown): Queue | null {
  const normalized = String(queueName || "").trim().toLowerCase();
  if (
    normalized === "feed-events" ||
    normalized === "feed" ||
    normalized === "feedqueue"
  ) {
    return feedQueue;
  }
  if (
    normalized === "campaigns-events" ||
    normalized === "campaigns" ||
    normalized === "campaignsqueue"
  ) {
    return campaignsQueue;
  }
  if (
    normalized === "payment-processing" ||
    normalized === "payment" ||
    normalized === "payments" ||
    normalized === "paymentqueue"
  ) {
    return paymentQueue;
  }
  if (
    normalized === "ad-rating-events" ||
    normalized === "ad-rating" ||
    normalized === "adratingqueue"
  ) {
    return adRatingQueue;
  }
  if (
    normalized === "hls-transcode-events" ||
    normalized === "hls" ||
    normalized === "hlsqueue"
  ) {
    return hlsQueue;
  }
  return null;
}

export async function GET(req: NextRequest) {
  const gate = await requireAdminAccess(req, "queues:manage");
  if (gate.response) return gate.response;

  try {
    const dlqKey = "queue:dlq:dead_letter_events";
    const rawEntries = await scanDlqEntries(dlqKey, MAX_DLQ_SCAN_ITEMS + 1);
    const truncated = rawEntries.length > MAX_DLQ_SCAN_ITEMS;
    const entries = truncated ? rawEntries.slice(0, MAX_DLQ_SCAN_ITEMS) : rawEntries;

    const jobs = entries.map(([id, payloadStr]) => {
      try {
        return { id, ...JSON.parse(payloadStr) };
      } catch {
        return { id, rawPayload: payloadStr };
      }
    });

    return NextResponse.json({
      success: true,
      count: jobs.length,
      truncated,
      jobs,
    });
  } catch (err) {
    console.error("❌ Error fetching DLQ jobs:", err);
    return NextResponse.json({ error: "Failed to fetch DLQ status" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const gate = await requireAdminAccess(req, "queues:manage");
  if (gate.response) return gate.response;
  const adminUser = gate.admin;

  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Malformed JSON request body" }, { status: 400 });
    }
    const parseResult = dlqActionSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json({ error: "Invalid payload", details: parseResult.error.format() }, { status: 400 });
    }

    const { action, jobId } = parseResult.data;
    const dlqKey = "queue:dlq:dead_letter_events";

    if (action === "retry_all") {
      const rawEntries = await scanDlqEntries(dlqKey, MAX_DLQ_SCAN_ITEMS + 1);
      const truncated = rawEntries.length > MAX_DLQ_SCAN_ITEMS;
      const entries = truncated ? rawEntries.slice(0, MAX_DLQ_SCAN_ITEMS) : rawEntries;
      let retriedCount = 0;
      let failedCount = 0;
      let unknownQueueCount = 0;

      for (let i = 0; i < entries.length; i += DLQ_RETRY_CONCURRENCY) {
        const chunk = entries.slice(i, i + DLQ_RETRY_CONCURRENCY);
        const chunkResults = await Promise.all(
          chunk.map(async ([id, payloadStr]) => {
            try {
              const parsed = JSON.parse(payloadStr);
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                return "failed" as const;
              }
              const queueName = parsed?.queueName || parsed?.queue || parsed?.data?.queueName;
              const targetQueue = resolveTargetQueue(queueName);
              if (!targetQueue) {
                console.warn(`⚠️ Skipping DLQ job [${id}] with unknown queue:`, queueName);
                return "unknown" as const;
              }
              const jobName =
                typeof parsed.name === "string" && parsed.name.trim()
                  ? parsed.name.trim()
                  : "retried-dlq-job";
              const added = await targetQueue.add(jobName, parsed.data || parsed);
              if (added === null) {
                console.error(`❌ Enqueue returned null for DLQ job [${id}] on queue ${targetQueue.name}; keeping in DLQ.`);
                return "failed" as const;
              }
              await redisConnection.hdel(dlqKey, id);
              return "retried" as const;
            } catch (err) {
              console.error(`❌ Failed to re-queue DLQ job [${id}]:`, err);
              return "failed" as const;
            }
          })
        );
        for (const outcome of chunkResults) {
          if (outcome === "retried") retriedCount++;
          else if (outcome === "unknown") unknownQueueCount++;
          else failedCount++;
        }
      }

      await recordAdminAuditTrail({
        adminEmail: adminUser.email,
        action: "dlq_retry_all",
        targetType: "bullmq_dlq",
        reason: `Retried ${retriedCount} DLQ jobs (${unknownQueueCount} unknown queue, ${failedCount} failed${truncated ? ", truncated" : ""})`,
        newState: {
          retriedCount,
          unknownQueueCount,
          failedCount,
          totalEntries: entries.length,
          truncated,
        },
        req,
      });
      return NextResponse.json({
        success: true,
        retriedCount,
        unknownQueueCount,
        failedCount,
        truncated,
      });
    } else if (action === "clear_all") {
      if (
        gate.access.role !== "L4_SUPER_ADMIN" ||
        !hasAdminPermission(gate.access.role, "system:emergency_pause")
      ) {
        return NextResponse.json(
          { error: "Forbidden: clearing the entire DLQ requires L4_SUPER_ADMIN privileges." },
          { status: 403 }
        );
      }
      let clearedCount: number | null = null;
      if (typeof (redisConnection as any)?.hlen === "function") {
        try {
          const n = await (redisConnection as any).hlen(dlqKey);
          if (Number.isFinite(Number(n))) clearedCount = Number(n);
        } catch {
          clearedCount = null;
        }
      }
      await redisConnection.del(dlqKey);
      await recordAdminAuditTrail({
        adminEmail: adminUser.email,
        action: "dlq_clear_all",
        targetType: "bullmq_dlq",
        reason:
          clearedCount !== null
            ? `Cleared all ${clearedCount} DLQ jobs`
            : "Cleared all DLQ jobs",
        newState: { clearedCount },
        req,
      });
      return NextResponse.json({
        success: true,
        clearedCount,
        message: "DLQ cleared successfully",
      });
    } else if (action === "retry_job") {
      if (!jobId || !jobId.trim()) {
        return NextResponse.json({ error: "Missing jobId" }, { status: 400 });
      }
      const rawJobStr = await redisConnection.hget(dlqKey, jobId);
      if (!rawJobStr) {
        return NextResponse.json({ error: "Job not found in DLQ" }, { status: 404 });
      }

      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(rawJobStr);
      } catch {
        return NextResponse.json({ error: "Corrupt DLQ job payload (invalid JSON)" }, { status: 400 });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json({ error: "Corrupt DLQ job payload" }, { status: 400 });
      }

      const queueName = parsed.queueName || parsed.queue || parsed.data?.queueName;
      const targetQueue = resolveTargetQueue(queueName);
      if (!targetQueue) {
        return NextResponse.json(
          { error: `Unknown target queue: ${String(queueName || "(missing)")}` },
          { status: 400 }
        );
      }
      const jobName =
        typeof parsed.name === "string" && parsed.name.trim()
          ? parsed.name.trim()
          : "retried-dlq-job";
      const added = await targetQueue.add(jobName, parsed.data || parsed);
      if (added === null) {
        return NextResponse.json(
          { error: "Failed to enqueue DLQ job; job remains in DLQ." },
          { status: 503 }
        );
      }
      await redisConnection.hdel(dlqKey, jobId);

      await recordAdminAuditTrail({
        adminEmail: adminUser.email,
        action: "dlq_retry_job",
        targetId: jobId,
        targetType: "bullmq_dlq",
        reason: `Retried DLQ job on queue ${targetQueue.name}`,
        newState: { queueName: targetQueue.name, jobName },
        req,
      });

      return NextResponse.json({ success: true, jobId, queueName: targetQueue.name });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("❌ Error performing DLQ action:", err);
    return NextResponse.json({ error: "DLQ action failed" }, { status: 500 });
  }
}
