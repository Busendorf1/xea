/**
 * Edge-Runtime-compatible per-request nonce Content-Security-Policy builder.
 *
 * Next.js 15 static `headers()` in `next.config.ts` cannot emit per-request nonces,
 * so `middleware.ts` generates a fresh nonce per request, forwards it via `x-nonce`,
 * and sets the resulting `Content-Security-Policy` response header.
 */

export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function tryParseOrigin(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function toWsOrigin(httpOrigin: string): string | null {
  try {
    const parsed = new URL(httpOrigin);
    if (parsed.protocol === "https:") return `wss://${parsed.host}`;
    if (parsed.protocol === "http:") return `ws://${parsed.host}`;
    return null;
  } catch {
    return null;
  }
}

function unique(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (!val) continue;
    const clean = val.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export interface BuildCspOptions {
  isProd?: boolean;
  supabaseUrl?: string | null;
  r2PublicUrl?: string | null;
  storageCdnUrl?: string | null;
  auth0Domain?: string | null;
  sentryDsn?: string | null;
}

export function buildContentSecurityPolicy(
  nonce: string,
  options: BuildCspOptions = {}
): string {
  const isProd = options.isProd ?? process.env.NODE_ENV === "production";

  const supabaseOrigin = tryParseOrigin(
    options.supabaseUrl ?? process.env.NEXT_PUBLIC_SUPABASE_URL
  );
  const supabaseWsOrigin = supabaseOrigin ? toWsOrigin(supabaseOrigin) : null;

  const r2Origin = tryParseOrigin(
    options.r2PublicUrl ??
      process.env.R2_PUBLIC_URL ??
      process.env.NEXT_PUBLIC_R2_PUBLIC_URL
  );

  const cdnOrigin = tryParseOrigin(
    options.storageCdnUrl ??
      process.env.NEXT_STORAGE_CDN_URL ??
      process.env.NEXT_PUBLIC_STORAGE_CDN_URL
  );

  const auth0Origin = tryParseOrigin(
    options.auth0Domain ??
      process.env.AUTH0_DOMAIN ??
      process.env.AUTH0_ISSUER_BASE_URL
  );

  const sentryOrigin = tryParseOrigin(
    options.sentryDsn ?? process.env.NEXT_PUBLIC_SENTRY_DSN
  );

  const devHttp = isProd ? [] : ["http://localhost:*", "http://127.0.0.1:*"];
  const devWs = isProd ? [] : ["ws://localhost:*", "ws://127.0.0.1:*"];

  const scriptSrc = unique([
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    ...(isProd ? [] : ["'unsafe-eval'"]),
    "https://challenges.cloudflare.com",
    "https://cdn.auth0.com",
  ]);

  const imgSrc = unique([
    "'self'",
    "data:",
    "blob:",
    "https://paayh.com",
    "https://*.paayh.com",
    "https://*.supabase.co",
    "https://*.supabase.in",
    supabaseOrigin,
    "https://*.r2.dev",
    "https://*.r2.cloudflarestorage.com",
    r2Origin,
    cdnOrigin,
    "https://*.googleusercontent.com",
    "https://*.gravatar.com",
    "https://images.unsplash.com",
    "https://challenges.cloudflare.com",
    "https://*.auth0.com",
    auth0Origin,
    ...devHttp,
  ]);

  const mediaSrc = unique([
    "'self'",
    "blob:",
    "data:",
    "https://paayh.com",
    "https://*.paayh.com",
    "https://*.supabase.co",
    "https://*.supabase.in",
    supabaseOrigin,
    "https://*.r2.dev",
    "https://*.r2.cloudflarestorage.com",
    r2Origin,
    cdnOrigin,
    ...devHttp,
  ]);

  const connectSrc = unique([
    "'self'",
    "https://paayh.com",
    "https://*.paayh.com",
    "https://*.supabase.co",
    "wss://*.supabase.co",
    "https://*.supabase.in",
    "wss://*.supabase.in",
    supabaseOrigin,
    supabaseWsOrigin,
    "https://*.r2.dev",
    "https://*.r2.cloudflarestorage.com",
    r2Origin,
    cdnOrigin,
    "https://*.auth0.com",
    auth0Origin,
    "https://api.korapay.com",
    "https://checkout.korapay.com",
    "https://test-checkout.korapay.com",
    "https://challenges.cloudflare.com",
    "https://*.sentry.io",
    "https://*.ingest.sentry.io",
    "https://*.ingest.us.sentry.io",
    "https://*.ingest.de.sentry.io",
    sentryOrigin,
    "https://api.bigdatacloud.net",
    "https://ipwho.is",
    ...devHttp,
    ...devWs,
  ]);

  const frameSrc = unique([
    "'self'",
    "https://challenges.cloudflare.com",
    "https://checkout.korapay.com",
    "https://test-checkout.korapay.com",
  ]);

  const formAction = unique([
    "'self'",
    "https://*.auth0.com",
    auth0Origin,
  ]);

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgSrc.join(" ")}`,
    `media-src ${mediaSrc.join(" ")}`,
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(" ")}`,
    `frame-src ${frameSrc.join(" ")}`,
    "frame-ancestors 'none'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${formAction.join(" ")}`,
    ...(isProd ? ["upgrade-insecure-requests"] : []),
  ];

  return `${directives.join("; ")};`;
}
