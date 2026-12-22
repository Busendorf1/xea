import { createClient } from "@supabase/supabase-js";

const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";
const isProdRuntime = process.env.NODE_ENV === "production" && !isBuildPhase && !process.env.VITEST;
const hasServiceRoleKey = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://placeholder.supabase.co";
// Never silently fall back to anon/publishable keys in production server runtime.
const serviceKey = hasServiceRoleKey
  ? process.env.SUPABASE_SERVICE_ROLE_KEY!.trim()
  : isProdRuntime
  ? ""
  : process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "placeholder-key";

export function isServiceRoleConfigured(): boolean {
  return hasServiceRoleKey;
}

if (typeof window === "undefined" && !hasServiceRoleKey) {
  if (isProdRuntime) {
    console.error(
      "🚨 CRITICAL CONFIG ERROR: SUPABASE_SERVICE_ROLE_KEY is missing in production runtime! Refusing silent anon-key fallback."
    );
  } else if (process.env.NODE_ENV === "production") {
    console.warn(
      "⚠️ Build/Test Notice: SUPABASE_SERVICE_ROLE_KEY is not defined; privileged queries will fail until configured."
    );
  } else {
    console.warn(
      "⚠️ WARNING: SUPABASE_SERVICE_ROLE_KEY is not defined in environment variables. " +
        "supabaseAdmin is falling back to public key. Queries on RLS-protected tables may return empty results!"
    );
  }
}

/**
 * Resilient timeout-controlled fetch wrapper.
 * Protects database calls from hanging indefinitely while adhering strictly
 * to Node.js / undici fetch specifications (avoiding forbidden headers like 'Connection').
 */
const createPooledFetch = (timeoutMs = 25000) => {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const mergedInit: RequestInit = {
      ...init,
      signal: init?.signal || controller.signal,
    };

    return fetch(input, mergedInit).finally(() => {
      clearTimeout(timeoutId);
    });
  };
};

export const supabaseAdmin = createClient(supabaseUrl, serviceKey || "missing-service-role-key", {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
  global: {
    fetch: createPooledFetch(25000), // Resilient 25s timeout for writes & RPCs over mobile hotspots
  },
});

// Configure Read Replica Client
const supabaseReadUrl = process.env.SUPABASE_READONLY_URL?.trim();
const supabaseReadServiceKey = process.env.SUPABASE_READONLY_SERVICE_ROLE_KEY?.trim();
const readReplicaConfigured = Boolean(supabaseReadUrl && supabaseReadServiceKey);

export function isReadReplicaConfigured(): boolean {
  return readReplicaConfigured;
}

export const supabaseReadOnly = readReplicaConfigured
  ? createClient(supabaseReadUrl!, supabaseReadServiceKey!, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
      global: {
        fetch: createPooledFetch(8000), // 8s timeout on read replica
      },
    })
  : supabaseAdmin;

if (readReplicaConfigured) {
  console.log("🚀 Database Read Replication enabled: Routing reads to replica.");
} else if (isProdRuntime) {
  console.warn(
    "⚠️ Read Replica not configured (SUPABASE_READONLY_URL / SUPABASE_READONLY_SERVICE_ROLE_KEY). Routing reads to primary database."
  );
} else {
  console.log("ℹ️ Read Replica config not found. Routing reads to primary database.");
}

export default supabaseAdmin;
