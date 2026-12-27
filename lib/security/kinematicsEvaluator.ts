/**
 * High-Scale O(1) Kinematic Motor Evaluation Engine.
 * 
 * Analyzes high-frequency touch and pointer trajectory vectors recorded during physical
 * user challenges (swipe, press & hold, tap) to distinguish authentic biological human motor
 * movement from synthetic scripts, macros, and headless browser automation.
 * 
 * Performance:
 * - O(N) where N <= 60 coordinate samples.
 * - In-memory execution < 0.05ms (30-50 microseconds).
 * - Zero database or external network overhead.
 */

export interface KinematicVector {
  x: number;
  y: number;
  t: number; // millisecond timestamp relative to interaction start
  p?: number; // pressure (0.0 to 1.0)
  mode?: "swipe" | "hold" | "tap";
  isTrusted?: boolean;
}

export interface KinematicEvaluationResult {
  isHuman: boolean;
  score: number; // 0 = definitely human, 100 = definitely synthetic/bot
  reasons: string[];
  metrics: {
    durationMs: number;
    sampleCount: number;
    yVariance: number;
    jitterStdDev: number;
    meanVelocityPxMs: number;
    velocityStdDev: number;
  };
}

/**
 * Evaluates a sequence of trajectory vectors with task-aware heuristics.
 *
 * Security invariants:
 * - Client-supplied `isTrusted: true` is NEVER trusted as a bypass or score discount.
 * - Client-supplied `isTrusted: false` is always treated as an immediate reject signal.
 * - Non-finite coordinates/timestamps are rejected immediately.
 * - Trivial synthetic inputs (1-point tap, 2-point hold, 2-point swipe, 0ms pairs) are rejected.
 */
