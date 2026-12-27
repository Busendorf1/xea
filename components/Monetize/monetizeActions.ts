import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";

export type CancelMonetizationResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      code?: string;
      status?: number;
      attemptsRemaining?: number;
      retryAfter?: number;
    };

const MONETIZE_CANCEL_PIN_ERROR_CODES = new Set([
  "PIN_REQUIRED",
  "PIN_NOT_SET",
  "NO_PIN",
  "PIN_MISMATCH",
  "INVALID_PIN",
  "PIN_INVALID",
  "PIN_LOCKED",
  "PIN_RESET_REQUIRED",
  "PIN_UNLOCK_EXPIRED",
  "PIN_CHECK_IN_PROGRESS",
  "PIN_SERVICE_UNAVAILABLE",
  "PIN_CONFIG_ERROR",
  "SECURITY_HOLD",
  "SECURITY_HOLD_ACTIVE",
]);

const MONETIZE_CANCEL_CLEAR_PIN_CODES = new Set([
  "PIN_MISMATCH",
  "INVALID_PIN",
  "PIN_INVALID",
  "PIN_LOCKED",
  "PIN_UNLOCK_EXPIRED",
  "PIN_RESET_REQUIRED",
  "PIN_NOT_SET",
  "NO_PIN",
]);

const PIN_ERROR_401_FALLBACKS: Record<string, string> = {
  PIN_UNLOCK_EXPIRED: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
  INVALID_PIN: "Incorrect 4-digit Wallet PIN. Please try again.",
  PIN_MISMATCH: "Incorrect 4-digit Wallet PIN. Please try again.",
  PIN_INVALID: "Incorrect 4-digit Wallet PIN. Please try again.",
  PIN_REQUIRED: "4-digit Wallet PIN is required to authorize this action.",
};

export function isMonetizeCancelPinError(result: {
  code?: string;
  status?: number;
  error?: string;
}): boolean {
  const code = typeof result.code === "string" ? result.code.toUpperCase().trim() : "";
  if (code && MONETIZE_CANCEL_PIN_ERROR_CODES.has(code)) return true;
  if (result.status === 401 || result.status === 429) {
    const msg = String(result.error || "").toLowerCase();
    if (msg.includes("pin") || msg.includes("unlock") || msg.includes("locked") || msg.includes("attempt")) {
      return true;
    }
  }
  if (result.status === 400 || result.status === 403 || result.status === 503) {
    const msg = String(result.error || "").toLowerCase();
    if (msg.includes("wallet pin") || msg.includes("4-digit pin") || msg.includes("unlock token")) {
      return true;
    }
  }
  return false;
}

export function shouldClearCancelPin(result: {
  code?: string;
  status?: number;
  error?: string;
}): boolean {
  const code = typeof result.code === "string" ? result.code.toUpperCase().trim() : "";
  if (code) return MONETIZE_CANCEL_CLEAR_PIN_CODES.has(code);
  return (result.status === 401 || result.status === 429) && isMonetizeCancelPinError(result);
}

