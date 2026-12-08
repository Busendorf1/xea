"use client";

import { useEffect, useState } from "react";

export type FoldablePosture =
  | "standard"
  | "dual-horizontal"
  | "dual-vertical"
  | "cover-compact";

export interface FoldableViewportState {
  posture: FoldablePosture;
  segmentCount: number;
  isFoldable: boolean;
}

interface ViewportSegmentRect {
  x?: number;
  y?: number;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

const DEFAULT_STATE: FoldableViewportState = {
  posture: "standard",
  segmentCount: 1,
  isFoldable: false,
};

function safeMatchMedia(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  try {
    return window.matchMedia(query);
  } catch {
    return null;
  }
}

export function detectFoldableViewport(): FoldableViewportState {
  if (typeof window === "undefined") {
    return DEFAULT_STATE;
  }

  const segments: ViewportSegmentRect[] | undefined = (
    window as unknown as { viewport?: { segments?: ViewportSegmentRect[] } }
  ).viewport?.segments;

  const apiSegmentCount = Array.isArray(segments) && segments.length > 0 ? segments.length : 1;
  const horizontalMql = safeMatchMedia("(horizontal-viewport-segments: 2)");
  const verticalMql = safeMatchMedia("(vertical-viewport-segments: 2)");

  const isHorizontalDual = Boolean(horizontalMql?.matches);
  const isVerticalDual = Boolean(verticalMql?.matches);

  if (isHorizontalDual) {
    return {
      posture: "dual-horizontal",
      segmentCount: Math.max(apiSegmentCount, 2),
      isFoldable: true,
    };
  }

  if (isVerticalDual) {
    return {
      posture: "dual-vertical",
      segmentCount: Math.max(apiSegmentCount, 2),
      isFoldable: true,
    };
  }

  if (apiSegmentCount > 1 && segments) {
    const first = segments[0] ?? {};
    const second = segments[1] ?? {};
    const firstX = first.x ?? first.left ?? 0;
    const secondX = second.x ?? second.left ?? 0;
    const firstY = first.y ?? first.top ?? 0;
    const secondY = second.y ?? second.top ?? 0;

    const posture: FoldablePosture =
      secondY > firstY && secondX === firstX ? "dual-vertical" : "dual-horizontal";

    return {
      posture,
      segmentCount: apiSegmentCount,
      isFoldable: true,
    };
  }

  const width = window.innerWidth || document.documentElement?.clientWidth || 0;
  const height = window.innerHeight || document.documentElement?.clientHeight || 0;
  if ((width > 0 && width <= 380) || (height > 0 && height <= 480)) {
    return {
      posture: "cover-compact",
      segmentCount: 1,
      isFoldable: true,
    };
  }

  return DEFAULT_STATE;
}

/**
 * Detects foldable dual-screen postures (W3C Viewport Segments API & CSS segment media queries)
 * as well as compact flip-phone cover screens (<= 380px width or <= 480px height).
 */
export function useFoldableViewport(): FoldableViewportState {
  const [state, setState] = useState<FoldableViewportState>(DEFAULT_STATE);

  useEffect(() => {
    const update = () => {
      const next = detectFoldableViewport();
      setState((prev) =>
        prev.posture === next.posture &&
        prev.segmentCount === next.segmentCount &&
        prev.isFoldable === next.isFoldable
          ? prev
          : next
      );
    };

    update();

    const horizontalMql = safeMatchMedia("(horizontal-viewport-segments: 2)");
    const verticalMql = safeMatchMedia("(vertical-viewport-segments: 2)");

    window.addEventListener("resize", update, { passive: true });
    window.addEventListener("orientationchange", update, { passive: true });
    horizontalMql?.addEventListener?.("change", update);
    verticalMql?.addEventListener?.("change", update);

    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
      horizontalMql?.removeEventListener?.("change", update);
      verticalMql?.removeEventListener?.("change", update);
    };
  }, []);

  return state;
}

export default useFoldableViewport;
