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
 * Builds a normalized full-trajectory fingerprint for PoH telemetry replay detection.
 *
 * Includes:
 * - Campaign scope (`adId`), mode, exact original sample count, quantized total duration
 * - For multi-point gestures (`n >= 3`: hold/swipe/3-tap): translation-invariant relative
 *   shape (no origin bucket, so `+33px` or any uniform origin shift still collides as a replay),
 *   tight 4px relative spatial/bounding-box buckets, and phase-normalized timing (with 100ms
 *   duration bucketing) so `+26ms` global shifts and small duration stretches collide while
 *   shape modifications produce a distinct hash.
 * - For 2-sample CTA clicks (`n <= 2`): preserves 32px origin bucket and 8px/25ms buckets so
 *   clicking two distinct CTA buttons on the same ad never falsely collides.
 */
export function buildNormalizedTelemetrySignature(
  adId: string,
  vectors: ReadonlyArray<Record<string, unknown> | any>
): string {
  const safePoints = vectors.map((raw) => {
    const pt = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      x: Number.isFinite(Number(pt.x)) ? Number(pt.x) : 0,
      y: Number.isFinite(Number(pt.y)) ? Number(pt.y) : 0,
      t: Number.isFinite(Number(pt.t)) ? Number(pt.t) : 0,
      p: Number.isFinite(Number(pt.p)) ? Number(pt.p) : 0.5,
      mode: typeof pt.mode === "string" ? pt.mode : "",
    };
  });

  const totalLen = safePoints.length;
  if (totalLen === 0) return `${String(adId)}::empty`;

  const maxFingerprintPoints = 64;
  let sampled = safePoints;
  if (totalLen > maxFingerprintPoints) {
    sampled = [];
    for (let i = 0; i < maxFingerprintPoints; i++) {
      const idx = Math.round((i * (totalLen - 1)) / (maxFingerprintPoints - 1));
      sampled.push(safePoints[idx]);
    }
  }

  const first = safePoints[0];
  const last = safePoints[totalLen - 1];
  const mode = first.mode || (totalLen <= 3 ? "tap" : "swipe");
  const durationMs = Math.max(0, last.t - first.t);

  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (let i = 1; i < totalLen; i++) {
    const pt = safePoints[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  if (totalLen <= 2) {
    const originBucket = `${Math.round(first.x / 32)},${Math.round(first.y / 32)}`;
    const boundsBucket = `${Math.round((maxX - minX) / 8)},${Math.round((maxY - minY) / 8)}`;
    const durationBucket = Math.round(durationMs / 25);
    const encodedPoints = sampled
      .map(
        (pt) =>
          `${Math.round((pt.x - first.x) / 8)},${Math.round((pt.y - first.y) / 8)},${Math.round(pt.p * 10)},${Math.round(Math.max(0, pt.t - first.t) / 25)}`
      )
      .join("|");
    return `${String(adId)}::${mode}::n=${totalLen}::d=${durationBucket}::o=${originBucket}::b=${boundsBucket}::${encodedPoints}`;
  }

  const boundsBucket = `${Math.round((maxX - minX) / 4)},${Math.round((maxY - minY) / 4)}`;
  const durationBucket = Math.round(durationMs / 100);
  const encodedPoints = sampled
    .map((pt) => {
      const relT = Math.max(0, pt.t - first.t);
      const timeBin = durationMs > 0 ? Math.round((relT / durationMs) * 10) : 0;
      return `${Math.round((pt.x - first.x) / 4)},${Math.round((pt.y - first.y) / 4)},${Math.round(pt.p * 10)},${timeBin}`;
    })
    .join("|");

  return `${String(adId)}::${mode}::n=${totalLen}::d=${durationBucket}::b=${boundsBucket}::${encodedPoints}`;
}

/**
 * Builds a translation- and timing-invariant coarse relative-trajectory shape signature
 * for multi-point gestures (`n >= 3`).
 *
 * Eliminates boundary-straddling `+26ms` duration stretches (e.g. `1945ms -> 1971ms`,
 * `149ms -> 175ms`), arbitrary global time shifts, and uniform `+33px` origin shifts that
 * could otherwise evade discrete duration/time-bin quantization in the fine signature.
 * Returns `""` for `n <= 2` so distinct 2-sample CTA button clicks on the same ad never collide.
 */
export function buildCoarseTelemetrySignature(
  adId: string,
  vectors: ReadonlyArray<Record<string, unknown> | any>
): string {
  const safePoints = vectors.map((raw) => {
    const pt = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      x: Number.isFinite(Number(pt.x)) ? Number(pt.x) : 0,
      y: Number.isFinite(Number(pt.y)) ? Number(pt.y) : 0,
      p: Number.isFinite(Number(pt.p)) ? Number(pt.p) : 0.5,
      mode: typeof pt.mode === "string" ? pt.mode : "",
    };
  });

  const totalLen = safePoints.length;
  if (totalLen <= 2) return "";

  const maxFingerprintPoints = 64;
  let sampled = safePoints;
  if (totalLen > maxFingerprintPoints) {
    sampled = [];
    for (let i = 0; i < maxFingerprintPoints; i++) {
      const idx = Math.round((i * (totalLen - 1)) / (maxFingerprintPoints - 1));
      sampled.push(safePoints[idx]);
    }
  }

  const first = safePoints[0];
  const mode = first.mode || (totalLen <= 3 ? "tap" : "swipe");
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (let i = 1; i < totalLen; i++) {
    const pt = safePoints[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const boundsBucket = `${Math.round((maxX - minX) / 4)},${Math.round((maxY - minY) / 4)}`;
  const encodedShape = sampled
    .map(
      (pt) =>
        `${Math.round((pt.x - first.x) / 4)},${Math.round((pt.y - first.y) / 4)},${Math.round(pt.p * 10)}`
    )
    .join("|");

  return `${String(adId)}::${mode}::c1::n=${totalLen}::b=${boundsBucket}::${encodedShape}`;
}

/**
 * Builds a fixed-grid resampled relative trajectory signature for multi-point gestures (`n >= 6`).
 * Omits exact sample count `n` and linearly interpolates onto 8 evenly-spaced normalized stations
 * so dropping ±1 interior sample cannot evade replay detection.
 */
export function buildResampledTelemetrySignature(
  adId: string,
  vectors: ReadonlyArray<Record<string, unknown> | any>
): string {
  const safePoints = vectors.map((raw) => {
    const pt = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      x: Number.isFinite(Number(pt.x)) ? Number(pt.x) : 0,
      y: Number.isFinite(Number(pt.y)) ? Number(pt.y) : 0,
      t: Number.isFinite(Number(pt.t)) ? Number(pt.t) : 0,
      p: Number.isFinite(Number(pt.p)) ? Number(pt.p) : 0.5,
      mode: typeof pt.mode === "string" ? pt.mode : "",
    };
  });

  const totalLen = safePoints.length;
  if (totalLen < 6) return "";

  const first = safePoints[0];
  const last = safePoints[totalLen - 1];
  const mode = first.mode || "swipe";
  const durationMs = Math.max(0, last.t - first.t);
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (let i = 1; i < totalLen; i++) {
    const pt = safePoints[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const stations = 8;
  const encoded: string[] = [];
  for (let s = 0; s < stations; s++) {
    const u = s / (stations - 1);
    const targetT = first.t + u * durationMs;
    let pLo = safePoints[0];
    let pHi = safePoints[totalLen - 1];
    if (durationMs > 0) {
      for (let i = 0; i < totalLen - 1; i++) {
        if (safePoints[i].t <= targetT && safePoints[i + 1].t >= targetT) {
          pLo = safePoints[i];
          pHi = safePoints[i + 1];
          break;
        }
      }
    } else {
      const pos = u * (totalLen - 1);
      pLo = safePoints[Math.floor(pos)];
      pHi = safePoints[Math.min(totalLen - 1, Math.ceil(pos))];
    }
    const spanT = pHi.t - pLo.t;
    const frac = spanT > 0 ? Math.max(0, Math.min(1, (targetT - pLo.t) / spanT)) : 0;
    const x = pLo.x + (pHi.x - pLo.x) * frac;
    const y = pLo.y + (pHi.y - pLo.y) * frac;
    const p = pLo.p + (pHi.p - pLo.p) * frac;
    encoded.push(
      `${Math.round((x - first.x) / 16)},${Math.round((y - first.y) / 16)},${Math.round(p * 4)}`
    );
  }
  const durationBucket = Math.round(durationMs / 150);
  return `${String(adId)}::${mode}::r1::d=${durationBucket}::${encoded.join("|")}`;
}

export function buildTelemetryReplayKeySet(
  emailKey: string,
  adId: string,
  vectors: ReadonlyArray<Record<string, unknown> | any>
): {
  primary: string;
  coarse: string;
  extraKeys: string[];
} {
  if (!Array.isArray(vectors) || vectors.length === 0) {
    return { primary: "", coarse: "", extraKeys: [] };
  }
  const normalizedSig = buildNormalizedTelemetrySignature(adId, vectors);
  const telemetryHash = crypto.createHash("sha256").update(normalizedSig).digest("hex");
  const primary = `used:telemetry:${emailKey}:${telemetryHash}`;

  const extraKeys: string[] = [];
  let coarse = "";
  const isMultiPoint = vectors.length >= 3;
  if (isMultiPoint) {
    // Cross-account replay guard for multi-point gestures (timing + shape bound so distinct
    // desktop stationary holds never collide while exact/shifted cross-account replays do).
    extraKeys.push(`used:telemetry:global:${telemetryHash}`);

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const raw of vectors) {
      const pt = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const x = Number.isFinite(Number(pt.x)) ? Number(pt.x) : 0;
      const y = Number.isFinite(Number(pt.y)) ? Number(pt.y) : 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const hasSpatialSpread = maxX - minX >= 8 || maxY - minY >= 8;

    const coarseSig = buildCoarseTelemetrySignature(adId, vectors);
    if (coarseSig) {
      const coarseHash = crypto.createHash("sha256").update(coarseSig).digest("hex");
      coarse = `used:telemetry:${emailKey}:${coarseHash}`;
      if (hasSpatialSpread) {
        extraKeys.push(`used:telemetry:global:${coarseHash}`);
      }
    }

    const resampledSig = buildResampledTelemetrySignature(adId, vectors);
    if (resampledSig) {
      const resampledHash = crypto.createHash("sha256").update(resampledSig).digest("hex");
      extraKeys.push(`used:telemetry:${emailKey}:${resampledHash}`);
      if (hasSpatialSpread) {
        extraKeys.push(`used:telemetry:global:${resampledHash}`);
      }
    }
  }

  return {
    primary,
    coarse,
    extraKeys: extraKeys.filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx),
  };
}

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
  const progressAlreadyCounted = Boolean(hmacOutcome.progressAlreadyCounted);
  const mutualOnlyProgress = Boolean(hmacOutcome.mutualOnlyProgress);
  const progressBurnedWithoutViewTelemetry = Boolean(hmacOutcome.progressBurnedWithoutViewTelemetry);

  // 2. Earn-specific PoH kinematics BEFORE burning unified feed_token / attention_pace (C-16)
  if (type === "earn") {
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");

    // Proof of Human: Kinematic Motor Biometrics
    let isKinematicsHuman = true;
    let kinematicScore = 0;
    let kinematicReasons: string[] = [];

    if (Array.isArray(telemetry) && telemetry.length > 0) {
      const { evaluateKinematics } = await import("@/lib/security/kinematicsEvaluator");
      const evalResult = evaluateKinematics(telemetry, { minTapSamples: 3 });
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
    let telemetryReplayCoarseKey = "";
    let telemetryReplayExtraKeys: string[] = [];
    if (Array.isArray(telemetry) && telemetry.length > 0) {
      const keySet = buildTelemetryReplayKeySet(emailKey, adId, telemetry);
      telemetryReplayKey = keySet.primary;
      telemetryReplayCoarseKey = keySet.coarse;
      telemetryReplayExtraKeys = keySet.extraKeys;
    }

    const burnContext: EarnTokenBurnContext = {
      type: "earn",
      adId,
      emailKey,
      tokenHash,
      telemetryReplayKey,
      telemetryReplayCoarseKey,
      telemetryReplayExtraKeys,
      rapidClickLockKey,
      verifiedViewDurationMs,
    };

    if (deferTokenBurn) {
      const allReplayKeys = [
        telemetryReplayKey,
        telemetryReplayCoarseKey,
        ...telemetryReplayExtraKeys,
      ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);
      if (isRedisReady() && allReplayKeys.length > 0) {
        const existsResults = await Promise.all(
          allReplayKeys.map((k) => redisConnection.exists(k).catch(() => 0))
        );
        if (existsResults.some((r) => Boolean(r))) {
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
      const serverMaxBonusSeconds = Math.max(0, Math.floor(verifiedViewDurationMs / 1000) - 20);
      const bonusSeconds = Math.max(0, Math.min(20, Math.floor(clientBonusSeconds), serverMaxBonusSeconds));
      const attentionSharePercent = 0.492 + (bonusSeconds / 20.0) * 0.328;
      return {
        verifiedViewDurationMs,
        bonusSeconds,
        attentionSharePercent,
        adDetail: resolvedAdDetail,
        burnContext,
        progressAlreadyCounted,
        mutualOnlyProgress,
        progressBurnedWithoutViewTelemetry,
      };
    }

    // Post-PoH RTT 2: Telemetry replay check, pacing lock, and atomic token burn in 1 single Redis Lua RTT
    const burnError = await burnEarnTokensAndPace(burnContext);
    if (burnError) {
      return {
        errorResponse: burnError,
        verifiedViewDurationMs,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
        progressAlreadyCounted,
      };
    }
  }

  const clientBonusSeconds =
    typeof bonusSecondsInput === "number" && Number.isFinite(bonusSecondsInput) ? bonusSecondsInput : 0;
  const serverMaxBonusSeconds = Math.max(0, Math.floor(verifiedViewDurationMs / 1000) - 20);
  const bonusSeconds = Math.max(0, Math.min(20, Math.floor(clientBonusSeconds), serverMaxBonusSeconds));
  const attentionSharePercent = 0.492 + (bonusSeconds / 20.0) * 0.328;

  return {
    verifiedViewDurationMs,
    bonusSeconds,
    attentionSharePercent,
    progressAlreadyCounted,
    mutualOnlyProgress,
    progressBurnedWithoutViewTelemetry,
  };
}
