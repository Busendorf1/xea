import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";

export const READONLY_LOCKDOWN_REDIS_KEY = "system:readonly_lockdown";
const UNLOCKED_REDIS_CACHE_TTL_SECONDS = 60;

function parseLockdownFlag(raw: string | null | undefined): boolean | null {
  if (raw === null || raw === undefined) return null;
  const clean = String(raw).trim().toLowerCase();
  if (clean === "1" || clean === "true" || clean === "yes") return true;
  if (clean === "0" || clean === "false" || clean === "no") return false;
  return null;
}

function isMissingSchemaError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code || "");
  const msg = String(error.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    (msg.includes("could not find") && msg.includes("readonly_lockdown"))
  );
}

export async function readDurableReadonlyLockdownFromDb(): Promise<{
  active: boolean;
  found: boolean;
  missingSchema: boolean;
  updatedAt?: string | null;
  updatedBy?: string | null;
  reason?: string | null;
  error?: string;
}> {
  try {
    const query = supabaseAdmin
      .from("system_controls")
      .select("readonly_lockdown, readonly_lockdown_updated_at, readonly_lockdown_by, readonly_lockdown_reason")
      .eq("id", "primary")
      .maybeSingle();

    const { data, error } = await query;
    if (error) {
      const missingSchema = isMissingSchemaError(error);
      if (!missingSchema) {
        console.error("[readonlyLockdown] Failed to read system_controls:", {
          code: error.code,
          message: error.message,
        });
      }
      return {
        active: false,
        found: false,
        missingSchema,
        error: error.message || "system_controls read failed",
      };
    }

    if (!data || typeof (data as Record<string, unknown>).readonly_lockdown !== "boolean") {
      return { active: false, found: false, missingSchema: false };
    }

    const row = data as Record<string, unknown>;
    return {
      active: Boolean(row.readonly_lockdown),
      found: true,
      missingSchema: false,
      updatedAt: typeof row.readonly_lockdown_updated_at === "string" ? row.readonly_lockdown_updated_at : null,
      updatedBy: typeof row.readonly_lockdown_by === "string" ? row.readonly_lockdown_by : null,
      reason: typeof row.readonly_lockdown_reason === "string" ? row.readonly_lockdown_reason : null,
    };
  } catch (err: any) {
    console.error("[readonlyLockdown] Exception reading system_controls:", err?.message || err);
    return {
      active: false,
      found: false,
      missingSchema: false,
      error: err?.message || "system_controls read exception",
    };
  }
}

/**
 * Reads emergency read-only lockdown state with Redis fast path and durable
 * Postgres `public.system_controls` fallback so a Redis restart/failover cannot
 * silently lift an active lockdown.
 */
export async function readReadonlyLockdownState(): Promise<boolean> {
  if (isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const raw = await redisConnection.get(READONLY_LOCKDOWN_REDIS_KEY);
      const parsed = parseLockdownFlag(raw);
      if (parsed !== null) {
        return parsed;
      }
    } catch (err: any) {
      console.warn("[readonlyLockdown] Redis read failed, falling back to Postgres:", err?.message || err);
    }
  }

  const dbState = await readDurableReadonlyLockdownFromDb();
  if (dbState.found) {
    if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      try {
        if (dbState.active) {
          // Persist active lockdown in Redis with no expiry until explicitly lifted
          await redisConnection.set(READONLY_LOCKDOWN_REDIS_KEY, "1");
        } else {
          // Short cache for unlocked state so Redis restart re-checks Postgres
          await redisConnection.set(
            READONLY_LOCKDOWN_REDIS_KEY,
            "0",
            "EX",
            UNLOCKED_REDIS_CACHE_TTL_SECONDS
          );
        }
      } catch {}
    }
    return dbState.active;
  }

  return false;
}

export interface SetReadonlyLockdownResult {
  ok: boolean;
  statusCode: number;
  readonlyLockdown: boolean;
  previousState: boolean;
  error?: string;
}

/**
 * Durably toggles `public.system_controls.readonly_lockdown` FIRST, then mirrors
 * to Redis (`system:readonly_lockdown`). Rolls back Postgres if the Redis mirror
 * write fails so cluster state never silently diverges.
 */
