"use client";

import React, { useEffect, useRef, useState } from "react";
import styles from "./RevealOnScrollCard.module.css";

interface RevealOnScrollCardProps {
  index: number;
  children: React.ReactNode;
}

/**
 * Reveals Ad Manager cards (ads and highlights) smoothly as they enter the viewport on scroll.
 */
export default function RevealOnScrollCard({ index, children }: RevealOnScrollCardProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [revealed, setRevealed] = useState(index === 0);

  useEffect(() => {
    if (index === 0) {
      const raf = requestAnimationFrame(() => setRevealed(true));
      return () => cancelAnimationFrame(raf);
    }

    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setRevealed(true);
      return;
    }

    const scrollParent = el.closest("main");
    const hasScrollRoot = Boolean(
      scrollParent &&
        typeof window !== "undefined" &&
        /(auto|scroll)/i.test(window.getComputedStyle(scrollParent).overflowY || "")
    );

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setRevealed(true);
            observer.disconnect();
            break;
          }
        }
      },
      {
        root: hasScrollRoot ? scrollParent : null,
        threshold: 0.08,
        rootMargin: "0px 0px -24px 0px",
      }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [index]);

  return (
    <div
      ref={ref}
      className={`${styles.revealCard} ${revealed ? styles.revealCardVisible : ""}`}
    >
      {children}
    </div>
  );
}
