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

function evaluateRawTrajectoryEdge(vectors: KinematicVector[]): KinematicsEvaluationResult {
  const reasons: string[] = [];
  let botScore = 0;

  const sampleCount = vectors.length;
  const startTime = Number(vectors[0]?.t ?? 0);
  const endTime = Number(vectors[sampleCount - 1]?.t ?? 0);
  const durationMs = Math.max(0, endTime - startTime);
  const mode = vectors[0]?.mode || (sampleCount <= 3 ? "tap" : "swipe");

  if (vectors.some((v) => v?.isTrusted === false)) {
    botScore += 90;
    reasons.push("Synthetic dispatchEvent detected (isTrusted: false)");
  }

  if (mode === "hold") {
    if (durationMs < 200) {
      botScore += 70;
      reasons.push("Sub-human hold duration (<200ms)");
    } else if (durationMs < 350) {
      botScore += 25;
    }
    if (sampleCount < 2) {
      botScore += 45;
      reasons.push("Insufficient hold sampling (<2 ticks)");
    } else if (sampleCount < 3) {
      botScore += 15;
    }
  } else if (mode === "tap") {
    if (sampleCount < 2) {
      botScore += 30;
    }
    if (sampleCount >= 3 && durationMs < 90) {
      botScore += 70;
      reasons.push("Superhuman tap cadence (<90ms for 3 taps)");
    } else if (sampleCount >= 3 && durationMs < 180) {
      botScore += 20;
    }
  } else {
    if (sampleCount < 2) {
      botScore += 65;
      reasons.push("Instantaneous swipe bypass (<2 samples)");
    } else if (sampleCount === 2) {
      botScore += 20;
    }
    if (durationMs < 40) {
      botScore += 75;
      reasons.push("Sub-human swipe velocity (<40ms)");
    } else if (durationMs < 80) {
      botScore += 20;
    }
    const xs = vectors.map((v) => Number(v.x ?? 0));
    const xDelta = Math.max(...xs) - Math.min(...xs);
    if (xDelta < 12 && sampleCount > 5) {
      botScore += 35;
      reasons.push("Inadequate horizontal swipe displacement (<12px)");
    }
  }

  const ys = vectors.map((v) => Number(v.y ?? 0));
  const yDelta = Math.max(...ys) - Math.min(...ys);

  const velocities: number[] = [];
  const jitters: number[] = [];
  for (let i = 1; i < sampleCount; i++) {
    const dt = Math.max(1, Number(vectors[i].t ?? 0) - Number(vectors[i - 1].t ?? 0));
    const dx = Number(vectors[i].x ?? 0) - Number(vectors[i - 1].x ?? 0);
    const dy = Number(vectors[i].y ?? 0) - Number(vectors[i - 1].y ?? 0);
    velocities.push(Math.sqrt(dx * dx + dy * dy) / dt);
    if (i >= 2) {
      const prevDx = Number(vectors[i - 1].x ?? 0) - Number(vectors[i - 2].x ?? 0);
      const prevDy = Number(vectors[i - 1].y ?? 0) - Number(vectors[i - 2].y ?? 0);
      jitters.push(Math.abs(dx - prevDx) + Math.abs(dy - prevDy));
    }
  }

  const meanV = velocities.length > 0 ? velocities.reduce((a, b) => a + b, 0) / velocities.length : 0;
  const velStdDev = velocities.length > 1
    ? Math.sqrt(velocities.reduce((acc, val) => acc + Math.pow(val - meanV, 2), 0) / velocities.length)
    : 0;
  const meanJ = jitters.length > 0 ? jitters.reduce((a, b) => a + b, 0) / jitters.length : 0;
  const jitterStdDev = jitters.length > 1
    ? Math.sqrt(jitters.reduce((acc, val) => acc + Math.pow(val - meanJ, 2), 0) / jitters.length)
    : 0;

  if (mode === "swipe" && sampleCount >= 5) {
    if (velStdDev < 0.001 && jitterStdDev < 0.001 && yDelta === 0) {
      botScore += 70;
      reasons.push("Zero-entropy linear interpolated swipe macro");
    }
  } else if (mode === "tap" && sampleCount >= 3) {
    const xs = vectors.map((v) => Number(v.x ?? 0));
    const xDelta = Math.max(...xs) - Math.min(...xs);
    const intervals: number[] = [];
    for (let i = 1; i < sampleCount; i++) {
      intervals.push(Number(vectors[i].t ?? 0) - Number(vectors[i - 1].t ?? 0));
    }
    const pressures = vectors.map((v) => (typeof v.p === "number" ? v.p : 0.5));
    const pDelta = Math.max(...pressures) - Math.min(...pressures);
    if (xDelta === 0 && yDelta === 0 && Math.max(...intervals) - Math.min(...intervals) <= 2 && pDelta === 0) {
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
    return evaluateRawTrajectoryEdge(vectors);
  }

  const untrustedCount = vectors.filter((v) => v?.isTrusted === false).length;
  if (untrustedCount > 0) {
    botScore += 80;
    reasons.push("Untrusted synthetic input events detected");
  }

  let hasMeaningfulGesture = false;
  let zeroJitterCount = 0;

  for (const v of vectors) {
    const kind = String(v?.type || v?.mode || "").toLowerCase();
    const duration = Number(v?.durationMs ?? 0);
    const samples = Number(v?.sampleCount ?? 0);
    const xDelta = Math.abs(Number(v?.xDelta ?? 0));
    const velVar = Number(v?.velocityVariance ?? -1);
    const jitter = Number(v?.jitterEntropy ?? -1);

    if (kind === "hold") {
      if (duration < 200 || samples < 2) {
        botScore += 35;
        reasons.push("Hold gesture too short or lacking sensor samples");
      } else {
        hasMeaningfulGesture = true;
      }
    } else if (kind === "swipe" || kind === "scroll") {
      if (duration < 40 || (samples < 2 && xDelta < 10)) {
        botScore += 30;
        reasons.push("Swipe gesture mechanically instantaneous");
      } else {
        hasMeaningfulGesture = true;
      }
    } else if (kind === "tap" || kind === "click") {
      if (duration > 0 && duration < 15) {
        botScore += 25;
        reasons.push("Zero-millisecond robotic tap timing");
      } else {
        hasMeaningfulGesture = true;
      }
    } else if (duration >= 60 || samples >= 2 || xDelta >= 6) {
      hasMeaningfulGesture = true;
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
