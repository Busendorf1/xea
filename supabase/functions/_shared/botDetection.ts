/**
 * High-Scale Device-Agnostic Anti-Bot Mathematical Velocity & Entropy Engine (Edge parity with lib/botDetection.ts).
 */

export interface BotDetectionResult {
  isBotSuspect: boolean;
  reason?: string;
  cooldownType?: "pacing_15m" | "review_hours";
  cooldownDurationMinutes?: number;
  entropyStdDev?: number;
  averageIntervalSeconds?: number;
}

export interface UserEarningHistory {
  lastEarnTimestamps: number[];
  consecutivePacingViolations: number;
  lastActiveAt?: string | Date;
}

export function calculateIntervalEntropy(timestamps: number[]): {
  meanIntervalSeconds: number;
  stdDevSeconds: number;
  intervals: number[];
} {
  if (!timestamps || timestamps.length < 2) {
    return { meanIntervalSeconds: 0, stdDevSeconds: 999, intervals: [] };
  }

  const intervals: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const deltaSec = (timestamps[i] - timestamps[i - 1]) / 1000;
    intervals.push(Math.min(Math.max(deltaSec, 0), 300));
  }

  const count = intervals.length;
  const mean = intervals.reduce((acc, val) => acc + val, 0) / count;
  const variance = intervals.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / count;
  const stdDev = Math.sqrt(variance);

  return {
    meanIntervalSeconds: mean,
    stdDevSeconds: stdDev,
    intervals,
  };
}

export function evaluateEarningVelocity(
  currentTimestampMs: number,
  history: UserEarningHistory,
): BotDetectionResult {
  const timestamps = [...(history.lastEarnTimestamps || [])];

  if (timestamps.length >= 20) {
    timestamps.shift();
  }
  timestamps.push(currentTimestampMs);

  // 1. Minimum Inter-Ad Rapid Burst Guard (<500ms robotic burst)
  if (timestamps.length >= 2) {
    const lastDeltaSec = (currentTimestampMs - timestamps[timestamps.length - 2]) / 1000;
    if (lastDeltaSec < 0.5) {
      return {
        isBotSuspect: true,
        reason: "Robotic sub-second click burst detected.",
        cooldownType: "pacing_15m",
        cooldownDurationMinutes: 1,
      };
    }
  }

  // 2. Sliding Window Entropy Analysis (Evaluated at 20 consecutive items)
  if (timestamps.length >= 20) {
    const { meanIntervalSeconds, stdDevSeconds } = calculateIntervalEntropy(timestamps);

    const isUltraFastPaced = meanIntervalSeconds <= 24.0;
    const isSyntheticVariance = stdDevSeconds < 0.65;

    if (isUltraFastPaced && isSyntheticVariance) {
      const isRepeatedOffender = (history.consecutivePacingViolations || 0) >= 1;

      if (isRepeatedOffender) {
        return {
          isBotSuspect: true,
          reason: "Repeated mechanical velocity loops detected across sessions.",
          cooldownType: "review_hours",
          cooldownDurationMinutes: 48 * 60,
          entropyStdDev: stdDevSeconds,
          averageIntervalSeconds: meanIntervalSeconds,
        };
      }

      return {
        isBotSuspect: true,
        reason: "Continuous minimum-interval pacing loop detected across 20 ads.",
        cooldownType: "pacing_15m",
        cooldownDurationMinutes: 15,
        entropyStdDev: stdDevSeconds,
        averageIntervalSeconds: meanIntervalSeconds,
      };
    }
  }

  return {
    isBotSuspect: false,
  };
}
