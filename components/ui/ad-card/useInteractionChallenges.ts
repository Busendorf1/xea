"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { KinematicsCollector } from "../KinematicsCollector";
import type { KinematicVector } from "@/lib/security/kinematicsEvaluator";

export type ChallengeType = "hold" | "tap";

export const ATTEND_TIMER_SECONDS = 20;
export const HOLD_DURATION_MS = 2000;
export const HOLD_TICK_MS = 50;
export const HOLD_STEP_PCT = 100 / (HOLD_DURATION_MS / HOLD_TICK_MS);

export function resolveEventIsTrusted(
  e?: React.MouseEvent | React.TouchEvent | React.PointerEvent | Event
): boolean {
  if (!e || typeof e !== "object") return false;
  if (
    "nativeEvent" in e &&
    e.nativeEvent &&
    typeof e.nativeEvent.isTrusted === "boolean"
  ) {
    return e.nativeEvent.isTrusted;
  }
  if ("isTrusted" in e && typeof e.isTrusted === "boolean") {
    return e.isTrusted;
  }
  return false;
}

const CHALLENGE_TYPES: ChallengeType[] = ["hold", "tap"];

interface UseInteractionChallengesParams {
  stage: "countdown" | "challenge" | "unlocked";
  setStage: React.Dispatch<React.SetStateAction<"countdown" | "challenge" | "unlocked">>;
  setBonusSecondsLeft: React.Dispatch<React.SetStateAction<number>>;
  bonusTimerCancelled: React.MutableRefObject<boolean>;
}

export function useInteractionChallenges({
  stage,
  setStage,
  setBonusSecondsLeft,
  bonusTimerCancelled,
}: UseInteractionChallengesParams) {
  const [challengeType, setChallengeType] = useState<ChallengeType>("hold");
  const [holdProgress, setHoldProgress] = useState(0);
  const holdProgressRef = useRef(0);
  const [tapCount, setTapCount] = useState(0);
  const tapCountRef = useRef(0);
  const lastTapTime = useRef<number>(0);
  const isHolding = useRef(false);
  const holdInterval = useRef<NodeJS.Timeout | null>(null);
  const successTimeout = useRef<NodeJS.Timeout | null>(null);
  const kinematicsRef = useRef<KinematicsCollector>(new KinematicsCollector());
  const recordedTelemetryRef = useRef<KinematicVector[]>([]);
  const holdCoords = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const clearHoldTimer = useCallback(() => {
    if (holdInterval.current) {
      clearInterval(holdInterval.current);
      holdInterval.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearHoldTimer();
      isHolding.current = false;
      if (successTimeout.current) {
        clearTimeout(successTimeout.current);
        successTimeout.current = null;
      }
    };
  }, [clearHoldTimer]);

  const handleChallengeSuccess = useCallback(() => {
    if (successTimeout.current) {
      clearTimeout(successTimeout.current);
    }
    successTimeout.current = setTimeout(() => {
      successTimeout.current = null;
      setStage("unlocked");
    }, 0);
  }, [setStage]);

  const activateRandomChallenge = useCallback(() => {
    const randomType = CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)];
    setChallengeType(randomType);
    setStage("challenge");
  }, [setStage]);

  const handleRetryChallenge = useCallback(
    (options?: { preserveDwellProgress?: boolean }) => {
      isHolding.current = false;
      clearHoldTimer();
      holdProgressRef.current = 0;
      setHoldProgress(0);
      tapCountRef.current = 0;
      setTapCount(0);
      lastTapTime.current = 0;
      kinematicsRef.current.reset();
      recordedTelemetryRef.current = [];
      if (!options?.preserveDwellProgress) {
        setBonusSecondsLeft(ATTEND_TIMER_SECONDS);
      }
      bonusTimerCancelled.current = false;

      const otherTypes = CHALLENGE_TYPES.filter((t) => t !== challengeType);
      const nextType = otherTypes[Math.floor(Math.random() * otherTypes.length)] || "hold";
      setChallengeType(nextType);
      setStage("challenge");
    },
    [bonusTimerCancelled, challengeType, clearHoldTimer, setBonusSecondsLeft, setStage]
  );

  const startHold = useCallback(
    (e?: React.MouseEvent | React.TouchEvent) => {
      if (stage !== "challenge" || challengeType !== "hold" || isHolding.current) return;
      clearHoldTimer();
      isHolding.current = true;
      const clientX = e
        ? "touches" in e
          ? (e.touches[0]?.clientX ?? 0)
          : e.clientX
        : 0;
      const clientY = e
        ? "touches" in e
          ? (e.touches[0]?.clientY ?? 0)
          : e.clientY
        : 0;
      const isTrusted = resolveEventIsTrusted(e);
      holdCoords.current = { x: clientX, y: clientY };

      kinematicsRef.current.start(clientX, clientY, 1.0, "hold", isTrusted);
      holdInterval.current = setInterval(() => {
        kinematicsRef.current.record(holdCoords.current.x, holdCoords.current.y);
        holdProgressRef.current = Math.min(100, holdProgressRef.current + HOLD_STEP_PCT);
        const currentProgress = holdProgressRef.current;
        setHoldProgress(currentProgress);

        if (currentProgress >= 100) {
          clearHoldTimer();
          isHolding.current = false;
          recordedTelemetryRef.current = kinematicsRef.current.finish(
            holdCoords.current.x,
            holdCoords.current.y
          );
          handleChallengeSuccess();
        }
      }, HOLD_TICK_MS);
    },
    [challengeType, clearHoldTimer, handleChallengeSuccess, stage]
  );

  const updateHoldCoords = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    if (!isHolding.current) return;
    if ("touches" in e) {
      if (e.touches.length === 0) return;
      holdCoords.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      return;
    }
    holdCoords.current = { x: e.clientX, y: e.clientY };
  }, []);

  const endHold = useCallback(() => {
    isHolding.current = false;
    clearHoldTimer();
    holdProgressRef.current = 0;
    setHoldProgress(0);
  }, [clearHoldTimer]);

  const handleTap = useCallback(
    (e?: React.MouseEvent) => {
      const now = Date.now();
      const clientX = e ? e.clientX : 0;
      const clientY = e ? e.clientY : 0;
      const isTrusted = resolveEventIsTrusted(e);

      if (tapCountRef.current === 0) {
        kinematicsRef.current.start(clientX, clientY, 1.0, "tap", isTrusted);
      } else {
        kinematicsRef.current.record(clientX, clientY, 1.0, isTrusted);
      }

      if (lastTapTime.current > 0 && now - lastTapTime.current < 100) {
        return;
      }

      lastTapTime.current = now;
      tapCountRef.current += 1;
      const currentTap = tapCountRef.current;
      setTapCount(currentTap);

      if (currentTap >= 3) {
        recordedTelemetryRef.current = kinematicsRef.current.finish(
          clientX,
          clientY,
          1.0,
          isTrusted
        );
        handleChallengeSuccess();
      }
    },
    [handleChallengeSuccess]
  );

  return {
    challengeType,
    holdProgress,
    tapCount,
    isHolding,
    recordedTelemetryRef,
    clearHoldTimer,
    activateRandomChallenge,
    handleRetryChallenge,
    startHold,
    updateHoldCoords,
    endHold,
    handleTap,
  };
}
