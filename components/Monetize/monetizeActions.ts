import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";

export async function postCancelMonetization(payload: {
  confirmEmail?: string;
  holdConfirmed?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch("/api/monetize/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      return {
        ok: false,
        error: toClientFriendlyApiError(res.status, data, "Something went wrong, please try again."),
      };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: toClientFriendlyError(err) };
  }
}

export async function postResumeMonetization(): Promise<
  { ok: true } | { ok: false; error: string }
> {
  try {
    const res = await fetch("/api/monetize/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return { ok: true };
    }
    return {
      ok: false,
      error: toClientFriendlyApiError(res.status, data, "Something went wrong, please try again."),
    };
  } catch (err: any) {
    return { ok: false, error: toClientFriendlyError(err) };
  }
}

export function dispatchMonetizationStatusChanged(detail: {
  isMonetized: boolean;
  hasCancelled: boolean;
  clicksCount: number;
}): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("xea:monetization-status-changed", { detail }));
  }
}

export function startHoldTimer(
  onProgress: (progress: number) => void,
  onComplete: () => void,
  durationMs = 2000
): ReturnType<typeof setInterval> {
  const startTime = Date.now();
  const id = setInterval(() => {
    const elapsed = Date.now() - startTime;
    const progress = Math.min(100, (elapsed / durationMs) * 100);
    onProgress(progress);
    if (elapsed >= durationMs) {
      clearInterval(id);
      onComplete();
    }
  }, 25);
  return id;
}

export function resolveInitialMonetizeState(params: {
  isExempt: boolean;
  initialMonetized?: boolean;
  initialHasCancelled?: boolean;
  initialClicks?: number;
  initialAtwTier?: string;
  initialCache: {
    hasCached: boolean;
    hasCancelled?: boolean;
    isMonetized?: boolean;
    clicksCount?: number;
    atwTier?: string;
    attentionScore?: number;
  };
}) {
  const { isExempt, initialMonetized, initialHasCancelled, initialClicks, initialAtwTier, initialCache } = params;
  const hasResolved =
    typeof initialMonetized === "boolean" ||
    typeof initialHasCancelled === "boolean" ||
    (initialCache.hasCached && typeof initialCache.isMonetized === "boolean");
  const hasCancelled =
    typeof initialHasCancelled === "boolean"
      ? initialHasCancelled
      : typeof initialCache.hasCancelled === "boolean"
      ? initialCache.hasCancelled
      : false;
  const isMonetized = hasCancelled
    ? false
    : isExempt
    ? true
    : typeof initialMonetized === "boolean"
    ? initialMonetized
    : typeof initialCache.isMonetized === "boolean"
    ? initialCache.isMonetized
    : typeof initialClicks === "number"
    ? initialClicks >= 500
    : typeof initialCache.clicksCount === "number"
    ? initialCache.clicksCount >= 500
    : false;
  const attentionScore =
    typeof initialCache.attentionScore === "number" ? initialCache.attentionScore : 0.1;
  const hasInitial = typeof initialClicks === "number";
  const hasCached = typeof initialCache.clicksCount === "number";
  const clicksCount =
    hasInitial && hasCached
      ? hasCancelled
        ? initialClicks!
        : Math.max(initialClicks!, initialCache.clicksCount!)
      : hasInitial
      ? initialClicks!
      : hasCached
      ? initialCache.clicksCount!
      : 0;
  const atwTier = isExempt
    ? "Unlimited"
    : initialAtwTier || initialCache.atwTier || "ATW1";

  return { hasResolved, hasCancelled, isMonetized, attentionScore, clicksCount, atwTier };
}