export async function postCancelMonetization(payload: {
  confirmEmail?: string;
  holdConfirmed?: boolean;
  confirmText?: string;
  pin?: string;
  walletUnlockToken?: string;
}): Promise<CancelMonetizationResult> {
  try {
    const cleanPayload: Record<string, unknown> = {};
    if (payload.confirmEmail !== undefined) cleanPayload.confirmEmail = payload.confirmEmail;
    if (payload.holdConfirmed !== undefined) cleanPayload.holdConfirmed = payload.holdConfirmed;
    if (payload.confirmText !== undefined) cleanPayload.confirmText = payload.confirmText;
    const cleanPin = typeof payload.pin === "string" ? payload.pin.trim() : "";
    if (cleanPin) cleanPayload.pin = cleanPin;
    const cleanToken =
      typeof payload.walletUnlockToken === "string" ? payload.walletUnlockToken.trim() : "";
    if (cleanToken) cleanPayload.walletUnlockToken = cleanToken;

    const res = await fetch("/api/monetize/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cleanPayload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      const rawCode =
        typeof data?.code === "string" && data.code.trim()
          ? data.code.trim().toUpperCase()
          : typeof data?.error === "string" &&
            MONETIZE_CANCEL_PIN_ERROR_CODES.has(data.error.trim().toUpperCase())
          ? data.error.trim().toUpperCase()
          : typeof data?.message === "string" &&
            MONETIZE_CANCEL_PIN_ERROR_CODES.has(data.message.trim().toUpperCase())
          ? data.message.trim().toUpperCase()
          : undefined;
      const code = rawCode;
      const attemptsRemaining =
        typeof data?.attemptsRemaining === "number"
          ? data.attemptsRemaining
          : typeof data?.attemptsLeft === "number"
          ? data.attemptsLeft
          : undefined;
      const retryAfter =
        typeof data?.retryAfter === "number" ? data.retryAfter : undefined;

      let errorMsg: string;
      if (code === "PIN_NOT_SET" || code === "NO_PIN" || data?.requiresPinSetup) {
        errorMsg =
          "Wallet PIN is not set. Create a 4-digit Wallet PIN below to cancel monetization.";
      } else if (
        res.status === 503 &&
        (code === "PIN_SERVICE_UNAVAILABLE" || code === "PIN_CONFIG_ERROR")
      ) {
        const default503 =
          "Wallet PIN verification is temporarily unavailable. Please try again in a moment.";
        const raw503 = typeof data?.error === "string" ? data.error.trim() : "";
        const sanitized503 = raw503 ? toClientFriendlyError(raw503, default503) : default503;
        errorMsg =
          code === "PIN_SERVICE_UNAVAILABLE" &&
          sanitized503 === "Something went wrong, please try again."
            ? default503
            : sanitized503;
      } else {
        const pin401Fallback =
          res.status === 401 && code ? PIN_ERROR_401_FALLBACKS[code] : undefined;
        const payloadForFormatter =
          pin401Fallback &&
          typeof data?.error === "string" &&
          data.error.trim().toUpperCase() === code
            ? { ...data, error: pin401Fallback }
            : data;
        errorMsg = toClientFriendlyApiError(
          res.status,
          payloadForFormatter,
          pin401Fallback || "Something went wrong, please try again."
        );
        if (pin401Fallback && errorMsg === "Session expired. Sign in again") {
          errorMsg = pin401Fallback;
        }
        if (
          attemptsRemaining !== undefined &&
          !errorMsg.toLowerCase().includes("attempt")
        ) {
          errorMsg = `${errorMsg} (${attemptsRemaining} ${
            attemptsRemaining === 1 ? "attempt" : "attempts"
          } remaining before 45-minute lockout.)`;
        }
      }

      return {
        ok: false,
        error: errorMsg,
        ...(code ? { code } : {}),
        status: res.status,
        ...(attemptsRemaining !== undefined ? { attemptsRemaining } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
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
  initialMonetizationDisabled?: boolean;
  initialClicks?: number;
  initialAtwTier?: string;
  initialCache: {
    hasCached: boolean;
    hasCancelled?: boolean;
    monetizationDisabled?: boolean;
    isMonetized?: boolean;
    clicksCount?: number;
    atwTier?: string;
    attentionScore?: number;
  };
}) {
  const {
    isExempt,
    initialMonetized,
    initialHasCancelled,
    initialMonetizationDisabled,
    initialClicks,
    initialAtwTier,
    initialCache,
  } = params;
  const hasResolved =
    typeof initialMonetized === "boolean" ||
    typeof initialHasCancelled === "boolean" ||
    typeof initialMonetizationDisabled === "boolean" ||
    (initialCache.hasCached && typeof initialCache.isMonetized === "boolean");
  const hasCancelled =
    typeof initialHasCancelled === "boolean"
      ? initialHasCancelled
      : typeof initialCache.hasCancelled === "boolean"
      ? initialCache.hasCancelled
      : false;
  const monetizationDisabled =
    typeof initialMonetizationDisabled === "boolean"
      ? initialMonetizationDisabled
      : Boolean(initialCache.monetizationDisabled);
  const isMonetized =
    hasCancelled || monetizationDisabled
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

  return {
    hasResolved,
    hasCancelled,
    monetizationDisabled,
    isMonetized,
    attentionScore,
    clicksCount,
    atwTier,
  };
}
