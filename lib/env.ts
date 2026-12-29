import { z } from "zod";

const envSchema = z.object({
  AUTH0_SECRET: z.string().min(1, "AUTH0_SECRET is required"),
  EARN_TOKEN_SECRET: z.string().optional(),
  AUTH0_BASE_URL: z.string().optional(),
  AUTH0_ISSUER_BASE_URL: z.string().optional(),
  AUTH0_CLIENT_ID: z.string().optional(),
  AUTH0_CLIENT_SECRET: z.string().optional(),

  NEXT_PUBLIC_SUPABASE_URL: z.string().min(1, "NEXT_PUBLIC_SUPABASE_URL is required"),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1, "NEXT_PUBLIC_SUPABASE_ANON_KEY is required"),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1, "SUPABASE_SERVICE_ROLE_KEY is required"),

  REDIS_HOST: z.string().default("127.0.0.1"),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_TLS: z.string().optional(),

  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});

export const getEnv = () => {
  let redisHost = process.env.REDIS_HOST;
  let redisPort = process.env.REDIS_PORT;
  let redisPassword = process.env.REDIS_PASSWORD;
  let redisTls = process.env.REDIS_TLS;

  if (process.env.REDIS_URL && process.env.REDIS_URL.startsWith("redis")) {
    try {
      const u = new URL(process.env.REDIS_URL);
      if (!redisHost || redisHost === "127.0.0.1") redisHost = u.hostname;
      if (!redisPort) redisPort = u.port || "6379";
      if (!redisPassword && u.password) {
        try {
          redisPassword = decodeURIComponent(u.password) || undefined;
        } catch {
          redisPassword = u.password || undefined;
        }
      }
      if (redisTls === undefined && u.protocol === "rediss:") redisTls = "true";
    } catch {}
  }

  const envObj = {
    ...process.env,
    REDIS_HOST: redisHost || "127.0.0.1",
    REDIS_PORT: redisPort || "6379",
    REDIS_PASSWORD: redisPassword,
    REDIS_TLS: redisTls,
    NEXT_PUBLIC_SUPABASE_ANON_KEY:
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      "",
  };
  const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";
  const isProdRuntime =
    process.env.NODE_ENV === "production" && !isBuildPhase && !process.env.VITEST;

  const result = envSchema.safeParse(envObj);
  if (!result.success) {
    const missingKeys = Object.keys(result.error.flatten().fieldErrors);
    if (isProdRuntime) {
      throw new Error(
        `CRITICAL SECURITY MISCONFIGURATION: Missing or invalid required environment variable(s) in production: ${missingKeys.join(", ") || "unknown"}`
      );
    }
    console.warn("⚠️ Environment Variable Warning:", result.error.format());
    return {
      AUTH0_SECRET: process.env.AUTH0_SECRET || "",
      EARN_TOKEN_SECRET: process.env.EARN_TOKEN_SECRET || undefined,
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL || "",
      NEXT_PUBLIC_SUPABASE_ANON_KEY:
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
        "",
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
      REDIS_HOST: redisHost || "127.0.0.1",
      REDIS_PORT: parseInt(String(redisPort || "6379"), 10),
      REDIS_PASSWORD: redisPassword || undefined,
      REDIS_TLS: redisTls || undefined,
      NODE_ENV: (process.env.NODE_ENV as "development" | "test" | "production") || "development",
    };
  }

  const parsedData = result.data;

  if (parsedData.NODE_ENV === "production") {
    const auth0SecretTrimmed = (parsedData.AUTH0_SECRET || "").trim();
    const isWeakSecret =
      !auth0SecretTrimmed ||
      auth0SecretTrimmed.length < 32 ||
      auth0SecretTrimmed === "xea-default-auth0-secret-key-32ch" ||
      auth0SecretTrimmed === "default-development-secret-key-32-chars" ||
      auth0SecretTrimmed === "placeholder-secret-must-be-32-characters-long";

    if (isWeakSecret) {
      const msg =
        "🚨 CRITICAL SECURITY ERROR: AUTH0_SECRET is set to an insecure default placeholder or is under 32 characters in production. Generate a secure random 32+ char key!";
      if (isProdRuntime) {
        throw new Error(msg);
      }
      console.error(msg);
    }

    const earnSecret = (parsedData.EARN_TOKEN_SECRET || "").trim();
    if (!earnSecret || earnSecret.length < 32 || earnSecret === "xea-default-auth0-secret-key-32ch") {
      console.warn(
        "⚠️ SECURITY WARNING: EARN_TOKEN_SECRET should be configured with a dedicated random 32+ character key separate from AUTH0_SECRET/NEXTAUTH_SECRET in production."
      );
    } else if (
      earnSecret === parsedData.AUTH0_SECRET ||
      (process.env.NEXTAUTH_SECRET && earnSecret === process.env.NEXTAUTH_SECRET.trim())
    ) {
      console.warn(
        "⚠️ SECURITY WARNING: EARN_TOKEN_SECRET must be distinct from AUTH0_SECRET and NEXTAUTH_SECRET in production."
      );
    }
  }

  return parsedData;
};

export const env = getEnv();
