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
    } else {
      out[k] = v;
    }
  }
  return out;
}

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  tracesSampleRate: process.env.NODE_ENV === "production" ? 0.005 : 1.0,
  sendDefaultPii: false,
  debug: false,
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 0,
  beforeSend(event) {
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
      if (event.request.cookies) event.request.cookies = {};
      if (typeof event.request.url === "string") {
        event.request.url = String(scrubText(event.request.url));
      }
      if (typeof event.request.query_string === "string") {
        event.request.query_string = String(scrubText(event.request.query_string));
      }
    }
    if (event.extra) event.extra = scrubRecord(event.extra);
    if (event.exception?.values) {
      event.exception.values = event.exception.values.map((ex) => ({
        ...ex,
        value: typeof ex.value === "string" ? String(scrubText(ex.value)) : ex.value,
      }));
    }
    return event;
  },
  beforeBreadcrumb(breadcrumb) {
    return {
      ...breadcrumb,
      message: typeof breadcrumb.message === "string" ? String(scrubText(breadcrumb.message)) : breadcrumb.message,
      data: scrubRecord(breadcrumb.data),
    };
  },
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
