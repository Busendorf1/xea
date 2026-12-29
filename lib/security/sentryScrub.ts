import type { Breadcrumb, ErrorEvent } from "@sentry/nextjs";

export const EMAIL_RE = /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+(?:@|%40)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi;
export const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
export const BASIC_AUTH_RE = /(?<![A-Za-z0-9_])[Bb][Aa][Ss][Ii][Cc]\s+(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/=]{6,}/g;
export const SENSITIVE_KEY_NAMES =
  "authorization|proxy-authorization|proxy_authorization|cookie|set-cookie|x-user-authorization|x-korapay-signature|x-webhook-secret|x-supabase-webhook-secret|x-xea-signature-256|x-xea-signature-384|x-cron-secret|x-api-key|apikey|api_key|pin|walletpin|currentpin|newpin|confirmpin|passphrase|password|secret|client_secret|clientsecret|kora_secret|korasecret|webhook_secret|webhooksecret|token|access_token|accesstoken|refresh_token|refreshtoken|id_token|idtoken|auth_token|authtoken|session_token|sessiontoken|otp|cvv|card_number|cardnumber|session|session_id|sessionid|phone|phone_number|phonenumber|email|user_email|useremail|accountnumber|account_number|bvn|nin";
export const SENSITIVE_KEY_RE = new RegExp(`^(?:${SENSITIVE_KEY_NAMES})$`, "i");
export const SENSITIVE_HEADER_KV_RE = new RegExp(
  `(\\b(?:cookie|set-cookie)[ \\t]*:[ \\t]*)(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|(?:[^\\r\\n"]|"(?!\\s*[,}\\]]|\\s*$))+)|(\\b(?:authorization|proxy-authorization|proxy_authorization|x-user-authorization|x-korapay-signature|x-webhook-secret|x-supabase-webhook-secret|x-xea-signature-256|x-xea-signature-384|x-cron-secret|x-api-key|apikey|api_key)[ \\t]*:(?![ \\t]*(?:Bearer|Basic)[ \\t]+\\[REDACTED\\][ \\t]*(?:[,;\\r\\n]|"(?=\\s*[,}\\]]|\\s*$)|$))[ \\t]*)(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|(?:[^\\r\\n,;"]|"(?!\\s*[,}\\]]|\\s*$))+)`,
  "gi"
);
export const SENSITIVE_KV_RE = new RegExp(
  `((?:\\b|(?<=_))(?:${SENSITIVE_KEY_NAMES})=)(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|(?:\\\\(?!")|[^\\s&;"\\\\])+)`,
  "gi"
);
export const SENSITIVE_JSON_KV_RE = new RegExp(
  `("(?:${SENSITIVE_KEY_NAMES})"\\s*:\\s*)(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|[^,}\\]]+)`,
  "gi"
);
export const SENSITIVE_ESCAPED_JSON_KV_RE = new RegExp(
  `(\\\\"(?:${SENSITIVE_KEY_NAMES})\\\\"\\s*:\\s*)(?:\\\\"(?:\\\\\\\\\\\\\\\\|\\\\\\\\\\\\"|\\\\\\\\[^"\\\\\\\\]|\\\\(?!")[^\\\\\\\\]|[^\\\\\\\\])*(?:\\\\"|$)|[^,}\\]\\s]+)`,
  "gi"
);
const MAX_SCRUB_DEPTH = 6;

export function replaceSensitiveHeaderKv(
  _match: string,
  cookiePrefix: string | undefined,
  headerPrefix: string | undefined
): string {
  return `${cookiePrefix ?? headerPrefix}[REDACTED]`;
}

export function replaceSensitiveKv(match: string, prefix: string): string {
  return match.charAt(prefix.length) === '"' ? `${prefix}"[REDACTED]"` : `${prefix}[REDACTED]`;
}