export function evaluateKinematics(
  vectors: KinematicVector[],
  options: { minSamples?: number; minTapSamples?: number; isMobile?: boolean } = {}
): KinematicEvaluationResult {
  const reasons: string[] = [];
  let score = 0;

  // 1. Defensive fallback: Empty or missing trajectories indicate direct API bypass
  if (!vectors || !Array.isArray(vectors) || vectors.length === 0) {
    return {
      isHuman: false,
      score: 100,
      reasons: ["No physical interaction telemetry provided (direct API bypass)"],
      metrics: {
        durationMs: 0,
        sampleCount: 0,
        yVariance: 0,
        jitterStdDev: 0,
        meanVelocityPxMs: 0,
        velocityStdDev: 0,
      },
    };
  }

  const sampleCount = vectors.length;

  // Validate numeric integrity & monotonic timestamps of every sample before computing kinematics
  // (strict typeof === "number" prevents Number(null/""/false) coercing to 0)
  const hasInvalidSample = vectors.some((v, idx) => {
    if (!v || typeof v !== "object") return true;
    if (
      typeof v.x !== "number" ||
      !Number.isFinite(v.x) ||
      typeof v.y !== "number" ||
      !Number.isFinite(v.y) ||
      typeof v.t !== "number" ||
      !Number.isFinite(v.t) ||
      v.t < 0
    ) {
      return true;
    }
    if (v.p !== undefined && (typeof v.p !== "number" || !Number.isFinite(v.p))) {
      return true;
    }
    if (idx > 0 && v.t < vectors[idx - 1].t) {
      return true;
    }
    return false;
  });
  if (hasInvalidSample) {
    return {
      isHuman: false,
      score: 100,
      reasons: ["Malformed kinematic telemetry (non-finite coordinate or timestamp)"],
      metrics: {
        durationMs: 0,
        sampleCount,
        yVariance: 0,
        jitterStdDev: 0,
        meanVelocityPxMs: 0,
        velocityStdDev: 0,
      },
    };
  }

  const startTime = Number(vectors[0].t);
  const endTime = Number(vectors[sampleCount - 1].t);
  const durationMs = Math.max(0, endTime - startTime);

  // Detect interaction mode (default to swipe if > 3 samples, tap otherwise)
  const mode = vectors[0]?.mode || (sampleCount <= 3 ? "tap" : "swipe");

  // Check browser event authenticity: ONLY treat explicit isTrusted === false as a reject signal.
  // Never grant any bypass or score discount for client-supplied isTrusted === true.
  const hasUntrustedEvents = vectors.some((v) => v.isTrusted === false);
  if (hasUntrustedEvents) {
    score += 90;
    reasons.push("Synthetic dispatchEvent detected (isTrusted: false)");
  }

  // Task-specific evaluation
  const xCoordinates = vectors.map((v) => v.x);
  const yCoordinates = vectors.map((v) => v.y);
  const minX = Math.min(...xCoordinates);
  const maxX = Math.max(...xCoordinates);
  const minY = Math.min(...yCoordinates);
  const maxY = Math.max(...yCoordinates);
  const xDelta = maxX - minX;
  const yDelta = maxY - minY;
  const spatialSpread = Math.hypot(xDelta, yDelta);

  const intervals: number[] = [];
  for (let i = 1; i < sampleCount; i++) {
    intervals.push(vectors[i].t - vectors[i - 1].t);
  }
  const intervalCount = intervals.length;
  const minInterval = intervalCount > 0 ? Math.min(...intervals) : 0;
  const maxInterval = intervalCount > 0 ? Math.max(...intervals) : 0;
  const intervalSpread = maxInterval - minInterval;
  const meanInterval =
    intervalCount > 0 ? intervals.reduce((a, b) => a + b, 0) / intervalCount : 0;
  const intervalStdDev =
    intervalCount > 1
      ? Math.sqrt(
          intervals.reduce((acc, val) => acc + Math.pow(val - meanInterval, 2), 0) /
            intervalCount
        )
      : 0;
  const intervalCv = meanInterval > 0 ? intervalStdDev / meanInterval : 0;

  const pressures = vectors.map((v) => (typeof v.p === "number" ? v.p : 0.5));
  const pDelta = pressures.length > 0 ? Math.max(...pressures) - Math.min(...pressures) : 0;
  // Treat tiny sub-0.015 synthetic pressure tweaks (e.g. 0.50 -> 0.51) as effectively flat pressure
  // while preserving genuine touch force variation (typically >= 0.03) and constant-pressure hardware checks.
  const isEffectivelyFlatPressure = pDelta <= 0.015;
  const isMobile = options.isMobile;

  if (mode === "hold") {
    // A. PRESS & HOLD TASK (Requires >= 3 samples and >= 200ms)
    if (durationMs < 200) {
      score += 70;
      reasons.push("Sub-human hold duration (<200ms for hold challenge)");
    } else if (durationMs < 350) {
      score += 25;
      reasons.push("Abnormally brief hold duration (<350ms)");
    }

    if (sampleCount < 3) {
      score += 70;
      reasons.push("Insufficient hold sampling (<3 interval ticks)");
    } else {
      // Combined spatial/temporal/pressure/sample-density checks:
      // Desktop mice and some Android WebViews legitimately report constant pressure (0, 0.5, or 1.0)
      // and stationary coordinates during a real hold, so rely on combined signals including timing jitter
      // CV and sampling density rather than rejecting constant pressure alone.
      const flatHoldIntervalLimit = isMobile === true ? 4 : 2;
      const flatHoldCvLimit = isMobile === true ? 0.03 : 0.02;
      const flatSpatialLimit = isMobile === true ? 2.5 : 2.0;
      if (
        xDelta === 0 &&
        yDelta === 0 &&
        isEffectivelyFlatPressure &&
        (intervalSpread <= flatHoldIntervalLimit || intervalCv < flatHoldCvLimit)
      ) {
        score += 70;
        reasons.push("Zero-entropy flat-line hold telemetry");
      } else if (
        sampleCount <= 6 &&
        isEffectivelyFlatPressure &&
        spatialSpread <= flatSpatialLimit &&
        (intervalSpread <= 20 || intervalCv < 0.05)
      ) {
        score += 70;
        reasons.push("Synthetic low-entropy hold telemetry");
      } else if (durationMs >= 600 && meanInterval > 250) {
        score += 45;
        reasons.push("Sparse hold sampling density (>250ms mean interval)");
        if (spatialSpread <= 2.5 || isEffectivelyFlatPressure) {
          score += 30;
          reasons.push("Low micro-tremor or flat pressure during sparse hold");
        }
      }
    }
  } else if (mode === "tap") {
    // B. TAP TASK (Rejects 1-point synthetic taps regardless of isTrusted;
    //    PoH earn passes minTapSamples: 3, single CTA clicks require >= 2 real samples & duration >= 1ms)
    const minTapSamples = Math.max(2, options.minTapSamples ?? 2);
    if (sampleCount < minTapSamples) {
      score += 70;
      reasons.push(`Insufficient tap interaction telemetry (<${minTapSamples} samples)`);
    }

    if (sampleCount >= 2 && durationMs < 1) {
      score += 70;
      reasons.push("Zero-duration synthetic tap telemetry (<1ms)");
    }

    if (sampleCount >= 3 && durationMs < 90) {
      score += 70;
      reasons.push("Superhuman tap cadence (<90ms total for 3 taps)");
    } else if (sampleCount >= 3 && durationMs < 180) {
      score += 20;
      reasons.push("Rapid tap cadence (<180ms)");
    }
  } else {
    // C. SWIPE TASK (Requires >= 3 samples, >= 40ms duration, and horizontal displacement)
    const minSamples = Math.max(3, options.minSamples ?? 3);
    if (sampleCount < minSamples) {
      score += 70;
      reasons.push(`Insufficient swipe sampling (<${minSamples} samples)`);
    }

    if (durationMs < 40) {
      score += 75;
      reasons.push("Sub-human swipe velocity (<40ms)");
    } else if (durationMs < 80) {
      score += 20;
      reasons.push("Rapid swipe gesture (<80ms)");
    }

    if (xDelta < 12) {
      score += 35;
      reasons.push("Inadequate horizontal swipe displacement (<12px)");
    }
  }

  // 2. Chord Collinearity / Deviation Analysis
  const chordDx = vectors[sampleCount - 1].x - vectors[0].x;
  const chordDy = vectors[sampleCount - 1].y - vectors[0].y;
  const chordLen = Math.hypot(chordDx, chordDy);
  let maxPerpDeviation = 0;
  if (chordLen > 0 && sampleCount >= 3) {
    for (let i = 1; i < sampleCount - 1; i++) {
      const px = vectors[i].x - vectors[0].x;
      const py = vectors[i].y - vectors[0].y;
      const perp = Math.abs(px * chordDy - py * chordDx) / chordLen;
      if (perp > maxPerpDeviation) maxPerpDeviation = perp;
    }
  }

  // 3. Point-to-Point Velocity, Step-Length & Jitter Analysis
  const velocities: number[] = [];
  const stepLengths: number[] = [];
  const jitters: number[] = [];

  for (let i = 1; i < sampleCount; i++) {
    const dt = Math.max(1, vectors[i].t - vectors[i - 1].t);
    const dx = vectors[i].x - vectors[i - 1].x;
    const dy = vectors[i].y - vectors[i - 1].y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    stepLengths.push(distance);
    const v = distance / dt;
    velocities.push(v);

    if (i >= 2) {
      const prevDx = vectors[i - 1].x - vectors[i - 2].x;
      const prevDy = vectors[i - 1].y - vectors[i - 2].y;
      const jitterDelta = Math.abs(dx - prevDx) + Math.abs(dy - prevDy);
      jitters.push(jitterDelta);
    }
  }

  const vCount = velocities.length;
  const meanVelocity = vCount > 0 ? velocities.reduce((a, b) => a + b, 0) / vCount : 0;
  const minVelocity = vCount > 0 ? Math.min(...velocities) : 0;
  const maxVelocity = vCount > 0 ? Math.max(...velocities) : 0;
  const varianceV =
    vCount > 1
      ? velocities.reduce((acc, val) => acc + Math.pow(val - meanVelocity, 2), 0) / vCount
      : 0;
  const velocityStdDev = Math.sqrt(varianceV);
  const velocityCv = meanVelocity > 0 ? velocityStdDev / meanVelocity : 0;

  const sCount = stepLengths.length;
  const meanStep = sCount > 0 ? stepLengths.reduce((a, b) => a + b, 0) / sCount : 0;
  const stepStdDev =
    sCount > 1
      ? Math.sqrt(
          stepLengths.reduce((acc, val) => acc + Math.pow(val - meanStep, 2), 0) / sCount
        )
      : 0;
  const stepCv = meanStep > 0 ? stepStdDev / meanStep : 0;

  const jCount = jitters.length;
  const meanJitter = jCount > 0 ? jitters.reduce((a, b) => a + b, 0) / jCount : 0;
  const varianceJ =
    jCount > 1
      ? jitters.reduce((acc, val) => acc + Math.pow(val - meanJitter, 2), 0) / jCount
      : 0;
  const jitterStdDev = Math.sqrt(varianceJ);

  // 4. Synthetic Trajectory & Macro Cadence Entropy Checks
  if (mode === "swipe" && sampleCount >= 3) {
    const swipeYFlatLimit = isMobile === true ? 3.0 : 2.5;
    const isNearLinearPath = maxPerpDeviation <= 1.5 && yDelta <= swipeYFlatLimit;
    const isCollinearDiagonal = maxPerpDeviation <= 0.75 && isEffectivelyFlatPressure;

    if (durationMs >= 600 && meanInterval > 250) {
      score += 45;
      reasons.push("Sparse swipe sampling density relative to duration");
      if (maxPerpDeviation <= 2.5 || isEffectivelyFlatPressure) {
        score += 30;
        reasons.push("Collinear or flat-pressure sparse swipe");
      }
    }

    if (sampleCount >= 4) {
      // Perfectly linear horizontal, near-linear (1-2px y offset), collinear diagonal,
      // or equal-spatial-step macro with synthetic timer jitter
      if (
        (yDelta === 0 && velocityStdDev < 0.005 && jitterStdDev < 0.01) ||
        ((isNearLinearPath || isCollinearDiagonal) &&
          ((velocityCv < 0.04 && intervalCv < 0.04) ||
            (isEffectivelyFlatPressure && stepCv < 0.05)))
      ) {
        score += 70;
        reasons.push("Zero-entropy linear interpolated swipe macro");
      }
    } else if (sampleCount === 3) {
      // 3-point synthetic linear swipe or instant teleport jump
      if (
        (isNearLinearPath || isCollinearDiagonal) &&
        isEffectivelyFlatPressure &&
        (velocityCv < 0.05 || stepCv < 0.05) &&
        intervalSpread <= 12
      ) {
        score += 70;
        reasons.push("Synthetic 3-point linear swipe macro");
      } else if (
        isEffectivelyFlatPressure &&
        maxPerpDeviation <= 3.0 &&
        ((minInterval <= 5 && maxInterval >= 50) ||
          (minVelocity > 0 && maxVelocity / minVelocity >= 15))
      ) {
        score += 70;
        reasons.push("Synthetic 3-point teleport swipe");
      }
    }
  } else if (mode === "tap" && sampleCount >= 3) {
    const tapSpatialLimit = isMobile === true ? 3.0 : 2.5;
    // Fixed/near-fixed coordinate, uniform-cadence, flat-pressure macro tapper
    // (stationary desktop clickers with natural human timing variance still pass cleanly)
    if (
      spatialSpread <= tapSpatialLimit &&
      isEffectivelyFlatPressure &&
      (intervalSpread <= 15 || intervalCv < 0.05)
    ) {
      score += 70;
      reasons.push("Zero-entropy fixed-interval tap macro");
    }
  }

  // Bound score between 0 and 100
  const finalScore = Math.min(100, Math.max(0, score));
  // Score < 65 indicates verified human interaction
  const isHuman = finalScore < 65;

  return {
    isHuman,
    score: finalScore,
    reasons,
    metrics: {
      durationMs,
      sampleCount,
      yVariance: Math.round(yDelta * 100) / 100,
      jitterStdDev: Math.round(jitterStdDev * 1000) / 1000,
      meanVelocityPxMs: Math.round(meanVelocity * 1000) / 1000,
      velocityStdDev: Math.round(velocityStdDev * 1000) / 1000,
    },
  };
}
