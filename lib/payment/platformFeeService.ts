import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  getPaayhPlatformFee,
  PAAYH_PLATFORM_FEE_NGN,
  type PlatformCurrency,
} from "@/lib/utils/currency";

export type PlatformFeeType =
  | "withdrawal"
  | "p2p_transfer"
  | "ad_payment"
  | "highlight"
  | "boost"
  | "other";

export interface PlatformFeeSummary {
  totalFeeNgn: number;
  totalTransactions: number;
  todayFeeNgn: number;
  todayTransactions: number;
  last30dFeeNgn: number;
  last30dTransactions: number;
  totalFeeUsdNative: number;
  byType: {
    withdrawal: number;
    p2p_transfer: number;
    ad_payment: number;
    highlight: number;
    boost: number;
  };
  source: "rpc" | "rollup" | "window_30d_fallback" | "ledger" | "redis" | "unavailable" | (string & {});
}

const FEE_SUMMARY_CACHE_KEY = "admin:platform_fee:summary";
const FEE_TOTAL_KEY = "platform_fee:total_ngn";
const FEE_TX_COUNT_KEY = "platform_fee:total_tx";

export function normalizeFeeType(rawType?: string | null): PlatformFeeType {
  const t = String(rawType || "").toLowerCase().trim();
  if (t === "withdrawal") return "withdrawal";
  if (t === "p2p_transfer" || t === "transfer" || t === "transfer_sent") return "p2p_transfer";
  if (t === "highlight" || t === "publish_highlight") return "highlight";
  if (t === "boost" || t === "boost_campaign" || t === "boost_highlight") return "boost";
  if (t === "ad" || t === "publish_ad" || t === "continue_campaign" || t === "ad_payment") {
    return "ad_payment";
  }
  return "other";
}

/**
 * Records a Paayh platform fee (₦10 NGN / $0.01 USD) idempotently into
 * `public.platform_fee_ledger` and updates fast Redis counters.
 * Never throws so settled transactions are never rolled back if the ledger
 * migration hasn't run yet.
 */
