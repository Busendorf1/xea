"use client";

import { useState, useEffect, useCallback, RefObject } from "react";

export function useFeedScrollTop(parentRef: RefObject<HTMLDivElement | null>) {
  const [showScrollTop, setShowScrollTop] = useState(false);

  useEffect(() => {
    const scrollEl = parentRef.current?.parentElement;
    const target: HTMLElement | Window | null =
      scrollEl || (typeof window !== "undefined" ? window : null);
    if (!target) return;

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const top =
          scrollEl && scrollEl.scrollTop > 0
            ? scrollEl.scrollTop
            : typeof window !== "undefined"
            ? window.scrollY || document.documentElement.scrollTop || 0
            : 0;
        const shouldShow = top > 360;
        setShowScrollTop((prev) => (prev === shouldShow ? prev : shouldShow));
      });
    };

    target.addEventListener("scroll", onScroll, { passive: true });
    if (scrollEl && typeof window !== "undefined") {
      window.addEventListener("scroll", onScroll, { passive: true });
    }
    return () => {
      target.removeEventListener("scroll", onScroll);
      if (scrollEl && typeof window !== "undefined") {
        window.removeEventListener("scroll", onScroll);
      }
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [parentRef]);

  const handleScrollToTop = useCallback(() => {
    const scrollEl = parentRef.current?.parentElement;
    if (scrollEl && scrollEl.scrollTop > 0) {
      scrollEl.scrollTo({ top: 0, behavior: "smooth" });
    }
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [parentRef]);

  return { showScrollTop, handleScrollToTop };
}
