import crypto from "crypto";
import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { env } from "@/lib/env";
import { getEarnTokenCandidateSecrets, getEarnTokenSecret, verifyHmacSignature } from "../targetingEngine";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import {
  burnEarnTokensAndPace,
  EarnSecurityCheckInput,
  EarnSecurityCheckResult,
} from "./pohTokenBurn";

export interface HmacAndDwellOutcome {
  earlyReturn?: EarnSecurityCheckResult;
  verifiedViewDurationMs: number;
  progressAlreadyCounted?: boolean;
  mutualOnlyProgress?: boolean;
  progressBurnedWithoutViewTelemetry?: boolean;
}

/**
 * Verifies cryptographic HMAC impression token, per-card viewToken (for earn),
 * session expiry windows, minimum 18s dwell (for 20s mandatory countdown), and pre-PoH burn/pacing checks.
 */
export async function verifyEarnHmacAndDwell(
  input: EarnSecurityCheckInput,
  resolvedAdDetail: Record<string, any> | null
): Promise<HmacAndDwellOutcome> {
  const {
    adId,
    type,
    emailKey,
    rawEmail,
    userId,
    resolveLegacyUserId,
    token,
    servedAt,
    viewToken,
    viewStartedAt,
    rapidClickLockKey,
    deferTokenBurn,
  } = input;

  const candidateKeys = getEarnTokenCandidateSecrets();
  const secretKey = getEarnTokenSecret() || candidateKeys[0] || "";
  if (!secretKey || candidateKeys.length === 0) {
    console.error("❌ CRITICAL: Earn token secret is not configured in production for /api/earn.");
    return {
      verifiedViewDurationMs: 0,
      earlyReturn: {
        errorResponse: NextResponse.json({ error: "Server configuration error" }, { status: 500 }),
        verifiedViewDurationMs: 0,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
      },
    };
  }

  const now = Date.now();
  let verifiedViewDurationMs = 0;

  // 1. Cryptographic HMAC token & dwell verification (MANDATORY for BOTH "earn" and "mutual" — C-16)
  if (!token || !servedAt) {
    return {
      verifiedViewDurationMs: 0,
      earlyReturn: {
        errorResponse: NextResponse.json(
          { error: "Verification token and timestamp required to claim reward." },
          { status: 403 }
        ),
        verifiedViewDurationMs: 0,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
      },
    };
  }

  let resolvedLegacyUserId: string | undefined = userId;
  const getLegacyUserId = async (): Promise<string | undefined> => {
    if (resolvedLegacyUserId !== undefined) return resolvedLegacyUserId;
    if (!resolveLegacyUserId) return undefined;
    try {
      resolvedLegacyUserId = (await resolveLegacyUserId()) || undefined;
    } catch {
      resolvedLegacyUserId = undefined;
    }
    return resolvedLegacyUserId;
  };

  const primaryPayloads = [
    `${adId}:${emailKey}:${servedAt}`,
    `${adId}:${rawEmail.trim()}:${servedAt}`,
  ];
  if (resolvedLegacyUserId && resolvedLegacyUserId !== emailKey && resolvedLegacyUserId !== rawEmail.trim()) {
    primaryPayloads.unshift(`${adId}:${resolvedLegacyUserId}:${servedAt}`);
  }
  let isValidToken = verifyHmacSignature(primaryPayloads, String(token), candidateKeys);

  if (!isValidToken && resolvedLegacyUserId === undefined && resolveLegacyUserId) {
    const legacyId = await getLegacyUserId();
    if (legacyId && legacyId !== emailKey && legacyId !== rawEmail.trim()) {
      isValidToken = verifyHmacSignature([`${adId}:${legacyId}:${servedAt}`], String(token), candidateKeys);
    }
  }

  if (!isValidToken) {
    console.warn("🚨 Potential ad fraud: HMAC Token mismatch in /api/earn for user:", emailKey, "Ad:", adId);
    await recordFraudIntercepted(adId, 1).catch(() => {});
    import("../security/securitySignals")
      .then((m) =>
        m.recordSecuritySignal("poh_fraud_spoofing", {
          email: emailKey,
          path: "/api/earn",
          detail: `invalid ad token ad=${adId}`,
        })
      )
      .catch(() => {});
    return {
      verifiedViewDurationMs: 0,
      earlyReturn: {
        errorResponse: NextResponse.json(
          { error: "Cryptographic token verification failed. Reward rejected." },
          { status: 403 }
        ),
        verifiedViewDurationMs: 0,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
      },
    };
  }

  const parsedServedAt = parseInt(String(servedAt), 10);
  const batchDuration = now - parsedServedAt;
  if (isNaN(parsedServedAt) || parsedServedAt > now + 60000 || batchDuration > 7_200_000) {
    return {
      verifiedViewDurationMs: 0,
      earlyReturn: {
        errorResponse: NextResponse.json(
          { error: "Ad session expired (Max 2h). Please refresh feed.", code: "TOKEN_EXPIRED" },
          { status: 400 }
        ),
        verifiedViewDurationMs: 0,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
      },
    };
  }

  if (type === "earn") {
    // Strictly require a per-card viewport-entry HMAC token so batch wait time cannot unlock subsequent ads
    if (!viewToken || viewStartedAt === undefined || viewStartedAt === null) {
      return {
        verifiedViewDurationMs: 0,
        earlyReturn: {
          errorResponse: NextResponse.json(
            {
              error: "Per-card view verification required. Please view the ad completely before claiming.",
              code: "VIEW_START_REQUIRED",
            },
            { status: 403 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
        },
      };
    }

    const viewPayloads = [
      `view:${adId}:${emailKey}:${viewStartedAt}:${servedAt}`,
      `view:${adId}:${rawEmail.trim()}:${viewStartedAt}:${servedAt}`,
    ];
    if (resolvedLegacyUserId && resolvedLegacyUserId !== emailKey && resolvedLegacyUserId !== rawEmail.trim()) {
      viewPayloads.splice(1, 0, `view:${adId}:${resolvedLegacyUserId}:${viewStartedAt}:${servedAt}`);
    }
    let isValidViewToken = verifyHmacSignature(viewPayloads, String(viewToken), candidateKeys);
    if (!isValidViewToken && resolvedLegacyUserId === undefined && resolveLegacyUserId) {
      const legacyId = await getLegacyUserId();
      if (legacyId && legacyId !== emailKey && legacyId !== rawEmail.trim()) {
        isValidViewToken = verifyHmacSignature(
          [`view:${adId}:${legacyId}:${viewStartedAt}:${servedAt}`],
          String(viewToken),
          candidateKeys
        );
      }
    }
    if (!isValidViewToken) {
      console.warn("🚨 Invalid viewToken HMAC in /api/earn for user:", emailKey, "Ad:", adId);
      await recordFraudIntercepted(adId, 1).catch(() => {});
      import("../security/securitySignals")
        .then((m) =>
          m.recordSecuritySignal("poh_fraud_spoofing", {
            email: emailKey,
            path: "/api/earn",
            detail: `invalid viewToken ad=${adId}`,
          })
        )
        .catch(() => {});
      return {
        verifiedViewDurationMs: 0,
        earlyReturn: {
          errorResponse: NextResponse.json(
            { error: "Per-card cryptographic view verification failed. Reward rejected." },
            { status: 403 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
        },
      };
    }

    const parsedViewStartedAt = Number.parseInt(String(viewStartedAt), 10);
    if (
      !Number.isFinite(parsedViewStartedAt) ||
      parsedViewStartedAt > now + 15000 ||
      parsedViewStartedAt < parsedServedAt - 15000
    ) {
      return {
        verifiedViewDurationMs: 0,
        earlyReturn: {
          errorResponse: NextResponse.json(
            { error: "Invalid card view timestamp. Please refresh feed." },
            { status: 400 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
        },
      };
    }

    if (now - parsedViewStartedAt > 7_200_000) {
      return {
        verifiedViewDurationMs: 0,
        earlyReturn: {
          errorResponse: NextResponse.json(
            { error: "Ad view session expired (Max 2h). Please refresh feed.", code: "TOKEN_EXPIRED" },
            { status: 400 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
        },
      };
    }

    // Unified full 64-hex SHA-256 burn keys (parity with Edge earn-payout/tokenAndArchive.ts)
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
    const tokenBurnKey = `used:feed_token:${tokenHash}`;
    const legacyBurnKey = `used:earn_token:${tokenHash}`;
    const progressBurnKey = `used:feed_progress:${tokenHash}`;
    const progressNonViewKey = `used:feed_progress_nonview:${tokenHash}`;
    const progressMutualKey = `used:feed_progress_mutual:${tokenHash}`;
    const progressPaidKey = `used:feed_progress_paid:${tokenHash}`;

    // Pre-PoH RTT 1: Fetch last_earn_at + token burn checks (+ progress burn flags) in a single Redis pipeline
    let lastEarnAtMs = 0;
    let alreadyBurned = 0;
    let alreadyBurnedLegacy = 0;
    let progressAlreadyCounted = false;
    let progressBurnedWithoutViewTelemetry = false;
    let progressFromMutual = false;
    let progressPaidClaimed = false;
    if (isRedisReady()) {
      try {
        if (typeof (redisConnection as any).pipeline === "function") {
          const prePipe = redisConnection.pipeline();
          prePipe.get(`user:last_earn_at:${emailKey}`);
          prePipe.exists(tokenBurnKey);
          prePipe.exists(legacyBurnKey);
          prePipe.exists(progressBurnKey);
          prePipe.exists(progressNonViewKey);
          prePipe.exists(progressMutualKey);
          prePipe.exists(progressPaidKey);
          const preRes = await prePipe.exec().catch(() => null);
          if (Array.isArray(preRes)) {
            const lastEarnRaw = preRes[0]?.[1] as string | null | undefined;
            const parsedLastEarn = lastEarnRaw ? Number.parseInt(lastEarnRaw, 10) : NaN;
            if (Number.isFinite(parsedLastEarn) && parsedLastEarn > 0 && parsedLastEarn <= now) {
              lastEarnAtMs = parsedLastEarn;
            }
            alreadyBurned = Number(preRes[1]?.[1] || 0);
            alreadyBurnedLegacy = Number(preRes[2]?.[1] || 0);
            progressAlreadyCounted = Boolean(Number(preRes[3]?.[1] || 0));
            progressBurnedWithoutViewTelemetry =
              preRes.length >= 5 && !preRes[4]?.[0] ? Boolean(Number(preRes[4]?.[1] || 0)) : false;
            progressFromMutual =
              preRes.length >= 6 && !preRes[5]?.[0] ? Boolean(Number(preRes[5]?.[1] || 0)) : false;
            progressPaidClaimed =
              preRes.length >= 7 && !preRes[6]?.[0] ? Boolean(Number(preRes[6]?.[1] || 0)) : false;
          }
        } else {
          const [lastEarnRaw, b1, b2, bProg, bNonView, bMutual, bPaid] = await Promise.all([
            redisConnection.get(`user:last_earn_at:${emailKey}`).catch(() => null),
            redisConnection.exists(tokenBurnKey).catch(() => 0),
            redisConnection.exists(legacyBurnKey).catch(() => 0),
            redisConnection.exists(progressBurnKey).catch(() => 0),
            redisConnection.exists(progressNonViewKey).catch(() => 0),
            redisConnection.exists(progressMutualKey).catch(() => 0),
            redisConnection.exists(progressPaidKey).catch(() => 0),
          ]);
          const parsedLastEarn = lastEarnRaw ? Number.parseInt(lastEarnRaw, 10) : NaN;
          if (Number.isFinite(parsedLastEarn) && parsedLastEarn > 0 && parsedLastEarn <= now) {
            lastEarnAtMs = parsedLastEarn;
          }
          alreadyBurned = Number(b1 || 0);
          alreadyBurnedLegacy = Number(b2 || 0);
          progressAlreadyCounted = Boolean(Number(bProg || 0));
          progressBurnedWithoutViewTelemetry = Boolean(Number(bNonView || 0));
          progressFromMutual = Boolean(Number(bMutual || 0));
          progressPaidClaimed = Boolean(Number(bPaid || 0));
        }
      } catch {}
    }
    const mutualOnlyProgress = Boolean(progressAlreadyCounted && progressFromMutual && !progressPaidClaimed);

    const effectiveStartMs = Math.max(parsedViewStartedAt, lastEarnAtMs);
    verifiedViewDurationMs = Math.max(0, now - effectiveStartMs);

    if (verifiedViewDurationMs < 18000) {
      return {
        verifiedViewDurationMs,
        earlyReturn: {
          errorResponse: NextResponse.json(
            {
              error: "Minimum attention duration not met. Please view the ad completely before claiming.",
              code: "DWELL_TOO_SHORT",
            },
            { status: 400 }
          ),
          verifiedViewDurationMs,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
        },
      };
    }

    if (alreadyBurned || alreadyBurnedLegacy) {
      return {
        verifiedViewDurationMs,
        progressAlreadyCounted,
        earlyReturn: {
          errorResponse: NextResponse.json(
            { error: "This verification token has already been used. Please refresh your feed.", code: "TOKEN_REPLAYED" },
            { status: 409 }
          ),
          verifiedViewDurationMs,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
          progressAlreadyCounted,
        },
      };
    }
    return {
      verifiedViewDurationMs,
      progressAlreadyCounted,
      mutualOnlyProgress,
      progressBurnedWithoutViewTelemetry:
        (progressAlreadyCounted && progressBurnedWithoutViewTelemetry) || mutualOnlyProgress,
    };
  } else {
    // Mutual requires brief dwell + dedicated mutual token burn & pace lock (never blocked by prior Seen/Earn)
    verifiedViewDurationMs = isNaN(batchDuration) ? 0 : batchDuration;
    if (verifiedViewDurationMs < 1000) {
      return {
        verifiedViewDurationMs,
        earlyReturn: {
          errorResponse: NextResponse.json(
            {
              error: "Minimum attention duration not met. Please view the ad completely before claiming.",
              code: "DWELL_TOO_SHORT",
            },
            { status: 400 }
          ),
          verifiedViewDurationMs,
          bonusSeconds: 0,
          attentionSharePercent: 0.492,
        },
      };
    }
    if (isRedisReady()) {
      const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
      const mutualTokenKey = `used:mutual_token:${tokenHash}`;
      const progressBurnKey = `used:feed_progress:${tokenHash}`;
      if (deferTokenBurn) {
        let alreadyUsed = 0;
        let progressAlreadyCounted = false;
        try {
          if (typeof (redisConnection as any).pipeline === "function") {
            const mPipe = redisConnection.pipeline();
            mPipe.exists(mutualTokenKey);
            mPipe.exists(progressBurnKey);
            const mRes = await mPipe.exec().catch(() => null);
            if (Array.isArray(mRes)) {
              alreadyUsed = Number(mRes[0]?.[1] || 0);
              progressAlreadyCounted = Boolean(Number(mRes[1]?.[1] || 0));
            }
          } else {
            const [usedRaw, progRaw] = await Promise.all([
              redisConnection.exists(mutualTokenKey).catch(() => 0),
              redisConnection.exists(progressBurnKey).catch(() => 0),
            ]);
            alreadyUsed = Number(usedRaw || 0);
            progressAlreadyCounted = Boolean(Number(progRaw || 0));
          }
        } catch {}

        if (alreadyUsed) {
          return {
            verifiedViewDurationMs,
            progressAlreadyCounted,
            earlyReturn: {
              errorResponse: NextResponse.json(
                { error: "This verification token has already been used. Please refresh your feed.", code: "TOKEN_REPLAYED" },
                { status: 409 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.492,
              progressAlreadyCounted,
            },
          };
        }
        return {
          verifiedViewDurationMs,
          progressAlreadyCounted,
          earlyReturn: {
            verifiedViewDurationMs,
            bonusSeconds: 0,
            attentionSharePercent: 0.492,
            adDetail: resolvedAdDetail,
            progressAlreadyCounted,
            burnContext: {
              type: "mutual",
              adId,
              emailKey,
              tokenHash,
              telemetryReplayKey: "",
              rapidClickLockKey,
              verifiedViewDurationMs,
            },
          },
        };
      }

      const burnCtx = {
        type: "mutual" as const,
        adId,
        emailKey,
        tokenHash,
        telemetryReplayKey: "",
        rapidClickLockKey,
        verifiedViewDurationMs,
        progWasNew: undefined as boolean | undefined,
      };
      const burnError = await burnEarnTokensAndPace(burnCtx);
      const progressAlreadyCounted = burnCtx.progWasNew === false;
      if (burnError) {
        return {
          verifiedViewDurationMs,
          progressAlreadyCounted,
          earlyReturn: {
            errorResponse: burnError,
            verifiedViewDurationMs,
            bonusSeconds: 0,
            attentionSharePercent: 0.492,
            progressAlreadyCounted,
          },
        };
      }
      return {
        verifiedViewDurationMs,
        progressAlreadyCounted,
      };
    }
  }

  return { verifiedViewDurationMs };
}
