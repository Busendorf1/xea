export interface KinematicVector {
  type?: string;
  durationMs?: number;
  sampleCount?: number;
  xDelta?: number;
  yDelta?: number;
  velocityVariance?: number;
  jitterEntropy?: number;
  isTrusted?: boolean;
  maxVelocity?: number;
  minVelocity?: number;
  pressureVariance?: number;
  // Raw trajectory point fields (when client sends { x, y, t, p, mode, isTrusted }[])
  x?: number;
  y?: number;
  t?: number;
  p?: number;
  mode?: "swipe" | "hold" | "tap";
}

export interface KinematicsEvaluationResult {
  isHuman: boolean;
  botScore: number;
  reasons: string[];
}

function evaluateRawTrajectoryEdge(
  vectors: KinematicVector[],
  options: { minSamples?: number; minTapSamples?: number; isMobile?: boolean } = {},
): KinematicsEvaluationResult {
  const reasons: string[] = [];
  let botScore = 0;

  const sampleCount = vectors.length;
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
    if (idx > 0 && v.t < Number(vectors[idx - 1].t)) {
      return true;
    }
    return false;
  });
  if (hasInvalidSample) {
    return {
      isHuman: false,
      botScore: 100,
      reasons: ["Malformed kinematic telemetry (non-finite coordinate or timestamp)"],
    };
  }

  const startTime = Number(vectors[0]?.t ?? 0);
  const endTime = Number(vectors[sampleCount - 1]?.t ?? 0);
  const durationMs = Math.max(0, endTime - startTime);
  const mode = vectors[0]?.mode || (sampleCount <= 3 ? "tap" : "swipe");

  // Only treat explicit isTrusted === false as a reject signal; never reward client-supplied isTrusted === true.
  if (vectors.some((v) => v?.isTrusted === false)) {
    botScore += 90;
    reasons.push("Synthetic dispatchEvent detected (isTrusted: false)");
  }

  const xs = vectors.map((v) => Number(v.x ?? 0));
  const ys = vectors.map((v) => Number(v.y ?? 0));
  const xDelta = Math.max(...xs) - Math.min(...xs);
  const yDelta = Math.max(...ys) - Math.min(...ys);
  const spatialSpread = Math.hypot(xDelta, yDelta);

  const intervals: number[] = [];
  for (let i = 1; i < sampleCount; i++) {
    intervals.push(Number(vectors[i].t ?? 0) - Number(vectors[i - 1].t ?? 0));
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
            intervalCount,
        )
      : 0;
  const intervalCv = meanInterval > 0 ? intervalStdDev / meanInterval : 0;

  const pressures = vectors.map((v) => (typeof v.p === "number" ? v.p : 0.5));
  const pDelta = pressures.length > 0 ? Math.max(...pressures) - Math.min(...pressures) : 0;
  const isEffectivelyFlatPressure = pDelta <= 0.015;
  const isMobile = options.isMobile;

  if (mode === "hold") {
    if (durationMs < 200) {
      botScore += 70;
      reasons.push("Sub-human hold duration (<200ms)");
    } else if (durationMs < 350) {
      botScore += 25;
    }
    if (sampleCount < 3) {
      botScore += 70;
      reasons.push("Insufficient hold sampling (<3 ticks)");
    } else {
      const flatHoldIntervalLimit = isMobile === true ? 4 : 2;
      const flatHoldCvLimit = isMobile === true ? 0.03 : 0.02;
      const flatSpatialLimit = isMobile === true ? 2.5 : 2.0;
      if (
        xDelta === 0 &&
        yDelta === 0 &&
        isEffectivelyFlatPressure &&
        (intervalSpread <= flatHoldIntervalLimit || intervalCv < flatHoldCvLimit)
      ) {
        botScore += 70;
        reasons.push("Zero-entropy flat-line hold telemetry");
      } else if (
        sampleCount <= 6 &&
        isEffectivelyFlatPressure &&
        spatialSpread <= flatSpatialLimit &&
        (intervalSpread <= 20 || intervalCv < 0.05)
      ) {
        botScore += 70;
        reasons.push("Synthetic low-entropy hold telemetry");
      } else if (durationMs >= 600 && meanInterval > 250) {
        botScore += 45;
        reasons.push("Sparse hold sampling density (>250ms mean interval)");
        if (spatialSpread <= 2.5 || isEffectivelyFlatPressure) {
          botScore += 30;
          reasons.push("Low micro-tremor or flat pressure during sparse hold");
        }
      }
    }
  } else if (mode === "tap") {
    const minTapSamples = Math.max(2, options.minTapSamples ?? 2);
    if (sampleCount < minTapSamples) {
      botScore += 70;
      reasons.push(`Insufficient tap interaction telemetry (<${minTapSamples} samples)`);
    }
    if (sampleCount >= 2 && durationMs < 1) {
      botScore += 70;
      reasons.push("Zero-duration synthetic tap telemetry (<1ms)");
    }
    if (sampleCount >= 3 && durationMs < 90) {
      botScore += 70;
      reasons.push("Superhuman tap cadence (<90ms for 3 taps)");
    } else if (sampleCount >= 3 && durationMs < 180) {
      botScore += 20;
    }
  } else {
    const minSamples = Math.max(3, options.minSamples ?? 3);
    if (sampleCount < minSamples) {
      botScore += 70;
      reasons.push(`Insufficient swipe sampling (<${minSamples} samples)`);
    }
    if (durationMs < 40) {
      botScore += 75;
      reasons.push("Sub-human swipe velocity (<40ms)");
    } else if (durationMs < 80) {
      botScore += 20;
    }
    if (xDelta < 12) {
      botScore += 35;
      reasons.push("Inadequate horizontal swipe displacement (<12px)");
    }
  }

  const chordDx = Number(vectors[sampleCount - 1].x ?? 0) - Number(vectors[0].x ?? 0);
  const chordDy = Number(vectors[sampleCount - 1].y ?? 0) - Number(vectors[0].y ?? 0);
  const chordLen = Math.hypot(chordDx, chordDy);
  let maxPerpDeviation = 0;
  if (chordLen > 0 && sampleCount >= 3) {
    for (let i = 1; i < sampleCount - 1; i++) {
      const px = Number(vectors[i].x ?? 0) - Number(vectors[0].x ?? 0);
      const py = Number(vectors[i].y ?? 0) - Number(vectors[0].y ?? 0);
      const perp = Math.abs(px * chordDy - py * chordDx) / chordLen;
      if (perp > maxPerpDeviation) maxPerpDeviation = perp;
    }
  }

  const velocities: number[] = [];
  const stepLengths: number[] = [];
  const jitters: number[] = [];
  for (let i = 1; i < sampleCount; i++) {
    const dt = Math.max(1, Number(vectors[i].t ?? 0) - Number(vectors[i - 1].t ?? 0));
    const dx = Number(vectors[i].x ?? 0) - Number(vectors[i - 1].x ?? 0);
    const dy = Number(vectors[i].y ?? 0) - Number(vectors[i - 1].y ?? 0);
    const distance = Math.sqrt(dx * dx + dy * dy);
    stepLengths.push(distance);
    velocities.push(distance / dt);
    if (i >= 2) {
      const prevDx = Number(vectors[i - 1].x ?? 0) - Number(vectors[i - 2].x ?? 0);
      const prevDy = Number(vectors[i - 1].y ?? 0) - Number(vectors[i - 2].y ?? 0);
      jitters.push(Math.abs(dx - prevDx) + Math.abs(dy - prevDy));
    }
  }

  const meanV = velocities.length > 0 ? velocities.reduce((a, b) => a + b, 0) / velocities.length : 0;
  const minVelocity = velocities.length > 0 ? Math.min(...velocities) : 0;
  const maxVelocity = velocities.length > 0 ? Math.max(...velocities) : 0;
  const velStdDev = velocities.length > 1
    ? Math.sqrt(velocities.reduce((acc, val) => acc + Math.pow(val - meanV, 2), 0) / velocities.length)
    : 0;
  const velocityCv = meanV > 0 ? velStdDev / meanV : 0;
  const meanStep = stepLengths.length > 0 ? stepLengths.reduce((a, b) => a + b, 0) / stepLengths.length : 0;
  const stepStdDev = stepLengths.length > 1
    ? Math.sqrt(stepLengths.reduce((acc, val) => acc + Math.pow(val - meanStep, 2), 0) / stepLengths.length)
    : 0;
  const stepCv = meanStep > 0 ? stepStdDev / meanStep : 0;
  const meanJ = jitters.length > 0 ? jitters.reduce((a, b) => a + b, 0) / jitters.length : 0;
  const jitterStdDev = jitters.length > 1
    ? Math.sqrt(jitters.reduce((acc, val) => acc + Math.pow(val - meanJ, 2), 0) / jitters.length)
    : 0;

  if (mode === "swipe" && sampleCount >= 3) {
    const swipeYFlatLimit = isMobile === true ? 3.0 : 2.5;
    const isNearLinearPath = maxPerpDeviation <= 1.5 && yDelta <= swipeYFlatLimit;
    const isCollinearDiagonal = maxPerpDeviation <= 0.75 && isEffectivelyFlatPressure;

    if (durationMs >= 600 && meanInterval > 250) {
      botScore += 45;
      reasons.push("Sparse swipe sampling density relative to duration");
      if (maxPerpDeviation <= 2.5 || isEffectivelyFlatPressure) {
        botScore += 30;
        reasons.push("Collinear or flat-pressure sparse swipe");
      }
    }

    if (sampleCount >= 4) {
      if (
        (yDelta === 0 && velStdDev < 0.005 && jitterStdDev < 0.01) ||
        ((isNearLinearPath || isCollinearDiagonal) &&
          ((velocityCv < 0.04 && intervalCv < 0.04) ||
            (isEffectivelyFlatPressure && stepCv < 0.05)))
      ) {
        botScore += 70;
        reasons.push("Zero-entropy linear interpolated swipe macro");
      }
    } else if (sampleCount === 3) {
      if (
        (isNearLinearPath || isCollinearDiagonal) &&
        isEffectivelyFlatPressure &&
        (velocityCv < 0.05 || stepCv < 0.05) &&
        intervalSpread <= 12
      ) {
        botScore += 70;
        reasons.push("Synthetic 3-point linear swipe macro");
      } else if (
        isEffectivelyFlatPressure &&
        maxPerpDeviation <= 3.0 &&
        ((minInterval <= 5 && maxInterval >= 50) ||
          (minVelocity > 0 && maxVelocity / minVelocity >= 15))
      ) {
        botScore += 70;
        reasons.push("Synthetic 3-point teleport swipe");
      }
    }
  } else if (mode === "tap" && sampleCount >= 3) {
    const tapSpatialLimit = isMobile === true ? 3.0 : 2.5;
    if (
      spatialSpread <= tapSpatialLimit &&
      isEffectivelyFlatPressure &&
      (intervalSpread <= 15 || intervalCv < 0.05)
    ) {
      botScore += 70;
      reasons.push("Zero-entropy fixed-interval tap macro");
    }
  }

  const boundedScore = Math.max(0, Math.min(100, botScore));
  return {
    isHuman: boundedScore < 65,
    botScore: boundedScore,
    reasons,
  };
}

