import { withSentryConfig } from "@sentry/nextjs";
try {
  const dns = require("dns");
  if (dns && typeof dns.setDefaultResultOrder === "function") {
    dns.setDefaultResultOrder("ipv4first");
  }
} catch {}

const nextConfig = {
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  poweredByHeader: false,
  serverExternalPackages: ["ioredis", "bullmq", "@clickhouse/client", "undici"],
  compress: true,
  images: {
    formats: ["image/avif", "image/webp"],
    remotePatterns: [
      { protocol: "https", hostname: "paayh.com" },
      { protocol: "https", hostname: "*.paayh.com" },
      { protocol: "https", hostname: "*.supabase.co" },
      { protocol: "https", hostname: "*.supabase.in" },
      { protocol: "https", hostname: "*.googleusercontent.com" },
      { protocol: "https", hostname: "*.gravatar.com" },
      ...(process.env.NODE_ENV !== "production"
        ? [
            { protocol: "http" as const, hostname: "localhost" },
            { protocol: "http" as const, hostname: "127.0.0.1" },
          ]
        : []),
    ],
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  eslint: {
    ignoreDuringBuilds: false,
  },
  async rewrites() {
    return [
      {
        source: "/cdn/storage/:path*",
        destination: "/api/media/:path*",
      },
    ];
  },
  async headers() {
    const isProd = process.env.NODE_ENV === "production";
    const scriptSrc = isProd
      ? "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://cdn.auth0.com;"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://challenges.cloudflare.com https://cdn.auth0.com;";

    const cspHeader = `
      default-src 'self';
      ${scriptSrc}
      style-src 'self' 'unsafe-inline';
      img-src 'self' data: blob: https:;
      media-src 'self' blob: data: https:;
      font-src 'self' data:;
      connect-src 'self' https: wss:;
      frame-src 'self' https://challenges.cloudflare.com https://checkout.korapay.com https://test-checkout.korapay.com;
      frame-ancestors 'none';
      worker-src 'self' blob:;
      object-src 'none';
      base-uri 'self';
      form-action 'self' https://*.auth0.com;
      ${isProd ? "upgrade-insecure-requests;" : ""}
    `
      .replace(/\s{2,}/g, " ")
      .trim();

    const noStoreHtmlHeaders = [
      {
        key: "Cache-Control",
        value: "no-store, no-cache, must-revalidate, private",
      },
      {
        key: "Pragma",
        value: "no-cache",
      },
      {
        key: "Expires",
        value: "0",
      },
    ];
    const authenticatedHtmlRoutes = [
      "/logged-in",
      "/logged-in/:path*",
      "/admin",
      "/admin/:path*",
      "/user/:path*",
      "/profile",
      "/profile/:path*",
      "/statement",
      "/statement/:path*",
      "/myads",
      "/myads/:path*",
      "/monetize",
      "/monetize/:path*",
      "/monetization",
      "/monetization/:path*",
      "/monetized",
      "/monetized/:path*",
      "/adPage",
      "/adPage/:path*",
      "/news",
      "/news/:path*",
      "/agent",
      "/agent/:path*",
      "/deactivate",
      "/deactivate/:path*",
      "/business-update",
      "/business-update/:path*",
      "/help",
      "/help/:path*",
    ];

    return [
      ...authenticatedHtmlRoutes.map((source) => ({
        source,
        headers: noStoreHtmlHeaders,
      })),
      {
        source: "/cdn/storage/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, s-maxage=31536000, stale-while-revalidate=86400, immutable",
          },
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
        ],
      },
      {
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: cspHeader,
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(self)",
          },
        ],
      },
    ];
  },
  webpack: (config: any, { isServer }: any) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
        dns: false,
        net: false,
        tls: false,
      };
    }
    config.module.exprContextCritical = false;
    return config;
  },
};

const isSentryConfigured = Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN || process.env.SENTRY_AUTH_TOKEN || process.env.SENTRY_DSN);

export default isSentryConfigured
  ? withSentryConfig(nextConfig, {
      org: "paayh",
      project: "javascript-nextjs",
      silent: !process.env.CI,
      widenClientFileUpload: true,
      webpack: {
        treeshake: {
          removeDebugLogging: true,
        },
      },
      sourcemaps: {
        deleteSourcemapsAfterUpload: true,
      },
    })
  : nextConfig;
