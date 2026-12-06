import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  buildPohFailureResult,
  burnEarnTokensAndPace,
  EarnSecurityCheckInput,
  EarnSecurityCheckResult,
  EarnTokenBurnContext,
} from "./pohTokenBurn";
import { verifyEarnHmacAndDwell } from "./pohHmacChecks";
import { enforceEarnPollGate } from "./pohPollGate";

export type {
  EarnSecurityCheckInput,
  EarnTokenBurnContext,
  EarnSecurityCheckResult,
};
export { burnEarnTokensAndPace };

/**
 * Validates HMAC earn tokens, dwell duration, Proof-of-Human kinematics,
 * telemetry replay protection, and pacing locks.
 *
 * Critically evaluates PoH kinematics and telemetry replay BEFORE burning
 * `used:earn_token` or acquiring `lock:attention_pace`, so legitimate
 * `POH_RETRY` attempts can succeed without hitting a self-inflicted replay
 * or pacing lockout.
 */
export async function validateEarnSecurityAndPoh(
  input: EarnSecurityCheckInput
): Promise<EarnSecurityCheckResult> {
  const {
    adId,
    type,
    emailKey,
    token,
    telemetry,
    bonusSecondsInput,
    rapidClickLockKey,
    adDetail: inputAdDetail,
    deferTokenBurn,
  } = input;
  let resolvedAdDetail: Record<string, any> | null = inputAdDetail ?? null;

  // 1. Cryptographic HMAC token & dwell verification
  const hmacOutcome = await verifyEarnHmacAndDwell(input, resolvedAdDetail);
  if (hmacOutcome.earlyReturn) {
    return hmacOutcome.earlyReturn;
  }
  const verifiedViewDurationMs = hmacOutcome.verifiedViewDurationMs;

  // 2. Earn-specific PoH kinematics BEFORE burning unified feed_token / attention_pace (C-16)
  if (type === "earn") {
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);

    // Proof of Human: Kinematic Motor Biometrics
    let isKinematicsHuman = true;
    let kinematicScore = 0;
    let kinematicReasons: string[] = [];

    if (Array.isArray(telemetry) && telemetry.length > 0) {
      const { evaluateKinematics } = await import("@/lib/security/kinematicsEvaluator");
      const evalResult = evaluateKinematics(telemetry);
      isKinematicsHuman = evalResult.isHuman;
      kinematicScore = evalResult.score;
      kinematicReasons = evalResult.reasons;
    } else {
      isKinematicsHuman = false;
      kinematicScore = 100;
      kinematicReasons = ["No physical interaction telemetry provided (bypassed UI)"];
    }

    if (!isKinematicsHuman) {
      console.warn(
        "🚨 Proof of Human retry check in /api/earn for user:",
        emailKey,
        "Ad:",
        adId,
        "Score:",
        kinematicScore,
        "Reasons:",
        kinematicReasons
      );

      return await buildPohFailureResult({
        adId,
        emailKey,
        reasons: kinematicReasons,
        verifiedViewDurationMs,
        rapidClickLockKey,
      });
    }

    // Server-Side Poll Gate: Before burning earn_token / attention_pace, ensure viewer voted if ad has a poll
    const pollGate = await enforceEarnPollGate({
      adId,
      emailKey,
      resolvedAdDetail,
      verifiedViewDurationMs,
      rapidClickLockKey,
    });
    resolvedAdDetail = pollGate.resolvedAdDetail;
    if (pollGate.errorResult) {
      return pollGate.errorResult;
    }

    let telemetryReplayKey = "";
    if (Array.isArray(telemetry) && telemetry.length > 0) {
      const normalizedSig = `${adId}::${telemetry
        .slice(0, 24)
        .map(
          (pt: any) =>
            `${Math.round(Number(pt.x || 0))},${Math.round(Number(pt.y || 0))},${Math.round(Number(pt.p || 0) * 100)},${Math.round(Number(pt.t || 0) / 10)}`
        )
        .join("|")}`;
      const telemetryHash = crypto.createHash("sha256").update(normalizedSig).digest("hex").slice(0, 24);
      telemetryReplayKey = `used:telemetry:${emailKey}:${telemetryHash}`;
    }

    const burnContext: EarnTokenBurnContext = {
      type: "earn",
      adId,
      emailKey,
      tokenHash,
      telemetryReplayKey,
      rapidClickLockKey,
      verifiedViewDurationMs,
    };

    if (deferTokenBurn) {
      if (isRedisReady() && telemetryReplayKey) {
        const alreadyReplayed = await redisConnection.exists(telemetryReplayKey).catch(() => 0);
        if (alreadyReplayed) {
          return await buildPohFailureResult({
            adId,
            emailKey,
            reasons: ["Synthetic or replayed interaction detected."],
            verifiedViewDurationMs,
            rapidClickLockKey,
          });
        }
      }
      const clientBonusSeconds =
        typeof bonusSecondsInput === "number" && Number.isFinite(bonusSecondsInput) ? bonusSecondsInput : 0;
      const serverMaxBonusSeconds = Math.max(0, Math.floor(verifiedViewDurationMs / 1000) - 16);
      const bonusSeconds = Math.max(0, Math.min(16, clientBonusSeconds, serverMaxBonusSeconds));
      const attentionSharePercent = 0.51 + (bonusSeconds / 16.0) * 0.34;
      return {
        verifiedViewDurationMs,
        bonusSeconds,
        attentionSharePercent,
        adDetail: resolvedAdDetail,
        burnContext,
      };
    }

    // Post-PoH RTT 2: Telemetry replay check, pacing lock, and atomic token burn in 1 single Redis Lua RTT
    const burnError = await burnEarnTokensAndPace(burnContext);
    if (burnError) {
      return {
        errorResponse: burnError,
        verifiedViewDurationMs,
        bonusSeconds: 0,
        attentionSharePercent: 0.51,
      };
    }
  }

  const clientBonusSeconds =
    typeof bonusSecondsInput === "number" && Number.isFinite(bonusSecondsInput) ? bonusSecondsInput : 0;
  const serverMaxBonusSeconds = Math.max(0, Math.floor(verifiedViewDurationMs / 1000) - 16);
  const bonusSeconds = Math.max(0, Math.min(16, clientBonusSeconds, serverMaxBonusSeconds));
  const attentionSharePercent = 0.51 + (bonusSeconds / 16.0) * 0.34;

  return {
    verifiedViewDurationMs,
    bonusSeconds,
    attentionSharePercent,
  };
}