export async function setReadonlyLockdownState(params: {
  enable?: boolean;
  adminEmail: string;
  reason?: string;
}): Promise<SetReadonlyLockdownResult> {
  const adminEmail = String(params.adminEmail || "").toLowerCase().trim();

  if (!isRedisReady()) {
    return {
      ok: false,
      statusCode: 503,
      readonlyLockdown: false,
      previousState: false,
      error: "Redis unavailable — cannot broadcast cluster-wide read-only lockdown.",
    };
  }

  const dbCurrent = await readDurableReadonlyLockdownFromDb();
  if (dbCurrent.error) {
    return {
      ok: false,
      statusCode: 503,
      readonlyLockdown: false,
      previousState: false,
      error: dbCurrent.missingSchema
        ? "Durable system_controls.readonly_lockdown schema is missing. Run migration before toggling lockdown."
        : "Database unavailable — cannot verify or persist read-only lockdown state.",
    };
  }

  const isCurrentlyActive = dbCurrent.active;
  const nextActive = typeof params.enable === "boolean" ? params.enable : !isCurrentlyActive;
  const nextReason =
    (typeof params.reason === "string" && params.reason.trim()) ||
    (nextActive ? "Emergency read-only lockdown enabled" : "Read-only lockdown lifted");
  const nowIso = new Date().toISOString();

  // 1. Write durably to Postgres FIRST
  try {
    const { error: upsertErr } = await supabaseAdmin.from("system_controls").upsert(
      {
        id: "primary",
        readonly_lockdown: nextActive,
        readonly_lockdown_updated_at: nowIso,
        readonly_lockdown_by: adminEmail,
        readonly_lockdown_reason: nextReason,
      },
      { onConflict: "id" }
    );

    if (upsertErr) {
      console.error("[readonlyLockdown] Failed to persist readonly_lockdown to system_controls:", {
        code: upsertErr.code,
        message: upsertErr.message,
      });
      return {
        ok: false,
        statusCode: 503,
        readonlyLockdown: isCurrentlyActive,
        previousState: isCurrentlyActive,
        error: "Failed to persist durable read-only lockdown state in database.",
      };
    }
  } catch (err: any) {
    console.error("[readonlyLockdown] Exception persisting readonly_lockdown:", err?.message || err);
    return {
      ok: false,
      statusCode: 503,
      readonlyLockdown: isCurrentlyActive,
      previousState: isCurrentlyActive,
      error: "Failed to persist durable read-only lockdown state in database.",
    };
  }

  // 2. Mirror to Redis for Edge / cluster enforcement
  try {
    if (nextActive) {
      await redisConnection.set(READONLY_LOCKDOWN_REDIS_KEY, "1");
    } else {
      await redisConnection.del(READONLY_LOCKDOWN_REDIS_KEY);
    }
  } catch (redisErr: any) {
    console.error(
      "[readonlyLockdown] Redis mirror failed — rolling back system_controls.readonly_lockdown:",
      redisErr?.message || redisErr
    );
    try {
      const { error: rollbackErr } = await supabaseAdmin.from("system_controls").upsert(
        {
          id: "primary",
          readonly_lockdown: isCurrentlyActive,
          readonly_lockdown_updated_at: dbCurrent.updatedAt ?? null,
          readonly_lockdown_by: dbCurrent.updatedBy ?? null,
          readonly_lockdown_reason: dbCurrent.reason ?? "Rollback after Redis mirror failure",
        },
        { onConflict: "id" }
      );
      if (rollbackErr) {
        console.error("[readonlyLockdown] CRITICAL: Failed to roll back system_controls:", rollbackErr);
      }
    } catch (rollbackEx: any) {
      console.error("[readonlyLockdown] CRITICAL: Exception rolling back system_controls:", rollbackEx?.message || rollbackEx);
    }

    return {
      ok: false,
      statusCode: 503,
      readonlyLockdown: isCurrentlyActive,
      previousState: isCurrentlyActive,
      error: "Redis mirror failed while updating read-only lockdown. Previous database state restored.",
    };
  }

  return {
    ok: true,
    statusCode: 200,
    readonlyLockdown: nextActive,
    previousState: isCurrentlyActive,
  };
}