export async function recordPaayhPlatformFee(params: {
  reference: string;
  feeType: PlatformFeeType | string;
  userEmail: string;
  country?: string | null;
  currency?: PlatformCurrency;
  feeAmountLocal?: number;
  feeAmountNgn?: number;
  grossAmountNgn?: number;
  koraFeeNgn?: number;
  metadata?: Record<string, unknown>;
}): Promise<{ recorded: boolean; duplicate?: boolean; feeAmountNgn: number }> {
  const cleanRef = String(params.reference || "").trim();
  const cleanEmail = String(params.userEmail || "").toLowerCase().trim();
  if (!cleanRef || !cleanEmail) {
    return { recorded: false, feeAmountNgn: 0 };
  }

  const feeSpec = getPaayhPlatformFee(params.country);
  const currency: PlatformCurrency = params.currency || feeSpec.currency;
  const feeAmountLocal =
    typeof params.feeAmountLocal === "number" && Number.isFinite(params.feeAmountLocal)
      ? Math.max(0, Number(params.feeAmountLocal.toFixed(4)))
      : feeSpec.amountLocal;
  const feeAmountNgn =
    typeof params.feeAmountNgn === "number" && Number.isFinite(params.feeAmountNgn)
      ? Math.max(0, Number(params.feeAmountNgn.toFixed(4)))
      : feeSpec.amountNgn || PAAYH_PLATFORM_FEE_NGN;
  const feeType = normalizeFeeType(params.feeType);

  let recorded = false;
  let duplicate = false;

  try {
    const { error } = await supabaseAdmin.from("platform_fee_ledger").insert({
      reference: cleanRef,
      fee_type: feeType,
      user_email: cleanEmail,
      currency,
      fee_amount_local: feeAmountLocal,
      fee_amount_ngn: feeAmountNgn,
      gross_amount_ngn: Math.max(0, Number(params.grossAmountNgn || 0)),
      kora_fee_ngn:
        typeof params.koraFeeNgn === "number" && Number.isFinite(params.koraFeeNgn)
          ? Number(params.koraFeeNgn.toFixed(2))
          : null,
      metadata: params.metadata || {},
    });

    if (!error) {
      recorded = true;
    } else {
      const code = String((error as any).code || "");
      const msg = String((error as any).message || "").toLowerCase();
      if (code === "23505" || msg.includes("duplicate")) {
        duplicate = true;
      } else {
        console.warn("⚠️ Failed to record platform fee ledger entry:", {
          reference: cleanRef,
          feeType,
          code,
          message: (error as any).message,
        });
      }
    }
  } catch (err) {
    console.warn("⚠️ Exception recording platform fee ledger entry:", {
      reference: cleanRef,
      feeType,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  if (recorded && isRedisReady()) {
    const dayKey = `platform_fee:day_ngn:${new Date().toISOString().slice(0, 10)}`;
    try {
      const ops: Promise<unknown>[] = [];
      if (typeof (redisConnection as any).incrbyfloat === "function") {
        ops.push(redisConnection.incrbyfloat(FEE_TOTAL_KEY, feeAmountNgn).catch(() => {}));
        ops.push(redisConnection.incrbyfloat(dayKey, feeAmountNgn).catch(() => {}));
      }
      if (typeof (redisConnection as any).incr === "function") {
        ops.push(redisConnection.incr(FEE_TX_COUNT_KEY).catch(() => {}));
      }
      if (typeof (redisConnection as any).expire === "function") {
        ops.push(redisConnection.expire(dayKey, 172800).catch(() => {}));
      }
      if (typeof (redisConnection as any).del === "function") {
        ops.push(redisConnection.del(FEE_SUMMARY_CACHE_KEY).catch(() => {}));
      }
      await Promise.all(ops);
    } catch {}
  }

  return { recorded, duplicate, feeAmountNgn };
}

function emptyFeeSummary(source: PlatformFeeSummary["source"] = "unavailable"): PlatformFeeSummary {
  return {
    totalFeeNgn: 0,
    totalTransactions: 0,
    todayFeeNgn: 0,
    todayTransactions: 0,
    last30dFeeNgn: 0,
    last30dTransactions: 0,
    totalFeeUsdNative: 0,
    byType: {
      withdrawal: 0,
      p2p_transfer: 0,
      ad_payment: 0,
      highlight: 0,
      boost: 0,
    },
    source,
  };
}

/**
 * Fetches Paayh platform fee revenue summary for the Admin Overview using:
 * 1) 30s Redis cache
 * 2) O(1) Postgres `get_admin_platform_fee_summary` RPC
 * 3) Bounded ledger / Redis rollup fallback
 */
export async function getPaayhPlatformFeeSummary(opts?: {
  bypassCache?: boolean;
}): Promise<PlatformFeeSummary> {
  if (!opts?.bypassCache && isRedisReady() && typeof (redisConnection as any).get === "function") {
    try {
      const cached = await redisConnection.get(FEE_SUMMARY_CACHE_KEY);
      if (cached) return JSON.parse(cached) as PlatformFeeSummary;
    } catch {}
  }

  const db = supabaseReadOnly || supabaseAdmin;
  if (typeof db?.rpc === "function") {
    try {
      const { data, error } = await db.rpc("get_admin_platform_fee_summary");
      if (!error && data && typeof data === "object") {
        const d = data as Record<string, any>;
        const resolvedSource =
          typeof d.source === "string" && d.source.trim()
            ? (d.source.trim() as PlatformFeeSummary["source"])
            : "rpc";
        const summary: PlatformFeeSummary = {
          totalFeeNgn: Number(Number(d.totalFeeNgn || 0).toFixed(2)),
          totalTransactions: Math.max(0, Number(d.totalTransactions || 0)),
          todayFeeNgn: Number(Number(d.todayFeeNgn || 0).toFixed(2)),
          todayTransactions: Math.max(0, Number(d.todayTransactions || 0)),
          last30dFeeNgn: Number(Number(d.last30dFeeNgn || 0).toFixed(2)),
          last30dTransactions: Math.max(0, Number(d.last30dTransactions || 0)),
          totalFeeUsdNative: Number(Number(d.totalFeeUsdNative || 0).toFixed(4)),
          byType: {
            withdrawal: Number(Number(d.byType?.withdrawal || 0).toFixed(2)),
            p2p_transfer: Number(Number(d.byType?.p2p_transfer || 0).toFixed(2)),
            ad_payment: Number(Number(d.byType?.ad_payment || 0).toFixed(2)),
            highlight: Number(Number(d.byType?.highlight || 0).toFixed(2)),
            boost: Number(Number(d.byType?.boost || 0).toFixed(2)),
          },
          source: resolvedSource,
        };
        const nonCacheableSource =
          resolvedSource === "window_30d_fallback" ||
          resolvedSource === "unavailable" ||
          resolvedSource === "degraded";
        if (
          !nonCacheableSource &&
          isRedisReady() &&
          typeof (redisConnection as any).set === "function"
        ) {
          await redisConnection
            .set(FEE_SUMMARY_CACHE_KEY, JSON.stringify(summary), "EX", 30)
            .catch(() => {});
        }
        return summary;
      }
    } catch {}
  }

  try {
    const { data: rows, error } = await db
      .from("platform_fee_ledger")
      .select("fee_type, currency, fee_amount_local, fee_amount_ngn, created_at")
      .order("created_at", { ascending: false })
      .limit(2000);

    if (!error && Array.isArray(rows)) {
      const startOfDayIso = new Date(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())
      ).toISOString();
      const thirtyDaysAgoIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const summary = emptyFeeSummary("ledger");

      for (const r of rows) {
        const amtNgn = Number((r as any).fee_amount_ngn || 0);
        const amtLocal = Number((r as any).fee_amount_local || 0);
        const ts = String((r as any).created_at || "");
        const ft = normalizeFeeType((r as any).fee_type);
        summary.totalFeeNgn += amtNgn;
        summary.totalTransactions++;
        if ((r as any).currency === "USD") summary.totalFeeUsdNative += amtLocal;
        if (ts >= startOfDayIso) {
          summary.todayFeeNgn += amtNgn;
          summary.todayTransactions++;
        }
        if (ts >= thirtyDaysAgoIso) {
          summary.last30dFeeNgn += amtNgn;
          summary.last30dTransactions++;
        }
        if (ft in summary.byType) {
          (summary.byType as any)[ft] += amtNgn;
        }
      }
      summary.totalFeeNgn = Number(summary.totalFeeNgn.toFixed(2));
      summary.todayFeeNgn = Number(summary.todayFeeNgn.toFixed(2));
      summary.last30dFeeNgn = Number(summary.last30dFeeNgn.toFixed(2));
      summary.totalFeeUsdNative = Number(summary.totalFeeUsdNative.toFixed(4));
      summary.byType.withdrawal = Number(summary.byType.withdrawal.toFixed(2));
      summary.byType.p2p_transfer = Number(summary.byType.p2p_transfer.toFixed(2));
      summary.byType.ad_payment = Number(summary.byType.ad_payment.toFixed(2));
      summary.byType.highlight = Number(summary.byType.highlight.toFixed(2));
      summary.byType.boost = Number(summary.byType.boost.toFixed(2));
      return summary;
    }
  } catch {}

  if (isRedisReady() && typeof (redisConnection as any).get === "function") {
    try {
      const dayKey = `platform_fee:day_ngn:${new Date().toISOString().slice(0, 10)}`;
      const [totalRaw, countRaw, dayRaw] = await Promise.all([
        redisConnection.get(FEE_TOTAL_KEY),
        redisConnection.get(FEE_TX_COUNT_KEY),
        redisConnection.get(dayKey),
      ]);
      const summary = emptyFeeSummary("redis");
      summary.totalFeeNgn = Number(Number(totalRaw || 0).toFixed(2));
      summary.totalTransactions = Math.max(0, Number(countRaw || 0));
      summary.todayFeeNgn = Number(Number(dayRaw || 0).toFixed(2));
      return summary;
    } catch {}
  }

  return emptyFeeSummary("unavailable");
}
