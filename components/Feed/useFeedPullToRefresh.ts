"use client";

import { useEffect, useRef, useState } from "react";

export function useFeedPullToRefresh(
  parentRef: React.RefObject<HTMLDivElement | null>,
  onRefresh: () => Promise<void>
) {
  const [pullDistance, setPullDistance] = useState(0);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const pullStartX = useRef(0);
  const pullStartY = useRef(0);
  const pullDistanceRef = useRef(0);
  const isPullingRef = useRef(false);
  const isPullRefreshingRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    const scrollEl = parentRef.current?.parentElement || parentRef.current;
    if (!scrollEl) return;

    const updatePullDistance = (value: number) => {
      if (pullDistanceRef.current === value) return;
      pullDistanceRef.current = value;
      setPullDistance(value);
    };

    const updateRefreshing = (value: boolean) => {
      isPullRefreshingRef.current = value;
      if (isMountedRef.current) {
        setIsPullRefreshing(value);
      }
    };

    let pullMoveAttached = false;

    const detachPullMove = () => {
      if (!pullMoveAttached) return;
      pullMoveAttached = false;
      scrollEl.removeEventListener("touchmove", onPullTouchMove);
    };

    const onPullTouchMove = (e: TouchEvent) => {
      if (!isPullingRef.current || isPullRefreshingRef.current) {
        detachPullMove();
        return;
      }
      if (scrollEl.scrollTop > 2) {
        isPullingRef.current = false;
        detachPullMove();
        updatePullDistance(0);
        return;
      }
      if (!e.touches || e.touches.length !== 1) {
        isPullingRef.current = false;
        detachPullMove();
        updatePullDistance(0);
        return;
      }

      const deltaY = e.touches[0].clientY - pullStartY.current;
      const deltaX = e.touches[0].clientX - pullStartX.current;
      if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 6) {
        // Horizontal gesture (e.g., media carousel swipe): never hijack for pull-to-refresh.
        isPullingRef.current = false;
        detachPullMove();
        updatePullDistance(0);
        return;
      }
      if (deltaY > 0) {
        const pull = Math.min(Math.pow(deltaY, 0.82) * 2.2, 90);
        updatePullDistance(pull);
        if (deltaY > 10 && e.cancelable) {
          e.preventDefault();
        }
      } else if (deltaY < 0) {
        // User is scrolling down into the feed rather than pulling to refresh:
        // immediately detach the non-passive listener so scrolling stays unblocked.
        isPullingRef.current = false;
        detachPullMove();
        updatePullDistance(0);
      } else {
        updatePullDistance(0);
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      detachPullMove();
      if (!e.touches || e.touches.length !== 1) {
        isPullingRef.current = false;
        return;
      }
      if (scrollEl.scrollTop <= 2 && !isPullRefreshingRef.current) {
        pullStartX.current = e.touches[0].clientX;
        pullStartY.current = e.touches[0].clientY;
        isPullingRef.current = true;
        // Only attach a non-passive touchmove listener while a gesture starts at the top
        // so normal mid-feed scrolling never waits on the JS main thread.
        scrollEl.addEventListener("touchmove", onPullTouchMove, { passive: false });
        pullMoveAttached = true;
      } else {
        isPullingRef.current = false;
      }
    };

    const onTouchEnd = () => {
      detachPullMove();
      if (!isPullingRef.current) return;
      isPullingRef.current = false;

      const currentPull = pullDistanceRef.current;
      if (currentPull >= 55 && !isPullRefreshingRef.current) {
        updateRefreshing(true);
        updatePullDistance(45);
        if (typeof window !== "undefined") {
          (window as any).__xea_force_refresh = true;
        }
        Promise.resolve()
          .then(() => onRefresh())
          .catch(() => {})
          .finally(() => {
            updateRefreshing(false);
            if (isMountedRef.current) {
              updatePullDistance(0);
            }
          });
        return;
      }
      updatePullDistance(0);
    };

    scrollEl.addEventListener("touchstart", onTouchStart, { passive: true });
    scrollEl.addEventListener("touchend", onTouchEnd, { passive: true });
    scrollEl.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      isMountedRef.current = false;
      isPullingRef.current = false;
      detachPullMove();
      scrollEl.removeEventListener("touchstart", onTouchStart);
      scrollEl.removeEventListener("touchend", onTouchEnd);
      scrollEl.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [parentRef, onRefresh]);

  return {
    pullDistance,
    isPullRefreshing,
    isActivelyPulling: isPullingRef.current,
  };
}
