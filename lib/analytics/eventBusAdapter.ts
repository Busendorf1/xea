/**
 * Pluggable Kafka / Redpanda -> ClickHouse Event Bus Adapter (Recommendation #32)
 *
 * Zero-dependency, backwards-compatible transport layer sitting between hot-path
 * analytics producers and ClickHouse ingestion:
 *   - Default mode (`EVENT_BUS_MODE` unset or `"redis_queue"`): delegates to the
 *     existing Rec #20 Redis Cluster hash-tagged durable queues (`ch:{...}:queue`).
 *   - Opt-in mode (`EVENT_BUS_MODE=http_proxy` + valid `EVENT_BUS_HTTP_URL`):
 *     publishes versioned envelopes over HTTP/REST (compatible with Redpanda PandaProxy,
 *     Confluent Kafka REST Proxy v2/v3, or Upstash Kafka REST) with strict timeout,
 *     bounded transient retries, and automatic fallback to the Redis queue on error.
 *
 * Privacy & idempotency invariants (preserved from Rec #20):
 *   - Envelopes carry deterministic `event_id` + monotonic `event_ver`; retries and
 *     fallbacks NEVER regenerate `event_id` or `event_ver`.
 *   - Raw `user_email` PII is rejected from envelope payloads before publish.
 */

export type EventBusMode = "http_proxy" | "redis_queue";

export type EventBusTopic = "impressions" | "ctaClicks" | "trafficGeo";

export interface EventBusEnvelope<T extends Record<string, unknown> = Record<string, unknown>> {
  event_id: string;
  event_ver: number;
  schema_version: number;
  topic: EventBusTopic;
  kafka_topic: string;
  partition_key: string;
  emitted_at: string;
  payload: T;
}

export interface EventBusPublishResult {
  ok: boolean;
  transport: EventBusMode;
  accepted: number;
  failed: number;
  fallbackUsed: boolean;
  status?: number;
  error?: string;
  failedIndexes?: number[];
}

export interface EventBusPublisher {
  readonly mode: EventBusMode;
  publish<T extends Record<string, unknown>>(
    topic: EventBusTopic,
    envelopes: EventBusEnvelope<T>[]
  ): Promise<EventBusPublishResult>;
}

export const EVENT_BUS_DEFAULT_TOPICS: Record<EventBusTopic, string> = {
  impressions: "xea.analytics.impressions.v1",
  ctaClicks: "xea.analytics.cta_clicks.v1",
  trafficGeo: "xea.analytics.traffic_geo.v1",
};

const VALID_TOPICS = new Set<string>(["impressions", "ctaClicks", "trafficGeo"]);
const DEFAULT_HTTP_TIMEOUT_MS = 3_000;
const MIN_HTTP_TIMEOUT_MS = 250;
const MAX_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const DEFAULT_CONTENT_TYPE = "application/vnd.kafka.json.v2+json";

export type EventBusEnv = Record<string, string | undefined>;

export function resolveEventBusTopicName(
  topic: EventBusTopic,
  env: EventBusEnv = process.env
): string {
  if (topic === "impressions" && env.EVENT_BUS_TOPIC_IMPRESSIONS?.trim()) {
    return env.EVENT_BUS_TOPIC_IMPRESSIONS.trim();
  }
  if (topic === "ctaClicks" && env.EVENT_BUS_TOPIC_CTA_CLICKS?.trim()) {
    return env.EVENT_BUS_TOPIC_CTA_CLICKS.trim();
  }
  if (topic === "trafficGeo" && env.EVENT_BUS_TOPIC_TRAFFIC_GEO?.trim()) {
    return env.EVENT_BUS_TOPIC_TRAFFIC_GEO.trim();
  }
  return EVENT_BUS_DEFAULT_TOPICS[topic];
}

