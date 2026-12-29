import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import * as Sentry from "@sentry/nextjs";
import {
  BASIC_AUTH_RE,
  BEARER_RE,
  EMAIL_RE,
  replaceSensitiveHeaderKv,
  replaceSensitiveKv,
  SENSITIVE_ESCAPED_JSON_KV_RE,
  SENSITIVE_HEADER_KV_RE,
  SENSITIVE_JSON_KV_RE,
  SENSITIVE_KEY_RE,
  SENSITIVE_KV_RE,
} from "./security/sentryScrub";

export interface LogRequestContext {
  requestId: string;
  route?: string;
}

const requestContextStorage = new AsyncLocalStorage<LogRequestContext>();

export function hashEmailForTelemetry(email: string | null | undefined): string | undefined {
  const clean = String(email || "").toLowerCase().trim();
  if (!clean) return undefined;
  return `u_${crypto.createHash("sha256").update(clean).digest("hex").slice(0, 16)}`;
}

export function redactPiiString(input: string): string {
  let out = input
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(BASIC_AUTH_RE, "Basic [REDACTED]");
  if (out.includes("@") || /%40/i.test(out)) {
    out = out.replace(
      EMAIL_RE,
      (match) => hashEmailForTelemetry(match.replace(/%40/gi, "@")) || "[EMAIL_REDACTED]"
    );
  }
  return out
    .replace(SENSITIVE_HEADER_KV_RE, replaceSensitiveHeaderKv)
    .replace(SENSITIVE_KV_RE, replaceSensitiveKv)
    .replace(SENSITIVE_JSON_KV_RE, '$1"[REDACTED]"')
    .replace(SENSITIVE_ESCAPED_JSON_KV_RE, '$1\\"[REDACTED]\\"');
}

function redactPiiValueInner(value: unknown, seen: WeakSet<object>, depth: number): unknown {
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
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
  ) {
    return "[BINARY_REDACTED]";
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.slice(0, 25).map((item) => redactPiiValueInner(item, seen, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
        if (SENSITIVE_KEY_RE.test(k)) {
          out[k] =
            k.toLowerCase().includes("email") && typeof v === "string"
              ? hashEmailForTelemetry(v.replace(/%40/gi, "@")) || "[REDACTED]"
              : "[REDACTED]";
        } else {
          out[k] = redactPiiValueInner(v, seen, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

export function redactPiiValue(value: unknown, depth = 0): unknown {
  return redactPiiValueInner(value, new WeakSet<object>(), depth);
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
