import { z } from "zod";

const envSchema = z.object({
  AUTH0_SECRET: z.string().min(1, "AUTH0_SECRET is required"),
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
  const result = envSchema.safeParse(envObj);
  if (!result.success) {
    console.warn("⚠️ Environment Variable Warning:", result.error.format());
    return {
      AUTH0_SECRET: process.env.AUTH0_SECRET || "",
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
    const isWeakSecret =
      !parsedData.AUTH0_SECRET ||
      parsedData.AUTH0_SECRET.length < 32 ||
      parsedData.AUTH0_SECRET === "xea-default-auth0-secret-key-32ch" ||
      parsedData.AUTH0_SECRET === "default-development-secret-key-32-chars";

    if (isWeakSecret) {
      console.error(
        "🚨 CRITICAL SECURITY ERROR: AUTH0_SECRET is set to an insecure default placeholder or is under 32 characters in production. Generate a secure random 32+ char key!"
      );
    }
  }

  return parsedData;
};

export const env = getEnv();