/**
 * Evaluates Proof-of-Humanity (PoH) kinematic vectors before consuming tokens or earn locks.
 * Supports both raw `{ x, y, t, p, mode }` trajectory points and summary vector objects.
 * Bot score >= 65 indicates automated/bot interaction and is rejected.
 */
export function evaluateKinematics(
  rawVectors: unknown,
  options: { minSamples?: number; minTapSamples?: number; isMobile?: boolean } = {},
): KinematicsEvaluationResult {
  const reasons: string[] = [];
  let botScore = 0;

  if (!Array.isArray(rawVectors) || rawVectors.length === 0) {
    return {
      isHuman: false,
      botScore: 100,
      reasons: ["Missing kinematic interaction vectors"],
    };
  }

  const vectors = rawVectors as KinematicVector[];
  const isRawTrajectory = vectors.some(
    (v) => typeof v?.t === "number" && (typeof v?.x === "number" || typeof v?.y === "number"),
  );
  if (isRawTrajectory) {
    return evaluateRawTrajectoryEdge(vectors, options);
  }

  const untrustedCount = vectors.filter((v) => v?.isTrusted === false).length;
  if (untrustedCount > 0) {
    botScore += 80;
    reasons.push("Untrusted synthetic input events detected");
  }

  let hasMeaningfulGesture = false;
  let zeroJitterCount = 0;
  const minTapSamples = Math.max(2, options.minTapSamples ?? 2);
  const minSwipeSamples = Math.max(3, options.minSamples ?? 3);

  for (const v of vectors) {
    if (!v || typeof v !== "object") {
      botScore += 70;
      reasons.push("Malformed kinematic summary vector");
      continue;
    }
    const kind = String(v?.type || v?.mode || "").toLowerCase().trim();
    if (
      typeof v.durationMs !== "number" ||
      !Number.isFinite(v.durationMs) ||
      v.durationMs < 0 ||
      typeof v.sampleCount !== "number" ||
      !Number.isFinite(v.sampleCount) ||
      v.sampleCount < 0
    ) {
      botScore += 70;
      reasons.push("Malformed kinematic summary metrics");
      continue;
    }
    const duration = v.durationMs;
    const samples = v.sampleCount;
    const xDelta =
      typeof v.xDelta === "number" && Number.isFinite(v.xDelta) ? Math.abs(v.xDelta) : 0;
    const velVar =
      typeof v.velocityVariance === "number" && Number.isFinite(v.velocityVariance)
        ? v.velocityVariance
        : -1;
    const jitter =
      typeof v.jitterEntropy === "number" && Number.isFinite(v.jitterEntropy)
        ? v.jitterEntropy
        : -1;

    if (kind === "hold") {
      if (duration < 200 || samples < 3) {
        botScore += 70;
        reasons.push("Hold gesture too short or lacking sensor samples (<3)");
      } else {
        hasMeaningfulGesture = true;
      }
    } else if (kind === "swipe" || kind === "scroll") {
      if (duration < 40 || samples < minSwipeSamples || xDelta < 12) {
        botScore += 70;
        reasons.push("Swipe gesture mechanically instantaneous or insufficient samples");
      } else {
        hasMeaningfulGesture = true;
      }
    } else if (kind === "tap" || kind === "click") {
      if (samples < minTapSamples || duration < 1) {
        botScore += 70;
        reasons.push("Insufficient or zero-duration tap telemetry");
      } else if (samples >= 3 && duration < 90) {
        botScore += 70;
        reasons.push("Superhuman tap cadence (<90ms for 3 taps)");
      } else if (samples >= 3 && duration < 180) {
        botScore += 20;
        reasons.push("Rapid tap cadence (<180ms)");
        hasMeaningfulGesture = true;
      } else if (duration < 15) {
        botScore += 25;
        reasons.push("Zero-millisecond robotic tap timing");
      } else {
        hasMeaningfulGesture = true;
      }
    } else {
      botScore += 70;
      reasons.push("Unrecognized kinematic gesture type");
    }

    if (velVar === 0 && jitter === 0) {
      zeroJitterCount += 1;
    }
  }

  if (!hasMeaningfulGesture) {
    botScore += 35;
    reasons.push("Insufficient human motion signal in vectors");
  }

  if (zeroJitterCount > 0 && vectors.length > 0 && zeroJitterCount === vectors.length) {
    botScore += 35;
    reasons.push("Zero micro-jitter / constant-velocity linear path");
  }

  if (vectors.length >= 3) {
    const durations = vectors.map((v) => Number(v?.durationMs ?? -1)).filter((d) => d >= 0);
    if (durations.length >= 3 && new Set(durations).size === 1) {
      botScore += 35;
      reasons.push("Identical repeated gesture durations");
    }
  }

  const boundedScore = Math.max(0, Math.min(100, botScore));
  return {
    isHuman: boundedScore < 65,
    botScore: boundedScore,
    reasons,
  };
}