export function resolveEventBusHttpUrl(env: EventBusEnv = process.env): string {
  const raw = (env.EVENT_BUS_HTTP_URL || "").trim();
  if (!raw) return "";

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return "";
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/**
 * Resolves the active event bus transport mode.
 * Always defaults to `"redis_queue"` unless `EVENT_BUS_MODE=http_proxy` AND
 * `EVENT_BUS_HTTP_URL` is a valid HTTP(S) endpoint.
 */
export function resolveEventBusMode(env: EventBusEnv = process.env): EventBusMode {
  const rawMode = (env.EVENT_BUS_MODE || "").trim().toLowerCase();
  if (rawMode === "http_proxy" && resolveEventBusHttpUrl(env)) {
    return "http_proxy";
  }
  return "redis_queue";
}

export interface CreateEnvelopeOptions {
  event_id: string;
  event_ver: number;
  partition_key: string;
  schema_version?: number;
  emitted_at?: string;
  kafka_topic?: string;
  env?: EventBusEnv;
}

export function createEventBusEnvelope<T extends Record<string, unknown>>(
  topic: EventBusTopic,
  payload: T,
  options: CreateEnvelopeOptions
): EventBusEnvelope<T> {
  const env = options.env ?? process.env;
  return {
    event_id: String(options.event_id || "").trim(),
    event_ver: Math.floor(Number(options.event_ver)),
    schema_version: Math.max(1, Math.floor(Number(options.schema_version ?? 1))),
    topic,
    kafka_topic: options.kafka_topic?.trim() || resolveEventBusTopicName(topic, env),
    partition_key: String(options.partition_key || "").trim(),
    emitted_at: options.emitted_at?.trim() || new Date().toISOString(),
    payload,
  };
}

export interface EnvelopeValidationResult {
  valid: boolean;
  reason?: string;
}

function containsRawEmailPii(root: unknown): boolean {
  if (!root || typeof root !== "object") return false;
  const seen = new WeakSet<object>();
  const stack: object[] = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (item && typeof item === "object") {
          stack.push(item);
        }
      }
      continue;
    }

    const record = node as Record<string, unknown>;
    if ("user_email" in record || "userEmail" in record) {
      return true;
    }
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (child && typeof child === "object") {
        stack.push(child);
      }
    }
  }

  return false;
}

export function validateEventBusEnvelope(envelope: unknown): EnvelopeValidationResult {
  if (!envelope || typeof envelope !== "object") {
    return { valid: false, reason: "Envelope must be a non-null object." };
  }
  const e = envelope as Record<string, unknown>;

  if (typeof e.event_id !== "string" || !e.event_id.trim()) {
    return { valid: false, reason: "event_id must be a non-empty string." };
  }
  if (
    typeof e.event_ver !== "number" ||
    !Number.isFinite(e.event_ver) ||
    !Number.isInteger(e.event_ver) ||
    e.event_ver <= 0
  ) {
    return { valid: false, reason: "event_ver must be a positive integer." };
  }
  if (
    typeof e.schema_version !== "number" ||
    !Number.isFinite(e.schema_version) ||
    !Number.isInteger(e.schema_version) ||
    e.schema_version <= 0
  ) {
    return { valid: false, reason: "schema_version must be a positive integer." };
  }
  if (typeof e.topic !== "string" || !VALID_TOPICS.has(e.topic)) {
    return { valid: false, reason: "Invalid event bus topic." };
  }
  if (typeof e.kafka_topic !== "string" || !e.kafka_topic.trim()) {
    return { valid: false, reason: "kafka_topic must be a non-empty string." };
  }
  if (typeof e.partition_key !== "string" || !e.partition_key.trim()) {
    return { valid: false, reason: "partition_key must be a non-empty string." };
  }
  if (typeof e.emitted_at !== "string" || !Number.isFinite(Date.parse(e.emitted_at))) {
    return { valid: false, reason: "emitted_at must be a valid ISO timestamp string." };
  }
  if (!e.payload || typeof e.payload !== "object" || Array.isArray(e.payload)) {
    return { valid: false, reason: "payload must be a plain object." };
  }
  if (containsRawEmailPii(e.payload)) {
    return {
      valid: false,
      reason: "Raw user_email PII must never be published onto event bus topics.",
    };
  }
  return { valid: true };
}

