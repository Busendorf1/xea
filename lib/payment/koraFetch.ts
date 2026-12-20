// lib/payment/koraFetch.ts
import { fetch as undiciFetch, ProxyAgent } from "undici";

const PROXY_FAIL_THRESHOLD = 3;
const PROXY_OPEN_MS = 60_000;
const DEFAULT_FALLBACK_PROXY_TIMEOUT_MS = 4_000;

let cachedProxyUrl = "";
let cachedDispatcher: ProxyAgent | undefined;
let proxyConsecutiveFailures = 0;
let proxyOpenUntil = 0;

function recordProxyFailure(proxyUrl: string): void {
  if (proxyUrl && proxyUrl !== cachedProxyUrl) {
    cachedProxyUrl = proxyUrl;
    cachedDispatcher = undefined;
    proxyConsecutiveFailures = 0;
    proxyOpenUntil = 0;
  }
  proxyConsecutiveFailures += 1;
  if (proxyConsecutiveFailures >= PROXY_FAIL_THRESHOLD) {
    proxyOpenUntil = Date.now() + PROXY_OPEN_MS;
    console.warn(
      `⚠️ Kora proxy circuit breaker open for ${PROXY_OPEN_MS / 1000}s after ${proxyConsecutiveFailures} consecutive failures; routing read-only calls directly.`
    );
  }
}

function recordProxySuccess(): void {
  proxyConsecutiveFailures = 0;
  proxyOpenUntil = 0;
}

function getKoraProxyDispatcher(): ProxyAgent | undefined {
  const rawUrl = (process.env.KORA_PROXY_URL || process.env.FIXIE_URL || "").trim();
  if (!rawUrl) {
    return undefined;
  }

  if (cachedDispatcher && cachedProxyUrl === rawUrl) {
    return cachedDispatcher;
  }

  // Validate proxy URL upfront so misconfiguration fails fast rather than silently bypassing IP allowlist
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid KORA_PROXY_URL / FIXIE_URL protocol: ${parsed.protocol}`);
  }

  cachedProxyUrl = rawUrl;
  cachedDispatcher = new ProxyAgent(rawUrl);
  proxyConsecutiveFailures = 0;
  proxyOpenUntil = 0;
  return cachedDispatcher;
}

export interface KoraFetchOptions {
  /**
   * When true (for read-only endpoints like /misc/banks/resolve that work directly
   * without static IP allowlisting, matching localhost), fall back to direct fetch()
   * if the configured proxy throws, times out, or returns 407 Proxy Authentication Required.
   * Also uses a fast per-instance circuit breaker so repeated requests don't stall on a dead proxy.
   * Disbursement endpoints keep this false so payouts stay routed through Fixie.
   */
  allowDirectFallback?: boolean;
  /** Optional tighter timeout for the proxy attempt when `allowDirectFallback` is true (default 4000ms). */
  proxyTimeoutMs?: number;
}

/**
 * Executes a Kora API fetch request routed exclusively through `KORA_PROXY_URL` / `FIXIE_URL`
 * when configured (e.g., on Render/Vercel so Kora sees Fixie's static whitelisted IPs).
 * Other app traffic (Supabase, Redis, Auth0, etc.) never touches the proxy.
 *
 * Uses `undici`'s own `fetch` alongside its `ProxyAgent` so Node 20/22 runtimes never
 * hit cross-version undici dispatcher incompatibilities when proxying requests.
 * When no proxy URL is set (e.g., local dev on a whitelisted IP or unit tests),
 * falls back seamlessly to standard direct `fetch()`.
 */
export async function koraFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = 8_000,
  options: KoraFetchOptions = {}
): Promise<Response> {
  const allowDirectFallback = Boolean(options.allowDirectFallback);
  const directFetch = () =>
    fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });

  const configuredProxyUrl = (process.env.KORA_PROXY_URL || process.env.FIXIE_URL || "").trim();
  if (
    allowDirectFallback &&
    configuredProxyUrl &&
    configuredProxyUrl === cachedProxyUrl &&
    proxyOpenUntil > Date.now()
  ) {
    return directFetch();
  }

  let dispatcher: ProxyAgent | undefined;
  try {
    dispatcher = getKoraProxyDispatcher();
  } catch (proxyCfgErr) {
    if (!allowDirectFallback) throw proxyCfgErr;
    recordProxyFailure(configuredProxyUrl);
    console.warn(
      "⚠️ Kora proxy configuration error; retrying read-only call directly:",
      proxyCfgErr instanceof Error ? proxyCfgErr.message : String(proxyCfgErr)
    );
    return directFetch();
  }

  if (!dispatcher) {
    return directFetch();
  }

  const proxyTimeoutMs = allowDirectFallback
    ? Math.min(timeoutMs, options.proxyTimeoutMs ?? DEFAULT_FALLBACK_PROXY_TIMEOUT_MS)
    : timeoutMs;
  const signal = init.signal ?? AbortSignal.timeout(proxyTimeoutMs);
  try {
    const proxiedRes = (await undiciFetch(url, {
      ...(init as Record<string, unknown>),
      signal,
      dispatcher,
    })) as unknown as Response;

    if (allowDirectFallback && proxiedRes.status === 407) {
      recordProxyFailure(configuredProxyUrl);
      console.warn("⚠️ Kora proxy returned 407; retrying read-only call directly.");
      return directFetch();
    }

    recordProxySuccess();
    return proxiedRes;
  } catch (proxyErr) {
    if (!allowDirectFallback) throw proxyErr;
    recordProxyFailure(configuredProxyUrl);
    console.warn(
      "⚠️ Kora proxy fetch failed; retrying read-only call directly:",
      proxyErr instanceof Error ? proxyErr.message : String(proxyErr)
    );
    return directFetch();
  }
}
