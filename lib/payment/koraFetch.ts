// lib/payment/koraFetch.ts
import { ProxyAgent } from "undici";

let cachedProxyUrl = "";
let cachedDispatcher: ProxyAgent | undefined;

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
  return cachedDispatcher;
}

/**
 * Executes a Kora API fetch request routed exclusively through `KORA_PROXY_URL` / `FIXIE_URL`
 * when configured (e.g., on Render so Kora sees Fixie's static whitelisted IPs).
 * Other app traffic (Supabase, Redis, Auth0, etc.) never touches the proxy.
 *
 * When no proxy URL is set (e.g., local dev on a whitelisted IP or unit tests),
 * falls back seamlessly to standard direct `fetch()`.
 */
export async function koraFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = 8_000
): Promise<Response> {
  const dispatcher = getKoraProxyDispatcher();
  const signal = init.signal ?? AbortSignal.timeout(timeoutMs);

  if (!dispatcher) {
    return fetch(url, { ...init, signal });
  }

  return fetch(url, {
    ...init,
    signal,
    // Node's native fetch (undici-backed) accepts a scoped ProxyAgent dispatcher
    dispatcher,
  } as RequestInit & { dispatcher: ProxyAgent });
}
