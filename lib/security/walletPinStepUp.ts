const REAUTH_URL_ORIGIN = "https://paayh.com";
const DEFAULT_RETURN_TO_PATH = "/logged-in";

export const DEFAULT_PIN_RESET_REAUTH_URL =
  "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in%3FopenPinReset%3D1";

const STEP_UP_CODES = new Set(["STEP_UP_AUTH_REQUIRED", "STEP_UP_REQUIRED"]);
const STEP_UP_MESSAGE_PATTERN = /recent re-authentication required|step[- ]up.*auth/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function isStepUpAuthError(status: number | undefined, payload: unknown): boolean {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  const code = typeof obj.code === "string" ? obj.code.trim().toUpperCase() : "";
  if (STEP_UP_CODES.has(code)) {
    return true;
  }
  if (status === 403) {
    const errText = typeof obj.error === "string" ? obj.error : "";
    const msgText = typeof obj.message === "string" ? obj.message : "";
    if (STEP_UP_MESSAGE_PATTERN.test(errText) || STEP_UP_MESSAGE_PATTERN.test(msgText)) {
      return true;
    }
  }
  return false;
}

function isSafeRelativePath(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\") &&
    !CONTROL_CHAR_PATTERN.test(value)
  );
}

function sanitizePinResetReturnTo(rawReturnTo: string | null, openPinReset: boolean): string {
  const fallback = openPinReset ? `${DEFAULT_RETURN_TO_PATH}?openPinReset=1` : DEFAULT_RETURN_TO_PATH;
  if (!rawReturnTo || typeof rawReturnTo !== "string") {
    return fallback;
  }
  const trimmed = rawReturnTo.trim();
  if (!isSafeRelativePath(trimmed)) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, REAUTH_URL_ORIGIN);
    if (parsed.origin !== REAUTH_URL_ORIGIN || parsed.pathname !== DEFAULT_RETURN_TO_PATH) {
      return fallback;
    }
    if (openPinReset) {
      parsed.searchParams.set("openPinReset", "1");
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return fallback;
  }
}

export function sanitizeStepUpReauthUrl(
  rawUrl: unknown,
  options?: { openPinReset?: boolean }
): string {
  const openPinReset = options?.openPinReset !== false;
  const fallback = openPinReset
    ? DEFAULT_PIN_RESET_REAUTH_URL
    : "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";

  if (typeof rawUrl !== "string") {
    return fallback;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || !isSafeRelativePath(trimmed)) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, REAUTH_URL_ORIGIN);
    if (parsed.origin !== REAUTH_URL_ORIGIN || parsed.pathname !== "/auth/login") {
      return fallback;
    }
    const safeReturnTo = sanitizePinResetReturnTo(
      parsed.searchParams.get("returnTo"),
      openPinReset
    );
    const out = new URLSearchParams();
    out.set("prompt", "login");
    out.set("max_age", "0");
    out.set("returnTo", safeReturnTo);
    return `/auth/login?${out.toString()}`;
  } catch {
    return fallback;
  }
}
