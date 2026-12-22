import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import * as Sentry from "@sentry/nextjs";

export interface LogRequestContext {
  requestId: string;
  route?: string;
}

const requestContextStorage = new AsyncLocalStorage<LogRequestContext>();

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|x-user-authorization|password|passphrase|pin|walletpin|currentpin|newpin|confirmpin|token|access_token|refresh_token|id_token|secret|client_secret|apikey|api_key|accountnumber|account_number|bvn|nin|phone|email|user_email)$/i;

export function hashEmailForTelemetry(email: string | null | undefined): string | undefined {
  const clean = String(email || "").toLowerCase().trim();
  if (!clean) return undefined;
  return `u_${crypto.createHash("sha256").update(clean).digest("hex").slice(0, 16)}`;
}

export function redactPiiString(input: string): string {
  return input
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(EMAIL_RE, (match) => hashEmailForTelemetry(match) || "[EMAIL_REDACTED]")
    .replace(/(\b(?:pin|passphrase|secret|token)=)[^\s&;]+/gi, "$1[REDACTED]");
}

export function redactPiiValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[MAX_DEPTH]";
  if (typeof value === "string") return redactPiiString(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactPiiString(value.message || ""),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactPiiValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = k.toLowerCase().includes("email") && typeof v === "string"
          ? hashEmailForTelemetry(v) || "[REDACTED]"
          : "[REDACTED]";
      } else {
        out[k] = redactPiiValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function runWithRequestContext<T>(ctx: LogRequestContext, fn: () => T): T {
  return requestContextStorage.run(ctx, fn);
}

export function getRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

function writeStructuredLog(
  level: "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>
): void {
  const store = requestContextStorage.getStore();
  const payload = {
    ts: new Date().toISOString(),
    level,
    msg: redactPiiString(message),
    ...(store?.requestId ? { requestId: store.requestId } : {}),
    ...(store?.route ? { route: store.route } : {}),
    ...(meta ? (redactPiiValue(meta) as Record<string, unknown>) : {}),
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function logInfo(message: string, meta?: Record<string, unknown>): void {
  writeStructuredLog("info", message, meta);
}

export function logWarn(message: string, meta?: Record<string, unknown>): void {
  writeStructuredLog("warn", message, meta);
}

export function logError(message: string, meta?: Record<string, unknown>): void {
  writeStructuredLog("error", message, meta);
}

export function captureApiException(
  error: unknown,
  context?: {
    route?: string;
    email?: string;
    reference?: string;
    extra?: Record<string, any>;
  }
) {
  const userHash = hashEmailForTelemetry(context?.email);
  const requestId = getRequestId();
  writeStructuredLog("error", `API error on ${context?.route || "unknown"}`, {
    route: context?.route || "unknown",
    ...(userHash ? { userHash } : {}),
    ...(context?.reference ? { reference: context.reference } : {}),
    ...(context?.extra ? { extra: context.extra } : {}),
    error,
  });

  if (process.env.NEXT_PUBLIC_SENTRY_DSN || process.env.SENTRY_DSN) {
    Sentry.withScope((scope) => {
      if (context?.route) scope.setTag("route", context.route);
      if (requestId) scope.setTag("requestId", requestId);
      // Never send raw email addresses to Sentry
      if (userHash) scope.setUser({ id: userHash });
      if (context?.reference) scope.setTag("reference", context.reference);
      if (context?.extra) {
        scope.setExtras(redactPiiValue(context.extra) as Record<string, unknown>);
      }

      if (error instanceof Error) {
        Sentry.captureException(error);
      } else {
        Sentry.captureMessage(redactPiiString(String(error)), "error");
      }
    });
  }
}
