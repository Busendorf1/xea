"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { KinematicsCollector } from "../KinematicsCollector";
import type { KinematicVector } from "@/lib/security/kinematicsEvaluator";

export type ChallengeType = "swipe" | "hold" | "tap";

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
  const [challengeType, setChallengeType] = useState<ChallengeType>("swipe");
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [holdProgress, setHoldProgress] = useState(0);
  const holdProgressRef = useRef(0);
  const [tapCount, setTapCount] = useState(0);
  const tapCountRef = useRef(0);
  const lastTapTime = useRef<number>(0);
  const isHolding = useRef(false);
  const holdInterval = useRef<NodeJS.Timeout | null>(null);
  const isDragging = useRef(false);
  const startX = useRef(0);
  const trackRef = useRef<HTMLDivElement>(null);
  const kinematicsRef = useRef<KinematicsCollector>(new KinematicsCollector());
  const recordedTelemetryRef = useRef<KinematicVector[]>([]);
  const holdCoords = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const clearHoldTimer = useCallback(() => {
    if (holdInterval.current) {
      clearInterval(holdInterval.current);
      holdInterval.current = null;
    }
  }, []);

  const handleChallengeSuccess = useCallback(() => {
    setTimeout(() => {
      setStage("unlocked");
    }, 0);
  }, [setStage]);

  const activateRandomChallenge = useCallback(() => {
    const types: ChallengeType[] = ["swipe", "hold", "tap"];
    const randomType = types[Math.floor(Math.random() * types.length)];
    setChallengeType(randomType);
    setStage("challenge");
  }, [setStage]);

  const handleRetryChallenge = useCallback(
    (options?: { preserveDwellProgress?: boolean }) => {
      isDragging.current = false;
      isHolding.current = false;
      clearHoldTimer();
      setSwipeOffset(0);
      holdProgressRef.current = 0;
      setHoldProgress(0);
      tapCountRef.current = 0;
      setTapCount(0);
      lastTapTime.current = 0;
      kinematicsRef.current.reset();
      recordedTelemetryRef.current = [];
      if (!options?.preserveDwellProgress) {
        setBonusSecondsLeft(16);
      }
      bonusTimerCancelled.current = false;

      const types: ChallengeType[] = ["swipe", "hold", "tap"];
      const otherTypes = types.filter((t) => t !== challengeType);
      const nextType = otherTypes[Math.floor(Math.random() * otherTypes.length)];
      setChallengeType(nextType);
      setStage("challenge");
    },
    [bonusTimerCancelled, challengeType, clearHoldTimer, setBonusSecondsLeft, setStage]
  );

  const handleSwipeStart = useCallback(
    (e: React.MouseEvent | React.TouchEvent) => {
      isDragging.current = true;
      const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
      const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
      const force =
        "touches" in e && (e.touches[0] as any).force ? (e.touches[0] as any).force : 1.0;
      const isTrusted = "isTrusted" in e ? (e as any).isTrusted : true;
      startX.current = clientX - swipeOffset;
      kinematicsRef.current.start(clientX, clientY, force, "swipe", isTrusted);
    },
    [swipeOffset]
  );

  const handleSwipeMove = useCallback(
    (e: React.MouseEvent | React.TouchEvent) => {
      if (!isDragging.current || !trackRef.current) return;
      const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
      const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
      const force =
        "touches" in e && (e.touches[0] as any).force ? (e.touches[0] as any).force : 1.0;
      kinematicsRef.current.record(clientX, clientY, force);

      const maxOffset = Math.max(0, trackRef.current.clientWidth - 34);
      const newOffset = Math.max(0, Math.min(clientX - startX.current, maxOffset));
      setSwipeOffset(newOffset);

      if (newOffset >= maxOffset * 0.9) {
        isDragging.current = false;
        setSwipeOffset(maxOffset);
        recordedTelemetryRef.current = kinematicsRef.current.finish(clientX, clientY, force);
        handleChallengeSuccess();
      }
    },
    [handleChallengeSuccess]
  );

  const handleSwipeEnd = useCallback(() => {
    if (!isDragging.current) return;
    isDragging.current = false;
    kinematicsRef.current.reset();
    setSwipeOffset(0);
  }, []);

  useEffect(() => {
    if (stage !== "challenge" || challengeType !== "swipe") return;
    window.addEventListener("mouseup", handleSwipeEnd);
    window.addEventListener("touchend", handleSwipeEnd, { passive: true });
    return () => {
      window.removeEventListener("mouseup", handleSwipeEnd);
      window.removeEventListener("touchend", handleSwipeEnd);
    };
  }, [stage, challengeType, handleSwipeEnd]);

  const startHold = useCallback(
    (e?: React.MouseEvent | React.TouchEvent) => {
      if (stage !== "challenge" || challengeType !== "hold" || isHolding.current) return;
      clearHoldTimer();
      isHolding.current = true;
      const clientX = e ? ("touches" in e ? e.touches[0].clientX : e.clientX) : 0;
      const clientY = e ? ("touches" in e ? e.touches[0].clientY : e.clientY) : 0;
      const isTrusted = e && "isTrusted" in e ? (e as any).isTrusted : true;
      holdCoords.current = { x: clientX, y: clientY };

      kinematicsRef.current.start(clientX, clientY, 1.0, "hold", isTrusted);
      holdInterval.current = setInterval(() => {
        kinematicsRef.current.record(holdCoords.current.x, holdCoords.current.y);
        holdProgressRef.current = Math.min(100, holdProgressRef.current + 5);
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
      }, 50);
    },
    [challengeType, clearHoldTimer, handleChallengeSuccess, stage]
  );

  const updateHoldCoords = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    if (!isHolding.current) return;
    const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
    holdCoords.current = { x: clientX, y: clientY };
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
      const isTrusted = e && "isTrusted" in e ? (e as any).isTrusted : true;

      if (tapCountRef.current === 0) {
        kinematicsRef.current.start(clientX, clientY, 1.0, "tap", isTrusted);
      } else {
        kinematicsRef.current.record(clientX, clientY);
      }

      if (lastTapTime.current > 0 && now - lastTapTime.current < 100) {
        return;
      }

      lastTapTime.current = now;
      tapCountRef.current += 1;
      const currentTap = tapCountRef.current;
      setTapCount(currentTap);

      if (currentTap >= 3) {
        recordedTelemetryRef.current = kinematicsRef.current.finish(clientX, clientY);
        handleChallengeSuccess();
      }
    },
    [handleChallengeSuccess]
  );

  return {
    challengeType,
    swipeOffset,
    holdProgress,
    tapCount,
    isHolding,
    trackRef,
    recordedTelemetryRef,
    clearHoldTimer,
    activateRandomChallenge,
    handleRetryChallenge,
    handleSwipeStart,
    handleSwipeMove,
    startHold,
    updateHoldCoords,
    endHold,
    handleTap,
  };
}
