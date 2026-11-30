import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import redisConnection from "@/lib/redis";
import {
  feedQueue,
  campaignsQueue,
  paymentQueue,
  adRatingQueue,
  hlsQueue,
} from "@/lib/queue";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { z } from "zod";
import { Queue } from "bullmq";

export const dynamic = "force-dynamic";

const dlqActionSchema = z.object({
  action: z.enum(["retry_all", "clear_all", "retry_job"]),
  jobId: z.string().optional(),
});

function resolveTargetQueue(queueName?: unknown): Queue {
  const normalized = String(queueName || "").trim().toLowerCase();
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
  return feedQueue;
}

export async function GET(req: NextRequest) {
  const adminUser = await verifyAdminUser(req);
  if (!adminUser) {
    return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
  }

  try {
    const dlqKey = "queue:dlq:dead_letter_events";
    const rawDlqJobs = await redisConnection.hgetall(dlqKey);

    const jobs = Object.entries(rawDlqJobs || {}).map(([id, payloadStr]) => {
      try {
        return { id, ...JSON.parse(payloadStr) };
      } catch {
        return { id, rawPayload: payloadStr };
      }
    });

    return NextResponse.json({
      success: true,
      count: jobs.length,
      jobs,
    });
  } catch (err) {
    console.error("❌ Error fetching DLQ jobs:", err);
    return NextResponse.json({ error: "Failed to fetch DLQ status" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const adminUser = await verifyAdminUser(req);
  if (!adminUser) {
    return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
  }

  try {
    const body = await req.json();
    const parseResult = dlqActionSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json({ error: "Invalid payload", details: parseResult.error.format() }, { status: 400 });
    }

    const { action, jobId } = parseResult.data;
    const dlqKey = "queue:dlq:dead_letter_events";

    if (action === "retry_all") {
      const rawDlqJobs = await redisConnection.hgetall(dlqKey);
      const entries = Object.entries(rawDlqJobs || {});
      const results = await Promise.all(
        entries.map(async ([id, payloadStr]) => {
          try {
            const parsed = JSON.parse(payloadStr);
            const targetQueue = resolveTargetQueue(parsed.queueName || parsed.queue || parsed.data?.queueName);
            await targetQueue.add(parsed.name || "retried-dlq-job", parsed.data || parsed);
            await redisConnection.hdel(dlqKey, id);
            return true;
          } catch (err) {
            console.error(`❌ Failed to re-queue DLQ job [${id}]:`, err);
            return false;
          }
        })
      );
      const retriedCount = results.filter(Boolean).length;
      await recordAdminAuditTrail({
        adminEmail: adminUser.email,
        action: "dlq_retry_all",
        targetType: "bullmq_dlq",
        reason: `Retried ${retriedCount} DLQ jobs`,
        newState: { retriedCount, totalEntries: entries.length },
        req,
      });
      return NextResponse.json({ success: true, retriedCount });
    } else if (action === "clear_all") {
      await redisConnection.del(dlqKey);
      await recordAdminAuditTrail({
        adminEmail: adminUser.email,
        action: "dlq_clear_all",
        targetType: "bullmq_dlq",
        reason: "Cleared all DLQ jobs",
        req,
      });
      return NextResponse.json({ success: true, message: "DLQ cleared successfully" });
    } else if (action === "retry_job" && jobId) {
      const rawJobStr = await redisConnection.hget(dlqKey, jobId);
      if (!rawJobStr) {
        return NextResponse.json({ error: "Job not found in DLQ" }, { status: 404 });
      }

      const parsed = JSON.parse(rawJobStr);
      const targetQueue = resolveTargetQueue(parsed.queueName || parsed.queue || parsed.data?.queueName);
      await targetQueue.add(parsed.name || "retried-dlq-job", parsed.data || parsed);
      await redisConnection.hdel(dlqKey, jobId);

      await recordAdminAuditTrail({
        adminEmail: adminUser.email,
        action: "dlq_retry_job",
        targetId: jobId,
        targetType: "bullmq_dlq",
        reason: `Retried DLQ job on queue ${targetQueue.name}`,
        newState: { queueName: targetQueue.name, jobName: parsed.name || "retried-dlq-job" },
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
