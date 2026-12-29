import * as Sentry from "@sentry/nextjs";
import { scrubSentryBreadcrumb, scrubSentryEvent } from "@/lib/security/sentryScrub";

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
      beforeSend: (event) => scrubSentryEvent(event),
      beforeBreadcrumb: scrubSentryBreadcrumb,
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
      beforeSend: (event) => scrubSentryEvent(event),
      beforeBreadcrumb: scrubSentryBreadcrumb,
      debug: false,
    });
  }
}

export const onRequestError = Sentry.captureRequestError;
