import * as Sentry from "@sentry/nextjs";

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

function scrubText(input: unknown): unknown {
  if (typeof input !== "string") return input;
  return input
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(EMAIL_RE, "[EMAIL_REDACTED]")
    .replace(/(\b(?:pin|passphrase|secret|token|phone|accountNumber|account_number)=)[^\s&;]+/gi, "$1[REDACTED]");
}

function scrubRecord(obj: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!obj || typeof obj !== "object") return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/^(authorization|cookie|set-cookie|x-user-authorization|pin|passphrase|password|secret|token|phone|email|user_email|accountnumber|account_number|bvn|nin)$/i.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = scrubText(v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = scrubRecord(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  if (event.user) {
    event.user = event.user.id ? { id: String(event.user.id) } : undefined;
  }
  if (event.message) {
    event.message = String(scrubText(event.message));
  }
  if (event.request) {
    if (event.request.headers) {
      event.request.headers = scrubRecord(event.request.headers as Record<string, unknown>) as Record<string, string>;
    }
    if (event.request.cookies) {
      event.request.cookies = {};
    }
    if (typeof event.request.url === "string") {
      event.request.url = String(scrubText(event.request.url));
    }
    if (typeof event.request.query_string === "string") {
      event.request.query_string = String(scrubText(event.request.query_string));
    }
    if (event.request.data && typeof event.request.data === "object") {
      event.request.data = scrubRecord(event.request.data as Record<string, unknown>);
    }
  }
  if (event.extra) {
    event.extra = scrubRecord(event.extra);
  }
  if (event.exception?.values) {
    event.exception.values = event.exception.values.map((ex) => ({
      ...ex,
      value: typeof ex.value === "string" ? String(scrubText(ex.value)) : ex.value,
    }));
  }
  return event;
}

function scrubBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb {
  return {
    ...breadcrumb,
    message: typeof breadcrumb.message === "string" ? String(scrubText(breadcrumb.message)) : breadcrumb.message,
    data: scrubRecord(breadcrumb.data),
  };
}

function tracesSampler(samplingContext: { name?: string; attributes?: Record<string, unknown> }): number {
  const name = String(samplingContext?.name || "");
  if (/\/api\/(livez|readyz|health)\b/i.test(name)) return 0;
  if (process.env.NODE_ENV !== "production") return 1.0;
  if (/\/api\/seen\b/i.test(name)) return 0.0001;
  return 0.005;
}

export async function register() {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN || process.env.SENTRY_DSN;
  if (process.env.NEXT_RUNTIME === "nodejs") {
    Sentry.init({
      dsn,
      tracesSampleRate: process.env.NODE_ENV === "production" ? 0.005 : 1.0,
      tracesSampler,
      sendDefaultPii: false,
      beforeSend: (event) => scrubEvent(event),
      beforeBreadcrumb: scrubBreadcrumb,
      debug: false,
    });
    // NOTE: Background impression flush worker runs exclusively in the dedicated worker process
    // (`scripts/run-worker.ts` / `lib/workers/lifecycle.ts`), NOT inside web server pods.
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    Sentry.init({
      dsn,
      tracesSampleRate: process.env.NODE_ENV === "production" ? 0.005 : 1.0,
      tracesSampler,
      sendDefaultPii: false,
      beforeSend: (event) => scrubEvent(event),
      beforeBreadcrumb: scrubBreadcrumb,
      debug: false,
    });
  }
}

export const onRequestError = Sentry.captureRequestError;
