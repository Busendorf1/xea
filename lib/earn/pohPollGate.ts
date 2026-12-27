import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { l1AdDetailsCache } from "@/lib/feed/feedCaches";
import { getUserPollVoteOption, normalizePollOptionsArray } from "@/lib/feed/pollVoteCache";
import { EarnSecurityCheckResult } from "./pohTokenBurn";

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "").trim();
  return code === "42703";
}

function buildPollCheckUnavailableResult(
  resolvedAdDetail: Record<string, any> | null,
  verifiedViewDurationMs: number
): {
  resolvedAdDetail: Record<string, any> | null;
  errorResult: EarnSecurityCheckResult;
} {
  return {
    resolvedAdDetail,
    errorResult: {
      errorResponse: NextResponse.json(
        {
          success: false,
          code: "POLL_CHECK_UNAVAILABLE",
          error: "Unable to verify poll requirement right now. Please try again.",
        },
        { status: 503 }
      ),
      verifiedViewDurationMs,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
    },
  };
}

/**
 * Server-Side Poll Gate: Before burning earn_token / attention_pace, ensure viewer voted if ad has a poll.
 * Fails open STRICTLY on Postgres undefined_column (`42703`) — all other DB/timeout/unexpected errors fail closed (503).
 */
export async function enforceEarnPollGate(params: {
  adId: string;
  emailKey: string;
  resolvedAdDetail: Record<string, any> | null;
  verifiedViewDurationMs: number;
  rapidClickLockKey?: string;
}): Promise<{
  resolvedAdDetail: Record<string, any> | null;
  errorResult?: EarnSecurityCheckResult;
}> {
  let resolvedAdDetail = params.resolvedAdDetail;
  const { adId, emailKey, verifiedViewDurationMs, rapidClickLockKey } = params;

  try {
    let pollOptions: string[] | null = null;
    if (resolvedAdDetail && "poll_options" in resolvedAdDetail) {
      pollOptions = normalizePollOptionsArray(resolvedAdDetail.poll_options);
    } else {
      const l1Detail = l1AdDetailsCache.get(adId);
      if (l1Detail?.ad && "poll_options" in (l1Detail.ad as any)) {
        resolvedAdDetail = l1Detail.ad as Record<string, any>;
        pollOptions = normalizePollOptionsArray((l1Detail.ad as any).poll_options);
      }
    }
    if (pollOptions === null && isRedisReady()) {
      const cachedRaw = await redisConnection.get(`ad:detail:${adId}`).catch(() => null);
      if (cachedRaw) {
        try {
          const parsed = JSON.parse(cachedRaw);
          if (parsed && typeof parsed === "object") {
            resolvedAdDetail = parsed;
            if ("poll_options" in parsed) {
              pollOptions = normalizePollOptionsArray(parsed.poll_options);
            }
          }
        } catch {}
      }
    }
    if (pollOptions === null && typeof (supabaseAdmin as any)?.from === "function") {
      const adTable = (supabaseAdmin as any).from("addsactive");
      if (adTable && typeof adTable.select === "function") {
        const sel = adTable.select("id, poll_options");
        if (sel && typeof sel.eq === "function") {
          const eqRes = sel.eq("id", adId);
          const { data: pollRow, error: pollErr } =
            eqRes && typeof eqRes.maybeSingle === "function"
              ? await eqRes.maybeSingle()
              : { data: null, error: null };
          if (pollErr) {
            if (isMissingColumnError(pollErr)) {
              // Strictly fail open only when DB schema does not yet have poll_options column (42703)
              return { resolvedAdDetail };
            }
            if (rapidClickLockKey && isRedisReady()) {
              await redisConnection.del(rapidClickLockKey).catch(() => {});
            }
            console.warn("⚠️ pohPollGate DB error (failing closed):", {
              adId,
              code: (pollErr as { code?: unknown })?.code,
              message: (pollErr as { message?: unknown })?.message,
            });
            return buildPollCheckUnavailableResult(resolvedAdDetail, verifiedViewDurationMs);
          }
          if (pollRow) {
            pollOptions = normalizePollOptionsArray(pollRow.poll_options);
          }
        }
      }
    }

    if (pollOptions && pollOptions.length >= 2) {
      const votedOption = await getUserPollVoteOption(supabaseAdmin, adId, emailKey);
      if (votedOption === null) {
        if (rapidClickLockKey && isRedisReady()) {
          await redisConnection.del(rapidClickLockKey).catch(() => {});
        }
        return {
          resolvedAdDetail,
          errorResult: {
            errorResponse: NextResponse.json(
              {
                success: false,
                code: "POLL_REQUIRED",
                error: "Vote to earn",
              },
              { status: 400 }
            ),
            verifiedViewDurationMs,
            bonusSeconds: 0,
            attentionSharePercent: 0.492,
          },
        };
      }
    }
  } catch (err) {
    if (isMissingColumnError(err)) {
      // Strictly fail open only on Postgres missing-column error code 42703
      return { resolvedAdDetail };
    }
    if (rapidClickLockKey && isRedisReady()) {
      await redisConnection.del(rapidClickLockKey).catch(() => {});
    }
    console.warn("⚠️ pohPollGate unexpected exception (failing closed):", {
      adId,
      error: err instanceof Error ? err.message : String(err),
    });
    return buildPollCheckUnavailableResult(resolvedAdDetail, verifiedViewDurationMs);
  }

  return { resolvedAdDetail };
}
