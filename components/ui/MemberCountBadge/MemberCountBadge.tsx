"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import Image from "next/image";
import styles from "./MemberCountBadge.module.css";

const STORAGE_KEY = "paayh_last_member_count_v1";
const POLL_INTERVAL_MS = 15000;

const MEMBER_AVATARS = [
  "/images/members/member-1.jpg",
  "/images/members/member-2.jpg",
  "/images/members/member-3.jpg",
] as const;

export interface MemberCountBadgeProps {
  active?: boolean;
  compact?: boolean;
  className?: string;
}

export function formatMemberCountText(count: number): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return `Join ${safe.toLocaleString("en-US")}+ members`;
}

export default function MemberCountBadge({
  active = true,
  compact = false,
  className = "",
}: MemberCountBadgeProps) {
  const [liveCount, setLiveCount] = useState<number | null>(null);
  const [displayCount, setDisplayCount] = useState<number | null>(null);
  const displayCountRef = useRef<number | null>(null);
  const hasLiveCountRef = useRef<boolean>(false);
  const animFrameRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved && !hasLiveCountRef.current) {
        const parsed = Number.parseInt(saved, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          displayCountRef.current = parsed;
          setDisplayCount(parsed);
          setLiveCount(parsed);
        }
      }
    } catch {
      // Ignore storage failures
    }
  }, []);

  const fetchLiveCount = useCallback(async (forceFresh = false, signal?: AbortSignal) => {
    try {
      const endpoint = forceFresh
        ? "/api/public/member-count?fresh=1"
        : "/api/public/member-count";
      const res = await fetch(endpoint, {
        method: "GET",
        cache: "no-store",
        signal,
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const nextCount = typeof data?.count === "number" ? Math.floor(data.count) : NaN;
      if (Number.isFinite(nextCount) && nextCount > 0) {
        hasLiveCountRef.current = true;
        setLiveCount(nextCount);
        try {
          window.localStorage.setItem(STORAGE_KEY, String(nextCount));
        } catch {
          // Ignore storage failures
        }
      }
    } catch {
      // Ignore network/abort errors
    }
  }, []);

  useEffect(() => {
    if (!active) return;

    const controller = new AbortController();
    // Initial open / return after logout bypasses short cache for immediate live count
    void fetchLiveCount(true, controller.signal);

    // Background 15s polling uses the 5s Redis-cached endpoint to protect Postgres at scale
    const intervalId = window.setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void fetchLiveCount(false);
      }
    }, POLL_INTERVAL_MS);

    const handleVisibilityOrFocus = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void fetchLiveCount(true);
      }
    };

    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);

    return () => {
      controller.abort();
      window.clearInterval(intervalId);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [active, fetchLiveCount]);

  // Smoothly animate counter increments in real time
  useEffect(() => {
    if (liveCount === null || liveCount <= 0) return;

    if (animFrameRef.current !== null) {
      window.cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }

    const startVal = displayCountRef.current;
    if (startVal === null || startVal === liveCount) {
      displayCountRef.current = liveCount;
      setDisplayCount(liveCount);
      return;
    }

    const durationMs = 650;
    const startTime = performance.now();
    const diff = liveCount - startVal;

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = Math.round(startVal + diff * eased);
      displayCountRef.current = current;
      setDisplayCount(current);
      if (progress < 1) {
        animFrameRef.current = window.requestAnimationFrame(step);
      } else {
        displayCountRef.current = liveCount;
        setDisplayCount(liveCount);
        animFrameRef.current = null;
      }
    };

    animFrameRef.current = window.requestAnimationFrame(step);

    return () => {
      if (animFrameRef.current !== null) {
        window.cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
    };
  }, [liveCount]);

  if (displayCount === null || displayCount <= 0) {
    return null;
  }

  return (
    <div
      className={`${styles.badgeRoot} ${compact ? styles.compact : ""} ${className}`.trim()}
      aria-live="polite"
      data-testid="member-count-badge"
    >
      <div className={styles.avatarStack} aria-hidden="true">
        {MEMBER_AVATARS.map((src, idx) => (
          <Image
            key={src}
            src={src}
            alt=""
            width={compact ? 22 : 26}
            height={compact ? 22 : 26}
            className={`${styles.avatarImg} ${idx > 0 ? styles.avatarOverlap : ""}`}
            loading="eager"
            decoding="async"
            unoptimized
          />
        ))}
      </div>
      <span className={styles.label}>
        Join <strong className={styles.countNum}>{displayCount.toLocaleString("en-US")}+</strong> members
      </span>
    </div>
  );
}
