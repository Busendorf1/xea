"use client";

import { useState, useEffect, useCallback, useRef, RefObject } from "react";

export function useFeedScrollTop(
  parentRef: RefObject<HTMLDivElement | null>,
  contentVersion: number = 0
) {
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [isScrollingUp, setIsScrollingUp] = useState(false);
  const [isAtEndOfFeed, setIsAtEndOfFeed] = useState(false);
  const lastTopRef = useRef(0);

  useEffect(() => {
    const scrollEl = parentRef.current?.parentElement;
    const target: HTMLElement | Window | null =
      scrollEl || (typeof window !== "undefined" ? window : null);
    if (!target) return;

    const evaluate = () => {
      const useContainer = Boolean(
        scrollEl && scrollEl.scrollHeight > scrollEl.clientHeight + 4
      );
      const top = useContainer && scrollEl
        ? scrollEl.scrollTop
        : typeof window !== "undefined"
        ? window.scrollY || document.documentElement.scrollTop || 0
        : 0;
      const viewHeight = useContainer && scrollEl
        ? scrollEl.clientHeight
        : typeof window !== "undefined"
        ? window.innerHeight || 0
        : 0;
      const scrollHeight = useContainer && scrollEl
        ? scrollEl.scrollHeight
        : typeof document !== "undefined"
        ? document.documentElement.scrollHeight || 0
        : 0;

      const diff = top - lastTopRef.current;
      if (Math.abs(diff) > 6) {
        const up = diff < 0 && top > 8;
        setIsScrollingUp((prev) => (prev === up ? prev : up));
        lastTopRef.current = top;
      }

      const shouldShowTop = top > 360;
      setShowScrollTop((prev) => (prev === shouldShowTop ? prev : shouldShowTop));

      const atEnd = scrollHeight > 0 && top + viewHeight >= scrollHeight - 64;
      setIsAtEndOfFeed((prev) => (prev === atEnd ? prev : atEnd));
    };

    evaluate();

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        evaluate();
      });
    };

    target.addEventListener("scroll", onScroll, { passive: true });
    if (scrollEl && typeof window !== "undefined") {
      window.addEventListener("scroll", onScroll, { passive: true });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("resize", onScroll, { passive: true });
    }
    return () => {
      target.removeEventListener("scroll", onScroll);
      if (scrollEl && typeof window !== "undefined") {
        window.removeEventListener("scroll", onScroll);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onScroll);
      }
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [parentRef, contentVersion]);

  const handleScrollToTop = useCallback(() => {
    const scrollEl = parentRef.current?.parentElement;
    if (scrollEl && scrollEl.scrollTop > 0) {
      scrollEl.scrollTo({ top: 0, behavior: "smooth" });
    }
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [parentRef]);

  return { showScrollTop, handleScrollToTop, isScrollingUp, isAtEndOfFeed };
}