export function scrubText(input: unknown): unknown {
  if (typeof input !== "string") return input;
  let out = input
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(BASIC_AUTH_RE, "Basic [REDACTED]");
  if (out.includes("@") || /%40/i.test(out)) {
    out = out.replace(EMAIL_RE, "[EMAIL_REDACTED]");
  }
  return out
    .replace(SENSITIVE_HEADER_KV_RE, replaceSensitiveHeaderKv)
    .replace(SENSITIVE_KV_RE, replaceSensitiveKv)
    .replace(SENSITIVE_JSON_KV_RE, '$1"[REDACTED]"')
    .replace(SENSITIVE_ESCAPED_JSON_KV_RE, '$1\\"[REDACTED]\\"');
}

function scrubValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === "string") {
    return scrubText(value);
  }
  if (!value || typeof value !== "object") {
    return value;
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
  if (depth >= MAX_SCRUB_DEPTH) {
    return "[MAX_DEPTH_REDACTED]";
  }
  if (seen.has(value)) {
    return "[CIRCULAR]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubValue(item, seen, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubValue(v, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function scrubRequestData(data: unknown): unknown {
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return JSON.stringify(scrubValue(parsed, new WeakSet<object>(), 0));
      } catch {
        // Fall through to regex redaction for truncated/non-JSON payloads
      }
    }
    return scrubText(data);
  }
  return scrubValue(data, new WeakSet<object>(), 0);
}

function scrubQueryString(qs: unknown): unknown {
  if (typeof qs === "string") return String(scrubText(qs));
  if (Array.isArray(qs)) {
    return qs.map((entry) => {
      if (Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === "string") {
        return [entry[0], SENSITIVE_KEY_RE.test(entry[0]) ? "[REDACTED]" : scrubValue(entry[1], new WeakSet<object>(), 0)];
      }
      return scrubValue(entry, new WeakSet<object>(), 0);
    });
  }
  if (qs && typeof qs === "object") {
    return scrubRecord(qs as Record<string, unknown>);
  }
  return qs;
}

export function scrubRecord(
  obj: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!obj || typeof obj !== "object") return obj;
  return scrubValue(obj, new WeakSet<object>(), 0) as Record<string, unknown>;
}

export function scrubSentryEvent<T extends ErrorEvent>(event: T): T {
  if (event.user) {
    event.user = event.user.id ? { id: String(event.user.id) } : undefined;
  }
  if (event.message) {
    event.message = String(scrubText(event.message));
  }
  if (event.request) {
    if (event.request.headers) {
      event.request.headers = scrubRecord(
        event.request.headers as Record<string, unknown>
      ) as Record<string, string>;
    }
    if (event.request.cookies) {
      event.request.cookies = {};
    }
    if (typeof event.request.url === "string") {
      event.request.url = String(scrubText(event.request.url));
    }
    if (event.request.query_string !== undefined && event.request.query_string !== null) {
      event.request.query_string = scrubQueryString(event.request.query_string) as typeof event.request.query_string;
    }
    if (event.request.data !== undefined && event.request.data !== null) {
      event.request.data = scrubRequestData(event.request.data);
    }
  }
  if (event.extra) {
    event.extra = scrubRecord(event.extra);
  }
  if (event.tags) {
    event.tags = scrubRecord(event.tags as Record<string, unknown>) as typeof event.tags;
  }
  if (event.contexts) {
    event.contexts = scrubRecord(event.contexts as Record<string, unknown>) as typeof event.contexts;
  }
  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs.map((bc) => scrubSentryBreadcrumb(bc));
  }
  if (event.exception?.values) {
    event.exception.values = event.exception.values.map((ex) => ({
      ...ex,
      value: typeof ex.value === "string" ? String(scrubText(ex.value)) : ex.value,
    }));
  }
  return event;
}

export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return {
    ...breadcrumb,
    message:
      typeof breadcrumb.message === "string"
        ? String(scrubText(breadcrumb.message))
        : breadcrumb.message,
    data: scrubRecord(breadcrumb.data),
  };
}
