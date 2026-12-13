import { NextRequest, NextResponse } from "next/server";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";

export const dynamic = "force-dynamic";

const CACHE_KEY = "public:member_count:v1";
const CACHE_TTL_SECONDS = 5;
const SCALE_EXACT_COUNT_THRESHOLD = 50000;
let inFlightLiveCount: Promise<MemberCountPayload> | null = null;

interface MemberCountPayload {
  count: number;
  formatted: string;
  updatedAt: string;
}

function buildPayload(count: number, updatedAt?: string): MemberCountPayload {
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return {
    count: safeCount,
    formatted: safeCount.toLocaleString("en-US"),
    updatedAt: updatedAt || new Date().toISOString(),
  };
}

async function queryLiveMemberCount(): Promise<MemberCountPayload> {
  // 1. Primary fast path: O(1) trigger-maintained counter RPC (500M+ scale safe)
  if (typeof (supabaseReadOnly as any).rpc === "function") {
    try {
      const { data, error } = await supabaseReadOnly.rpc("get_public_member_count");
      if (!error && data !== null && data !== undefined) {
        const rawCount =
          typeof data === "number"
            ? data
            : typeof data === "object"
              ? Number((data as any).member_count ?? (data as any).count ?? NaN)
              : Number(data);
        if (Number.isFinite(rawCount) && rawCount >= 0) {
          const updatedAt =
            typeof data === "object" && typeof (data as any).updated_at === "string"
              ? (data as any).updated_at
              : undefined;
          return buildPayload(rawCount, updatedAt);
        }
      }
    } catch {
      // Fallback below if migration not yet applied
    }
  }

  // 2. Fallback path: O(1) estimated pg_class count first; only run exact head count when <50k rows
  try {
    const estRes = await supabaseReadOnly
      .from("users")
      .select("id", { count: "estimated", head: true });
    const estimatedCount = typeof estRes.count === "number" ? estRes.count : null;

    if (estimatedCount !== null && estimatedCount >= SCALE_EXACT_COUNT_THRESHOLD) {
      return buildPayload(estimatedCount);
    }

    const exactRes = await supabaseReadOnly
      .from("users")
      .select("id", { count: "exact", head: true });
    if (!exactRes.error && typeof exactRes.count === "number") {
      return buildPayload(exactRes.count);
    }

    if (estimatedCount !== null && estimatedCount >= 0) {
      return buildPayload(estimatedCount);
    }
  } catch (err) {
    console.warn("⚠️ Fallback member count query failed:", err);
  }

  return buildPayload(0);
}

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const forceFresh = url.searchParams.get("fresh") === "1" || url.searchParams.get("fresh") === "true";

    const rl = await checkRateLimit(req, {
      limit: forceFresh ? 15 : 60,
      windowSeconds: 60,
      identifierPrefix: forceFresh ? "public_member_count_fresh" : "public_member_count",
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429, headers: { "Retry-After": String(rl.reset || 60) } }
      );
    }

    if (!forceFresh) {
      try {
        const cached = await redisConnection.get(CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached) as MemberCountPayload;
          if (typeof parsed?.count === "number" && parsed.count >= 0) {
            return NextResponse.json(parsed, {
              headers: {
                "Cache-Control": "no-store, no-cache, must-revalidate",
                "X-Cache": "HIT",
              },
            });
          }
        }
      } catch {
        // Proceed to live query
      }
    }

    // Single-flight coalesce concurrent live DB queries to block cache-bypass amplification
    if (!inFlightLiveCount) {
      inFlightLiveCount = queryLiveMemberCount().finally(() => {
        inFlightLiveCount = null;
      });
    }
    const payload = await inFlightLiveCount;

    if (payload.count > 0) {
      redisConnection.set(CACHE_KEY, JSON.stringify(payload), "EX", CACHE_TTL_SECONDS).catch(() => {});
    }

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Cache": "MISS",
      },
    });
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/public/member-count:", err);
    return NextResponse.json(buildPayload(0), {
      status: 200,
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    });
  }
}