export interface HttpProxyPublisherOptions {
  baseUrl?: string;
  authToken?: string;
  contentType?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  env?: EventBusEnv;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * HTTP/REST sink adapter compatible with Redpanda PandaProxy, Confluent Kafka REST Proxy v2/v3,
 * and Upstash Kafka REST. Sends the exact same envelope batch on retries without mutating
 * `event_id` or `event_ver`.
 */
export function createHttpProxyEventBusPublisher(
  options: HttpProxyPublisherOptions = {}
): EventBusPublisher {
  const env = options.env ?? process.env;
  const baseUrl =
    options.baseUrl !== undefined
      ? resolveEventBusHttpUrl({ ...env, EVENT_BUS_HTTP_URL: options.baseUrl })
      : resolveEventBusHttpUrl(env);
  const authToken = (options.authToken ?? env.EVENT_BUS_AUTH_TOKEN ?? "").trim();
  const contentType = (options.contentType ?? env.EVENT_BUS_CONTENT_TYPE ?? DEFAULT_CONTENT_TYPE).trim();
  const rawTimeout = Number(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const timeoutMs = clamp(
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_HTTP_TIMEOUT_MS,
    MIN_HTTP_TIMEOUT_MS,
    MAX_HTTP_TIMEOUT_MS
  );
  const rawMaxRetries = Number(options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const maxRetries = clamp(
    Number.isFinite(rawMaxRetries) ? Math.floor(rawMaxRetries) : DEFAULT_MAX_RETRIES,
    0,
    5
  );
  const rawDelay = Number(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const retryBaseDelayMs = Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : DEFAULT_RETRY_BASE_DELAY_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    mode: "http_proxy",
    async publish<T extends Record<string, unknown>>(
      topic: EventBusTopic,
      envelopes: EventBusEnvelope<T>[]
    ): Promise<EventBusPublishResult> {
      if (!envelopes || envelopes.length === 0) {
        return {
          ok: true,
          transport: "http_proxy",
          accepted: 0,
          failed: 0,
          fallbackUsed: false,
        };
      }
      if (!baseUrl) {
        return {
          ok: false,
          transport: "http_proxy",
          accepted: 0,
          failed: envelopes.length,
          fallbackUsed: false,
          error: "EVENT_BUS_HTTP_URL is missing or invalid.",
        };
      }

      for (let i = 0; i < envelopes.length; i++) {
        const check = validateEventBusEnvelope(envelopes[i]);
        if (!check.valid) {
          return {
            ok: false,
            transport: "http_proxy",
            accepted: 0,
            failed: envelopes.length,
            fallbackUsed: false,
            error: `Invalid envelope at index ${i}: ${check.reason}`,
          };
        }
      }

      const kafkaTopic = envelopes[0].kafka_topic || resolveEventBusTopicName(topic, env);
      for (let i = 0; i < envelopes.length; i++) {
        if (envelopes[i].topic !== topic) {
          return {
            ok: false,
            transport: "http_proxy",
            accepted: 0,
            failed: envelopes.length,
            fallbackUsed: false,
            error: `Invalid envelope at index ${i}: topic mismatch (${envelopes[i].topic} !== ${topic}).`,
          };
        }
        const envKafkaTopic = envelopes[i].kafka_topic || resolveEventBusTopicName(topic, env);
        if (envKafkaTopic !== kafkaTopic) {
          return {
            ok: false,
            transport: "http_proxy",
            accepted: 0,
            failed: envelopes.length,
            fallbackUsed: false,
            error: `Invalid envelope at index ${i}: mixed kafka_topic in batch (${envKafkaTopic} !== ${kafkaTopic}).`,
          };
        }
      }

      const endpoint = `${baseUrl}/topics/${encodeURIComponent(kafkaTopic)}`;
      const headers: Record<string, string> = {
        "Content-Type": contentType || DEFAULT_CONTENT_TYPE,
        Accept: "application/vnd.kafka.v2+json, application/json",
      };
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }

      // Serialized once so retries always emit identical event_id / event_ver bytes
      const body = JSON.stringify({
        records: envelopes.map((envItem) => ({
          key: envItem.partition_key,
          value: envItem,
        })),
      });

      let lastStatus: number | undefined;
      let lastError = "Unknown event bus HTTP error";

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await fetchFn(endpoint, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          lastStatus = res.status;

          if (!res.ok) {
            lastError = `HTTP ${res.status} ${res.statusText || "error"}`.trim();
            if (attempt < maxRetries && isRetryableStatus(res.status)) {
              await sleep(retryBaseDelayMs * Math.pow(2, attempt));
              continue;
            }
            return {
              ok: false,
              transport: "http_proxy",
              accepted: 0,
              failed: envelopes.length,
              fallbackUsed: false,
              status: res.status,
              error: lastError,
            };
          }

          // Inspect Kafka REST Proxy v2/v3 & Upstash REST responses for embedded errors or per-record rejections
          let parsedBody: {
            error_code?: number | null;
            error?: string | null;
            message?: string | null;
            offsets?: Array<{ error_code?: number | null; error?: string | null } | null>;
          } | null = null;
          try {
            const text = await res.text();
            if (text) parsedBody = JSON.parse(text);
          } catch {
            // Empty or non-JSON 2xx response counts as fully accepted
          }

          if (parsedBody && typeof parsedBody === "object") {
            const hasTopLevelErrCode =
              parsedBody.error_code !== undefined &&
              parsedBody.error_code !== null &&
              parsedBody.error_code !== 0;
            const hasTopLevelErrMsg =
              typeof parsedBody.error === "string" && parsedBody.error.trim().length > 0;
            if (hasTopLevelErrCode || hasTopLevelErrMsg) {
              const errMsg =
                (typeof parsedBody.error === "string" && parsedBody.error.trim()) ||
                (typeof parsedBody.message === "string" && parsedBody.message.trim()) ||
                `Broker returned error_code=${String(parsedBody.error_code)}`;
              return {
                ok: false,
                transport: "http_proxy",
                accepted: 0,
                failed: envelopes.length,
                fallbackUsed: false,
                status: res.status,
                error: errMsg,
              };
            }

            if (Array.isArray(parsedBody.offsets)) {
              if (parsedBody.offsets.length !== envelopes.length) {
                return {
                  ok: false,
                  transport: "http_proxy",
                  accepted: 0,
                  failed: envelopes.length,
                  fallbackUsed: false,
                  status: res.status,
                  error: `Broker returned ${parsedBody.offsets.length} offset(s) for ${envelopes.length} record(s).`,
                };
              }
              const failedIndexes: number[] = [];
              for (let i = 0; i < parsedBody.offsets.length; i++) {
                const entry = parsedBody.offsets[i];
                if (!entry || typeof entry !== "object") {
                  failedIndexes.push(i);
                  continue;
                }
                const errCode = entry.error_code;
                const errMsg = entry.error;
                if ((errCode !== undefined && errCode !== null && errCode !== 0) || Boolean(errMsg)) {
                  failedIndexes.push(i);
                }
              }
              if (failedIndexes.length > 0) {
                return {
                  ok: false,
                  transport: "http_proxy",
                  accepted: envelopes.length - failedIndexes.length,
                  failed: failedIndexes.length,
                  fallbackUsed: false,
                  status: res.status,
                  error: `Broker rejected ${failedIndexes.length} of ${envelopes.length} record(s).`,
                  failedIndexes,
                };
              }
            }
          }

          return {
            ok: true,
            transport: "http_proxy",
            accepted: envelopes.length,
            failed: 0,
            fallbackUsed: false,
            status: res.status,
          };
        } catch (err: unknown) {
          lastError = err instanceof Error ? err.message : String(err || "Network error");
          if (attempt < maxRetries) {
            await sleep(retryBaseDelayMs * Math.pow(2, attempt));
            continue;
          }
        }
      }

      return {
        ok: false,
        transport: "http_proxy",
        accepted: 0,
        failed: envelopes.length,
        fallbackUsed: false,
        status: lastStatus,
        error: lastError,
      };
    },
  };
}

export type RedisQueueEnqueueHandler = (
  topic: EventBusTopic,
  envelopes: EventBusEnvelope<Record<string, unknown>>[]
) => Promise<boolean>;

/**
 * Adapter that delegates event bus envelopes to the existing Rec #20 Cluster-tagged
 * Redis ClickHouse queues (preserving exact `event_id` and `event_ver`).
 */
export function createRedisQueueEventBusPublisher(
  enqueueFn: RedisQueueEnqueueHandler
): EventBusPublisher {
  return {
    mode: "redis_queue",
    async publish<T extends Record<string, unknown>>(
      topic: EventBusTopic,
      envelopes: EventBusEnvelope<T>[]
    ): Promise<EventBusPublishResult> {
      if (!envelopes || envelopes.length === 0) {
        return {
          ok: true,
          transport: "redis_queue",
          accepted: 0,
          failed: 0,
          fallbackUsed: false,
        };
      }

      for (let i = 0; i < envelopes.length; i++) {
        const check = validateEventBusEnvelope(envelopes[i]);
        if (!check.valid) {
          return {
            ok: false,
            transport: "redis_queue",
            accepted: 0,
            failed: envelopes.length,
            fallbackUsed: false,
            error: `Invalid envelope at index ${i}: ${check.reason}`,
          };
        }
      }

      try {
        const ok = await enqueueFn(
          topic,
          envelopes as EventBusEnvelope<Record<string, unknown>>[]
        );
        return {
          ok: Boolean(ok),
          transport: "redis_queue",
          accepted: ok ? envelopes.length : 0,
          failed: ok ? 0 : envelopes.length,
          fallbackUsed: false,
          ...(ok ? {} : { error: "Redis queue enqueue returned false." }),
        };
      } catch (err: unknown) {
        return {
          ok: false,
          transport: "redis_queue",
          accepted: 0,
          failed: envelopes.length,
          fallbackUsed: false,
          error: err instanceof Error ? err.message : String(err || "Redis queue error"),
        };
      }
    },
  };
}

export interface PublishWithFallbackOptions {
  httpPublisher?: EventBusPublisher;
  redisFallbackPublisher: EventBusPublisher;
  env?: EventBusEnv;
}

/**
 * Routes event bus envelopes according to `resolveEventBusMode()`:
 *   - `"redis_queue"` (default): publishes directly to Redis queue fallback.
 *   - `"http_proxy"`: attempts HTTP/REST proxy first; on full or partial failure,
 *     automatically forwards the failed envelopes (with identical `event_id` &
 *     `event_ver`) to the Redis queue fallback so zero events are dropped.
 */
export async function publishWithEventBusFallback<T extends Record<string, unknown>>(
  topic: EventBusTopic,
  envelopes: EventBusEnvelope<T>[],
  options: PublishWithFallbackOptions
): Promise<EventBusPublishResult> {
  if (!envelopes || envelopes.length === 0) {
    const mode = resolveEventBusMode(options.env);
    return {
      ok: true,
      transport: mode,
      accepted: 0,
      failed: 0,
      fallbackUsed: false,
    };
  }

  const mode = resolveEventBusMode(options.env);
  if (mode !== "http_proxy") {
    return options.redisFallbackPublisher.publish(topic, envelopes);
  }

  const httpPublisher =
    options.httpPublisher ?? createHttpProxyEventBusPublisher({ env: options.env });
  const primaryRes = await httpPublisher.publish(topic, envelopes);
  if (primaryRes.ok) {
    return primaryRes;
  }

  // Invalid envelope (e.g. raw PII or malformed event_id) must NOT bypass validation via fallback
  if (primaryRes.error?.startsWith("Invalid envelope")) {
    return primaryRes;
  }

  const failedSet =
    primaryRes.failedIndexes && primaryRes.failedIndexes.length > 0
      ? new Set(primaryRes.failedIndexes)
      : null;
  const filteredFallback = failedSet
    ? envelopes.filter((_, idx) => failedSet.has(idx))
    : envelopes;
  const toFallback = filteredFallback.length > 0 ? filteredFallback : envelopes;

  const fallbackRes = await options.redisFallbackPublisher.publish(topic, toFallback);
  return {
    ok: fallbackRes.ok,
    transport: fallbackRes.ok ? "redis_queue" : "http_proxy",
    accepted: primaryRes.accepted + fallbackRes.accepted,
    failed: fallbackRes.failed,
    fallbackUsed: true,
    status: primaryRes.status,
    error: fallbackRes.ok ? primaryRes.error : fallbackRes.error || primaryRes.error,
  };
}
