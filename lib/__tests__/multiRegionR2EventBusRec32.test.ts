import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const REPO_ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("Recommendation #32: Multi-region blueprint, Cloudflare R2 cutover & Kafka/Redpanda event bus", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    process.env = { ...originalEnv };
    delete process.env.R2_PUBLIC_URL;
    delete process.env.NEXT_PUBLIC_R2_PUBLIC_URL;
    delete process.env.NEXT_ENABLE_MEDIA_PROXY;
    delete process.env.EVENT_BUS_MODE;
    delete process.env.EVENT_BUS_HTTP_URL;
    delete process.env.EVENT_BUS_AUTH_TOKEN;
    delete process.env.EVENT_BUS_TOPIC_IMPRESSIONS;
    delete process.env.EVENT_BUS_TOPIC_CTA_CLICKS;
    delete process.env.EVENT_BUS_TOPIC_TRAFFIC_GEO;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  describe("1. lib/utils/cdnUrl.ts R2 CDN cutover & Rec #24 security guards", () => {
    it("validates and normalizes R2_PUBLIC_URL / NEXT_PUBLIC_R2_PUBLIC_URL safely", async () => {
      const { resolveR2PublicBaseUrl } = await import("../utils/cdnUrl");

      expect(resolveR2PublicBaseUrl()).toBe("");

      process.env.NEXT_PUBLIC_R2_PUBLIC_URL = "https://cdn.paayh.com///";
      expect(resolveR2PublicBaseUrl()).toBe("https://cdn.paayh.com");

      // Server R2_PUBLIC_URL takes priority over client-safe NEXT_PUBLIC_R2_PUBLIC_URL
      process.env.R2_PUBLIC_URL = "https://r2-primary.paayh.com/media//";
      expect(resolveR2PublicBaseUrl()).toBe("https://r2-primary.paayh.com/media");

      // Whitespace-only server R2_PUBLIC_URL does NOT shadow NEXT_PUBLIC_R2_PUBLIC_URL
      process.env.R2_PUBLIC_URL = "   ";
      process.env.NEXT_PUBLIC_R2_PUBLIC_URL = "https://pub-fallback.paayh.com/";
      expect(resolveR2PublicBaseUrl()).toBe("https://pub-fallback.paayh.com");

      // Production rejects non-loopback http:// R2 URL (prevents accidental plaintext downgrade)
      const prevNodeEnv = process.env.NODE_ENV;
      const prevVitest = process.env.VITEST;
      try {
        (process.env as Record<string, string | undefined>).NODE_ENV = "production";
        delete process.env.VITEST;
        process.env.R2_PUBLIC_URL = "http://cdn.paayh.com";
        expect(resolveR2PublicBaseUrl()).toBe("");
        process.env.R2_PUBLIC_URL = "http://localhost:8787/";
        expect(resolveR2PublicBaseUrl()).toBe("http://localhost:8787");
        process.env.R2_PUBLIC_URL = "https://cdn.paayh.com/";
        expect(resolveR2PublicBaseUrl()).toBe("https://cdn.paayh.com");
      } finally {
        (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
        if (prevVitest !== undefined) process.env.VITEST = prevVitest;
        else delete process.env.VITEST;
      }

      // Invalid / unsafe values are rejected cleanly
      for (const bad of [
        "not-a-url",
        "javascript:alert(1)",
        "ftp://cdn.paayh.com",
        "data:text/plain,abc",
        "https://user:pass@cdn.paayh.com",
        "https://cdn.paayh.com?foo=bar",
        "https://cdn.paayh.com#frag",
      ]) {
        process.env.R2_PUBLIC_URL = bad;
        process.env.NEXT_PUBLIC_R2_PUBLIC_URL = "";
        expect(resolveR2PublicBaseUrl()).toBe("");
      }
    });

    it("rejects plain and multi-encoded path traversal in isSafeStorageObjectPath", async () => {
      const { isSafeStorageObjectPath } = await import("../utils/cdnUrl");

      expect(isSafeStorageObjectPath("ad-media/clip.mp4")).toBe(true);
      expect(isSafeStorageObjectPath("news/2026/hero%20image.webp")).toBe(true);
      expect(isSafeStorageObjectPath("dp/user_abc.png")).toBe(true);

      for (const bad of [
        "",
        "/ad-media/clip.mp4",
        "ad-media/",
        "ad-media//clip.mp4",
        "ad-media/./clip.mp4",
        "ad-media/../secret.txt",
        "ad-media/%2e%2e/secret.txt",
        "ad-media/%252e%252e/secret.txt",
        "ad-media/%25252e%25252e/secret.txt",
        "ad-media/%2525252e%2525252e/secret.txt",
        "ad-media\\secret.txt",
        "ad-media/%5csecret.txt",
        "ad-media/file%00.png",
        "ad-media/file%0d%0aInjected.png",
        "ad-media/file\n.png",
        "ad-media/file\t.png",
        "ad-media/%ZZbad.png",
      ]) {
        expect(isSafeStorageObjectPath(bad)).toBe(false);
      }
    });

    it("rewrites valid Supabase Storage buckets to R2, preserves query/hash, rejects spoofing & traversal, and falls back when unset", async () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
      process.env.R2_PUBLIC_URL = "https://cdn.paayh.com///";
      const { toVercelCdnUrl, transformMediaUrlsToCdn } = await import("../utils/cdnUrl");

      // Rewrites repo buckets directly even when NEXT_ENABLE_MEDIA_PROXY is unset
      expect(
        toVercelCdnUrl("https://proj.supabase.co/storage/v1/object/public/ad-media/video.mp4?v=2#t=3")
      ).toBe("https://cdn.paayh.com/ad-media/video.mp4?v=2#t=3");
      expect(
        toVercelCdnUrl("https://other.supabase.co/storage/v1/object/public/news/banner.webp?w=600")
      ).toBe("https://cdn.paayh.com/news/banner.webp?w=600");
      expect(
        toVercelCdnUrl("https://proj.supabase.co/storage/v1/object/public/avatars/u1.png")
      ).toBe("https://cdn.paayh.com/avatars/u1.png");
      expect(
        toVercelCdnUrl("https://proj.supabase.co/storage/v1/object/public/dp/u2.jpg")
      ).toBe("https://cdn.paayh.com/dp/u2.jpg");
      expect(
        toVercelCdnUrl("https://proj.supabase.co/storage/v1/object/public/banners/b1.avif")
      ).toBe("https://cdn.paayh.com/banners/b1.avif");

      // Multi-URL list helper rewrites each valid item
      expect(
        transformMediaUrlsToCdn(
          "https://proj.supabase.co/storage/v1/object/public/ad-media/a.jpg, https://proj.supabase.co/storage/v1/object/public/news/b.mp4"
        )
      ).toBe("https://cdn.paayh.com/ad-media/a.jpg,https://cdn.paayh.com/news/b.mp4");

      // Non-http / local schemes & HLS playlists stay untouched
      expect(toVercelCdnUrl("blob:https://paayh.com/abc")).toBe("blob:https://paayh.com/abc");
      expect(toVercelCdnUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
      expect(toVercelCdnUrl("file:///tmp/x.mp4")).toBe("file:///tmp/x.mp4");
      expect(toVercelCdnUrl("javascript:alert(1)")).toBe("javascript:alert(1)");
      expect(toVercelCdnUrl("about:blank")).toBe("about:blank");
      const hlsUrl = "https://proj.supabase.co/storage/v1/object/public/ad-media/hls/1/master.m3u8";
      expect(toVercelCdnUrl(hlsUrl)).toBe(hlsUrl);

      // Already-proxied relative paths stay unchanged (prefixed with baseUrl if supplied)
      expect(toVercelCdnUrl("/api/media/ad-media/a.mp4")).toBe("/api/media/ad-media/a.mp4");
      expect(toVercelCdnUrl("/api/media/ad-media/a.mp4", "https://paayh.com/")).toBe(
        "https://paayh.com/api/media/ad-media/a.mp4"
      );

      // Origin/subdomain spoofing, credentials, query embedding & traversal MUST NOT rewrite
      const spoofed = [
        "https://proj.supabase.co.evil.com/storage/v1/object/public/ad-media/a.mp4",
        "https://evil.example.com/proxy?next=https://proj.supabase.co/storage/v1/object/public/ad-media/a.mp4",
        "https://user:pass@proj.supabase.co/storage/v1/object/public/ad-media/a.mp4",
        "https://proj.supabase.co/storage/v1/object/public/",
        "https://proj.supabase.co/storage/v1/object/public/ad-media/%2e%2e/secret.txt",
        "https://proj.supabase.co/storage/v1/object/public/ad-media/%252e%252e/secret.txt",
        "https://proj.supabase.co/storage/v1/object/public/ad-media/foo%5cbar.mp4",
        "https://proj.supabase.co/storage/v1/object/public/unknown-bucket/file.pdf",
      ];
      for (const url of spoofed) {
        expect(toVercelCdnUrl(url)).toBe(url);
      }

      // Falls back to NEXT_PUBLIC_R2_PUBLIC_URL when R2_PUBLIC_URL is unset
      delete process.env.R2_PUBLIC_URL;
      process.env.NEXT_PUBLIC_R2_PUBLIC_URL = "https://pub-r2.paayh.com/";
      expect(
        toVercelCdnUrl("https://proj.supabase.co/storage/v1/object/public/ad-media/c.png")
      ).toBe("https://pub-r2.paayh.com/ad-media/c.png");

      // Falls back cleanly to /api/media/... when R2 is unset and proxy flag is true
      delete process.env.NEXT_PUBLIC_R2_PUBLIC_URL;
      process.env.NEXT_ENABLE_MEDIA_PROXY = "true";
      expect(
        toVercelCdnUrl("https://proj.supabase.co/storage/v1/object/public/ad-media/c.png")
      ).toBe("/api/media/ad-media/c.png");

      // Falls back to direct Supabase URL when both R2 and proxy flag are unset
      process.env.NEXT_ENABLE_MEDIA_PROXY = "false";
      const direct = "https://proj.supabase.co/storage/v1/object/public/ad-media/c.png";
      expect(toVercelCdnUrl(direct)).toBe(direct);
    });
  });

  describe("2. app/api/media/[...path]/route.ts R2 redirect/proxy & traversal guards", () => {
    it("blocks disallowed buckets and traversal, redirects videos to validated R2, and proxies immutable images", async () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
      process.env.R2_PUBLIC_URL = "https://cdn.paayh.com///";
      const fetchMock = vi.fn(async () => {
        return new Response("fake-image-bytes", {
          status: 200,
          headers: {
            "content-type": "image/webp",
            "content-length": "16",
            etag: '"abc123"',
          },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const { GET, HEAD } = await import("../../app/api/media/[...path]/route");

      // Disallowed bucket -> 403
      const forbiddenRes = await GET(new NextRequest("https://paayh.com/api/media/secrets/a.png"), {
        params: Promise.resolve({ path: ["secrets", "a.png"] }),
      });
      expect(forbiddenRes.status).toBe(403);

      // Traversal paths -> 400 (GET and HEAD)
      for (const badSegments of [
        ["ad-media"],
        ["ad-media", "..", "secret.txt"],
        ["ad-media", "%2e%2e", "secret.txt"],
        ["ad-media", "%252e%252e", "secret.txt"],
        ["ad-media", "sub\\evil.mp4"],
        ["ad-media", "file%00.png"],
        ["ad-media", ".", "file.png"],
      ]) {
        const res = await GET(new NextRequest("https://paayh.com/api/media/test"), {
          params: Promise.resolve({ path: badSegments }),
        });
        expect(res.status).toBe(400);

        const headRes = await HEAD(new NextRequest("https://paayh.com/api/media/test", { method: "HEAD" }), {
          params: Promise.resolve({ path: badSegments }),
        });
        expect(headRes.status).toBe(400);
      }

      // Video -> 307 redirect directly to normalized R2 URL (never hits fetch)
      const videoRes = await GET(
        new NextRequest("https://paayh.com/api/media/ad-media/sub/clip.mp4"),
        { params: Promise.resolve({ path: ["ad-media", "sub", "clip.mp4"] }) }
      );
      expect(videoRes.status).toBe(307);
      expect(videoRes.headers.get("location")).toBe("https://cdn.paayh.com/ad-media/sub/clip.mp4");
      expect(videoRes.headers.get("cache-control")).toContain("max-age=300");
      expect(fetchMock).not.toHaveBeenCalled();

      // Image -> proxied from R2 with immutable 1-year Cache-Control & nosniff
      const imgRes = await GET(new NextRequest("https://paayh.com/api/media/news/photo.webp"), {
        params: Promise.resolve({ path: ["news", "photo.webp"] }),
      });
      expect(imgRes.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://cdn.paayh.com/news/photo.webp",
        expect.objectContaining({ method: "GET", cache: "no-store" })
      );
      expect(imgRes.headers.get("cache-control")).toContain("max-age=31536000");
      expect(imgRes.headers.get("cache-control")).toContain("immutable");
      expect(imgRes.headers.get("x-content-type-options")).toBe("nosniff");

      // Invalid R2_PUBLIC_URL falls back cleanly to Supabase Storage origin
      process.env.R2_PUBLIC_URL = "javascript:alert(1)";
      const fallbackVideoRes = await GET(
        new NextRequest("https://paayh.com/api/media/ad-media/clip.mp4"),
        { params: Promise.resolve({ path: ["ad-media", "clip.mp4"] }) }
      );
      expect(fallbackVideoRes.status).toBe(307);
      expect(fallbackVideoRes.headers.get("location")).toBe(
        "https://proj.supabase.co/storage/v1/object/public/ad-media/clip.mp4"
      );

      // HEAD proxies to R2 with immutable headers when valid
      process.env.R2_PUBLIC_URL = "https://cdn.paayh.com/";
      const headOk = await HEAD(
        new NextRequest("https://paayh.com/api/media/news/photo.webp", { method: "HEAD" }),
        { params: Promise.resolve({ path: ["news", "photo.webp"] }) }
      );
      expect(headOk.status).toBe(200);
      expect(fetchMock).toHaveBeenLastCalledWith(
        "https://cdn.paayh.com/news/photo.webp",
        expect.objectContaining({ method: "HEAD" })
      );
      expect(headOk.headers.get("cache-control")).toContain("immutable");
    });
  });

  describe("3. lib/analytics/eventBusAdapter.ts & ClickHouse opt-in wiring", () => {
    it("resolves mode safely (defaults to redis_queue) and validates envelopes including PII rejection", async () => {
      const {
        resolveEventBusMode,
        resolveEventBusHttpUrl,
        createEventBusEnvelope,
        validateEventBusEnvelope,
        EVENT_BUS_DEFAULT_TOPICS,
      } = await import("../analytics/eventBusAdapter");

      expect(resolveEventBusMode({})).toBe("redis_queue");
      expect(resolveEventBusMode({ EVENT_BUS_MODE: "http_proxy" })).toBe("redis_queue");
      expect(
        resolveEventBusMode({
          EVENT_BUS_MODE: "http_proxy",
          EVENT_BUS_HTTP_URL: "ftp://bad.local",
        })
      ).toBe("redis_queue");
      expect(
        resolveEventBusMode({
          EVENT_BUS_MODE: "HTTP_PROXY",
          EVENT_BUS_HTTP_URL: "https://pandaproxy.internal///",
        })
      ).toBe("http_proxy");
      expect(
        resolveEventBusHttpUrl({ EVENT_BUS_HTTP_URL: "https://pandaproxy.internal/v3///" })
      ).toBe("https://pandaproxy.internal/v3");
      expect(
        resolveEventBusHttpUrl({ EVENT_BUS_HTTP_URL: "https://user:pw@pandaproxy.internal" })
      ).toBe("");

      const validEnv = createEventBusEnvelope(
        "impressions",
        { ad_id: "ad-1", user_hash: "u_abc123", count_delta: 1 },
        {
          event_id: "evt-100",
          event_ver: 1735020000123,
          partition_key: "ad-1",
          emitted_at: "2026-12-24T18:00:00.000Z",
        }
      );
      expect(validEnv.kafka_topic).toBe(EVENT_BUS_DEFAULT_TOPICS.impressions);
      expect(validateEventBusEnvelope(validEnv)).toEqual({ valid: true });

      // Rejects raw user_email PII (top-level, nested, camelCase, and survives circular refs)
      const piiEnv = createEventBusEnvelope(
        "impressions",
        { ad_id: "ad-1", user_email: "alice@example.com" },
        { event_id: "evt-pii", event_ver: 100, partition_key: "ad-1" }
      );
      expect(validateEventBusEnvelope(piiEnv).valid).toBe(false);
      expect(validateEventBusEnvelope(piiEnv).reason).toContain("user_email");

      const nestedPiiEnv = createEventBusEnvelope(
        "impressions",
        { ad_id: "ad-1", meta: { userEmail: "bob@example.com" } },
        { event_id: "evt-nested-pii", event_ver: 101, partition_key: "ad-1" }
      );
      expect(validateEventBusEnvelope(nestedPiiEnv).valid).toBe(false);

      const circularPayload: Record<string, unknown> = { ad_id: "ad-1", user_hash: "u_ok" };
      circularPayload.self = circularPayload;
      const circularEnv = createEventBusEnvelope("impressions", circularPayload, {
        event_id: "evt-circ",
        event_ver: 102,
        partition_key: "ad-1",
      });
      expect(validateEventBusEnvelope(circularEnv)).toEqual({ valid: true });

      // Rejects invalid event_id, event_ver, partition_key, emitted_at, payload
      expect(validateEventBusEnvelope(null).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, event_id: "" }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, event_ver: 0 }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, event_ver: 1.5 }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, schema_version: 0 }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, topic: "unknown" }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, partition_key: "  " }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, emitted_at: "not-a-date" }).valid).toBe(false);
      expect(validateEventBusEnvelope({ ...validEnv, payload: [] }).valid).toBe(false);
    });

    it("publishes REST Proxy payload with auth header, bounded retries preserving event_id, and no retry on 4xx", async () => {
      const { createEventBusEnvelope, createHttpProxyEventBusPublisher } = await import(
        "../analytics/eventBusAdapter"
      );

      const envItem = createEventBusEnvelope(
        "impressions",
        { ad_id: "ad-42", user_hash: "u_hash42", count_delta: 3 },
        {
          event_id: "evt-stable-42",
          event_ver: 1735020000999,
          partition_key: "ad-42",
          emitted_at: "2026-12-24T18:00:00.000Z",
        }
      );

      // 1) Transient 503 then 200 OK -> preserves exact body/event_id/event_ver across retry
      const seenCalls: Array<{ url: string; init: RequestInit }> = [];
      let attempt = 0;
      const retryFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        attempt++;
        seenCalls.push({ url: String(url), init: init || {} });
        if (attempt === 1) {
          return new Response("busy", { status: 503, statusText: "Service Unavailable" });
        }
        return new Response(JSON.stringify({ offsets: [{ partition: 0, offset: 9 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const pub = createHttpProxyEventBusPublisher({
        baseUrl: "https://pandaproxy.internal/",
        authToken: "tok_secret_123",
        retryBaseDelayMs: 0,
        maxRetries: 2,
        fetchImpl: retryFetch as typeof fetch,
      });

      const okRes = await pub.publish("impressions", [envItem]);
      expect(okRes).toEqual({
        ok: true,
        transport: "http_proxy",
        accepted: 1,
        failed: 0,
        fallbackUsed: false,
        status: 200,
      });
      expect(seenCalls).toHaveLength(2);
      expect(seenCalls[0].url).toBe(
        "https://pandaproxy.internal/topics/xea.analytics.impressions.v1"
      );
      expect((seenCalls[0].init.headers as Record<string, string>).Authorization).toBe(
        "Bearer tok_secret_123"
      );
      expect(seenCalls[0].init.body).toBe(seenCalls[1].init.body);
      const parsedBody = JSON.parse(String(seenCalls[0].init.body));
      expect(parsedBody.records).toEqual([{ key: "ad-42", value: envItem }]);

      // 2) Client 401 error MUST NOT retry
      const authFailFetch = vi.fn(async () => new Response("unauthorized", { status: 401 }));
      const authPub = createHttpProxyEventBusPublisher({
        baseUrl: "https://pandaproxy.internal",
        retryBaseDelayMs: 0,
        maxRetries: 3,
        fetchImpl: authFailFetch as typeof fetch,
      });
      const authRes = await authPub.publish("impressions", [envItem]);
      expect(authRes.ok).toBe(false);
      expect(authRes.status).toBe(401);
      expect(authFailFetch).toHaveBeenCalledTimes(1);

      // 3) Mixed topics / kafka_topics in a single batch MUST be rejected before calling fetch
      const mixedTopicEnv = createEventBusEnvelope(
        "ctaClicks",
        { ad_id: "ad-42", user_hash: "u_hash42" },
        { event_id: "evt-mixed", event_ver: 1735020001000, partition_key: "ad-42" }
      );
      const mixedFetch = vi.fn();
      const mixedPub = createHttpProxyEventBusPublisher({
        baseUrl: "https://pandaproxy.internal",
        fetchImpl: mixedFetch as typeof fetch,
      });
      const mixedRes = await mixedPub.publish("impressions", [envItem, mixedTopicEnv]);
      expect(mixedRes.ok).toBe(false);
      expect(mixedRes.error).toContain("topic mismatch");
      expect(mixedFetch).not.toHaveBeenCalled();

      // 4) Explicit empty baseUrl MUST NOT silently fall back to env.EVENT_BUS_HTTP_URL
      process.env.EVENT_BUS_HTTP_URL = "https://should-not-be-used.internal";
      const emptyUrlFetch = vi.fn();
      const emptyUrlPub = createHttpProxyEventBusPublisher({
        baseUrl: "",
        fetchImpl: emptyUrlFetch as typeof fetch,
      });
      const emptyUrlRes = await emptyUrlPub.publish("impressions", [envItem]);
      expect(emptyUrlRes.ok).toBe(false);
      expect(emptyUrlRes.error).toContain("EVENT_BUS_HTTP_URL");
      expect(emptyUrlFetch).not.toHaveBeenCalled();

      // 5) NaN maxRetries / retryBaseDelayMs MUST still attempt fetch with safe defaults
      const nanRetryFetch = vi.fn(async () => new Response("", { status: 200 }));
      const nanRetryPub = createHttpProxyEventBusPublisher({
        baseUrl: "https://pandaproxy.internal",
        maxRetries: Number.NaN,
        retryBaseDelayMs: Number.NaN,
        fetchImpl: nanRetryFetch as typeof fetch,
      });
      const nanRetryRes = await nanRetryPub.publish("impressions", [envItem]);
      expect(nanRetryRes.ok).toBe(true);
      expect(nanRetryFetch).toHaveBeenCalledTimes(1);

      // 6) HTTP 200 embedded error bodies, truncated offsets, and null offset entries MUST fail
      for (const badBody of [
        { error_code: 40403, message: "Topic not found" },
        { error: "max daily requests limit exceeded" },
        { offsets: [] },
        { offsets: [null] },
      ]) {
        const bad200Pub = createHttpProxyEventBusPublisher({
          baseUrl: "https://pandaproxy.internal",
          retryBaseDelayMs: 0,
          fetchImpl: (async () => new Response(JSON.stringify(badBody), { status: 200 })) as typeof fetch,
        });
        const bad200Res = await bad200Pub.publish("impressions", [envItem]);
        expect(bad200Res.ok).toBe(false);
      }
    });

    it("falls back automatically to Redis queue on full or partial HTTP failure without regenerating event_id", async () => {
      const {
        createEventBusEnvelope,
        createHttpProxyEventBusPublisher,
        createRedisQueueEventBusPublisher,
        publishWithEventBusFallback,
      } = await import("../analytics/eventBusAdapter");

      const e1 = createEventBusEnvelope(
        "ctaClicks",
        { ad_id: "ad-1", user_hash: "u_1", click_type: "whatsapp" },
        { event_id: "evt-cta-1", event_ver: 1001, partition_key: "ad-1" }
      );
      const e2 = createEventBusEnvelope(
        "ctaClicks",
        { ad_id: "ad-2", user_hash: "u_2", click_type: "website" },
        { event_id: "evt-cta-2", event_ver: 1002, partition_key: "ad-2" }
      );

      const fallbackReceived: any[] = [];
      const redisFallback = createRedisQueueEventBusPublisher(async (_topic, envs) => {
        fallbackReceived.push(...envs);
        return true;
      });

      // Partial broker rejection via offsets array -> ONLY failed record goes to Redis fallback
      const partialHttp = createHttpProxyEventBusPublisher({
        baseUrl: "https://pandaproxy.internal",
        retryBaseDelayMs: 0,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              offsets: [
                { partition: 0, offset: 1 },
                { error_code: 40001, error: "Temporary partition leader change" },
              ],
            }),
            { status: 200 }
          )) as typeof fetch,
      });

      const partialRes = await publishWithEventBusFallback("ctaClicks", [e1, e2], {
        httpPublisher: partialHttp,
        redisFallbackPublisher: redisFallback,
        env: {
          NODE_ENV: "test",
          EVENT_BUS_MODE: "http_proxy",
          EVENT_BUS_HTTP_URL: "https://pandaproxy.internal",
        },
      });
      expect(partialRes.ok).toBe(true);
      expect(partialRes.fallbackUsed).toBe(true);
      expect(partialRes.accepted).toBe(2);
      expect(partialRes.failed).toBe(0);
      expect(fallbackReceived).toHaveLength(1);
      expect(fallbackReceived[0].event_id).toBe("evt-cta-2");
      expect(fallbackReceived[0].event_ver).toBe(1002);

      // Invalid PII envelope MUST NOT bypass validation via Redis fallback
      const piiFallback: any[] = [];
      const piiRes = await publishWithEventBusFallback(
        "ctaClicks",
        [
          createEventBusEnvelope(
            "ctaClicks",
            { ad_id: "ad-x", user_email: "leak@example.com" },
            { event_id: "evt-leak", event_ver: 2000, partition_key: "ad-x" }
          ),
        ],
        {
          httpPublisher: partialHttp,
          redisFallbackPublisher: createRedisQueueEventBusPublisher(async (_t, envs) => {
            piiFallback.push(...envs);
            return true;
          }),
          env: {
            NODE_ENV: "test",
            EVENT_BUS_MODE: "http_proxy",
            EVENT_BUS_HTTP_URL: "https://pandaproxy.internal",
          },
        }
      );
      expect(piiRes.ok).toBe(false);
      expect(piiFallback).toHaveLength(0);

      // Out-of-bounds failedIndexes MUST fall back all envelopes rather than reporting ok with 0 delivered
      const oobReceived: any[] = [];
      const oobHttp = {
        mode: "http_proxy" as const,
        async publish() {
          return {
            ok: false,
            transport: "http_proxy" as const,
            accepted: 0,
            failed: 1,
            fallbackUsed: false,
            error: "broker error",
            failedIndexes: [99],
          };
        },
      };
      const oobRes = await publishWithEventBusFallback("ctaClicks", [e1], {
        httpPublisher: oobHttp,
        redisFallbackPublisher: createRedisQueueEventBusPublisher(async (_t, envs) => {
          oobReceived.push(...envs);
          return true;
        }),
        env: {
          NODE_ENV: "test",
          EVENT_BUS_MODE: "http_proxy",
          EVENT_BUS_HTTP_URL: "https://pandaproxy.internal",
        },
      });
      expect(oobRes.ok).toBe(true);
      expect(oobRes.fallbackUsed).toBe(true);
      expect(oobReceived).toHaveLength(1);
      expect(oobReceived[0].event_id).toBe("evt-cta-1");
    });

    it("wires lib/clickhouse.ts opt-in http_proxy mode with transparent Redis fallback preserving event_id", async () => {
      vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
      vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
      vi.stubEnv("PSEUDONYM_SALT", "rec32-salt-123456");
      vi.stubEnv("EVENT_BUS_MODE", "http_proxy");
      vi.stubEnv("EVENT_BUS_HTTP_URL", "https://pandaproxy.internal");
      vi.stubEnv("EVENT_BUS_AUTH_TOKEN", "bus-token");

      const pushedToRedis: Array<{ key: string; items: string[] }> = [];
      const fakeRedis = {
        status: "ready",
        pipeline: () => {
          const ops: Array<() => unknown> = [];
          const pipe = {
            rpush(key: string, ...items: string[]) {
              ops.push(() => {
                pushedToRedis.push({ key, items });
                return items.length;
              });
              return pipe;
            },
            ltrim() {
              ops.push(() => "OK");
              return pipe;
            },
            async exec() {
              return ops.map((fn) => [null, fn()]);
            },
          };
          return pipe;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({ insert: vi.fn(async () => {}) }),
      }));

      let returnOk = true;
      const fetchMock = vi.fn(async () =>
        returnOk
          ? new Response(JSON.stringify({ offsets: [{ partition: 0, offset: 5 }] }), { status: 200 })
          : new Response("down", { status: 500 })
      );
      vi.stubGlobal("fetch", fetchMock);

      const ch = await import("@/lib/clickhouse");
      expect(ch.getClickHouseEventBusMode()).toBe("http_proxy");

      // Primary HTTP proxy succeeds -> no Redis write, no raw email in payload
      const sentPrimary = await ch.streamImpressionsToClickHouse([
        {
          event_id: "evt-rec32-1",
          event_ver: 1735020001000,
          ad_id: "ad-bus-1",
          user_email: "alice@example.com",
          cost_per_impression: 10,
          interaction_type: "view",
        },
      ]);
      expect(sentPrimary).toBe(true);
      expect(pushedToRedis).toHaveLength(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sentPayload = String((fetchMock.mock.calls[0] as any)[1]?.body);
      expect(sentPayload).toContain("evt-rec32-1");
      expect(sentPayload).not.toContain("alice@example.com");

      // Primary HTTP proxy fails -> transparently falls back to ch:{impressions}:queue with same event_id
      returnOk = false;
      const sentFallback = await ch.streamImpressionsToClickHouse([
        {
          event_id: "evt-rec32-2",
          event_ver: 1735020002000,
          ad_id: "ad-bus-2",
          user_email: "bob@example.com",
          cost_per_impression: 10,
          interaction_type: "view",
        },
      ]);
      expect(sentFallback).toBe(true);
      expect(pushedToRedis).toHaveLength(1);
      expect(pushedToRedis[0].key).toBe(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue);
      const queuedObj = JSON.parse(pushedToRedis[0].items[0]);
      expect(queuedObj.event_id).toBe("evt-rec32-2");
      expect(queuedObj.event_ver).toBe(1735020002000);
      expect(queuedObj.user_email).toBeUndefined();

      // Kafka/Redpanda-only producer (NO CLICKHOUSE_HOST / CLICKHOUSE_PASSWORD) still publishes
      vi.resetModules();
      delete process.env.CLICKHOUSE_HOST;
      delete process.env.CLICKHOUSE_PASSWORD;
      vi.stubEnv("PSEUDONYM_SALT", "rec32-salt-123456");
      vi.stubEnv("EVENT_BUS_MODE", "http_proxy");
      vi.stubEnv("EVENT_BUS_HTTP_URL", "https://pandaproxy.internal");
      let proxyOnlyOk = true;
      const proxyOnlyFetch = vi.fn(async () =>
        proxyOnlyOk
          ? new Response(JSON.stringify({ offsets: [{ partition: 0, offset: 7 }] }), { status: 200 })
          : new Response("down", { status: 500 })
      );
      vi.stubGlobal("fetch", proxyOnlyFetch);
      vi.doMock("@/lib/redis", () => ({
        default: { status: "close" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      const chProxyOnly = await import("@/lib/clickhouse");
      expect(
        await chProxyOnly.streamImpressionsToClickHouse([
          {
            event_id: "evt-proxy-only-1",
            event_ver: 1735020003000,
            ad_id: "ad-proxy-1",
            user_email: "carol@example.com",
            cost_per_impression: 5,
            interaction_type: "view",
          },
        ])
      ).toBe(true);
      expect(proxyOnlyFetch).toHaveBeenCalledTimes(1);

      // When HTTP proxy AND Redis are both down and no ClickHouse creds exist, return false (no dead L1 buffer)
      proxyOnlyOk = false;
      expect(
        await chProxyOnly.streamImpressionsToClickHouse([
          {
            event_id: "evt-proxy-only-2",
            event_ver: 1735020004000,
            ad_id: "ad-proxy-2",
            user_email: "dave@example.com",
            cost_per_impression: 5,
            interaction_type: "view",
          },
        ])
      ).toBe(false);
    });
  });

  describe("4. render.yaml & 003_kafka_redpanda_event_bus_blueprint.sql contracts", () => {
    it("preserves Rec #19 crons & Rec #20 PSEUDONYM_SALT and declares optional R2/EventBus sync:false env vars", () => {
      const yaml = readRepoFile("render.yaml");

      // Active cron jobs remain single-region oregon (no duplicate frankfurt/singapore crons)
      for (const cronName of [
        "xea-cron-flush-impressions",
        "xea-cron-process-payouts",
        "xea-cron-process-rollover",
        "xea-cron-reconcile-ledger",
        "xea-cron-database-cleanup",
      ]) {
        expect(yaml.match(new RegExp(`name:\\s*${cronName}\\b`, "g"))).toHaveLength(1);
      }

      // Optional env vars declared with sync: false (never hardcoded secrets)
      for (const key of [
        "R2_PUBLIC_URL",
        "NEXT_PUBLIC_R2_PUBLIC_URL",
        "EVENT_BUS_MODE",
        "EVENT_BUS_HTTP_URL",
        "EVENT_BUS_AUTH_TOKEN",
      ]) {
        expect(yaml).toMatch(new RegExp(`key:\\s*${key}\\s*\\n\\s*sync:\\s*false`));
      }

      // Rec #20 PSEUDONYM_SALT preserved on worker; xea-hls-worker includes R2_PUBLIC_URL (sync: false)
      const workerSection = yaml
        .split("name: xea-background-worker")[1]
        .split("name: xea-hls-worker")[0];
      expect(workerSection).toMatch(/key:\s*PSEUDONYM_SALT\s*\n\s*sync:\s*false/);
      const hlsSection = yaml
        .split("name: xea-hls-worker")[1]
        .split("name: xea-cron-flush-impressions")[0];
      expect(hlsSection).toMatch(/key:\s*R2_PUBLIC_URL\s*\n\s*sync:\s*false/);

      // Multi-region EU/APAC templates are commented out so no unintended billing
      const uncommentedYaml = yaml
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      expect(uncommentedYaml).not.toMatch(/name:\s*xea-web-(?:eu|apac)\b/);
      expect(uncommentedYaml).not.toMatch(/name:\s*xea-background-worker-(?:eu|apac)\b/);
      expect(yaml).toContain("#     name: xea-web-eu");
      expect(yaml).toContain("#     name: xea-web-apac");
    });

    it("keeps 003_kafka_redpanda_event_bus_blueprint.sql commented and aligned with Rec #20 schemas", () => {
      const sql = readRepoFile("scripts/clickhouse/003_kafka_redpanda_event_bus_blueprint.sql");
      const nonCommentLines = sql
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("--"));

      expect(nonCommentLines).toEqual([]);

      // Target tables & exact Rec #20 column names
      for (const col of [
        "default.ad_impressions_v2",
        "event_id",
        "event_ver",
        "event_time",
        "event_date",
        "ad_id",
        "user_hash",
        "cost_per_impression",
        "interaction_type",
        "device_type",
        "country",
        "count_delta",
        "default.ad_cta_clicks",
        "click_type",
        "click_delta",
        "default.traffic_geo_daily",
        "day_date",
        "country_code",
        "city",
        "visits",
        "default.event_bus_dlq",
        "default.mv_kafka_traffic_geo_daily_dlq",
        "toDateOrZero",
      ]) {
        expect(sql).toContain(col);
      }
    });
  });
});
