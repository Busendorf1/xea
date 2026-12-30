// supabase/functions/_shared/replayGuardDb.ts
// Fail-closed PostgreSQL fallback for replay guards & distributed locks when
// Upstash Redis is unreachable or exceeds its monthly command quota.

export interface DbReplayGuardSetNxEntry {
  key: string;
  value: string;
  ttlSeconds: number;
  optional?: boolean;
  ifNewKey?: string;
}

export interface DbReplayGuardSetExEntry {
  key: string;
  value: string;
  ttlSeconds: number;
}

export type DbReplayGuardCheckResult =
  | { ok: true; present: Record<string, string> }
  | { ok: false };

export type DbReplayGuardAcquireResult =
  | { ok: true; newKeys: string[] }
  | { ok: false; unavailable: true }
  | { ok: false; unavailable: false; reason: string; conflictKey: string };

let lastFallbackWarnMs = 0;

function logFallbackOnce(context: string): void {
  const now = Date.now();
  if (now - lastFallbackWarnMs >= 60_000) {
    lastFallbackWarnMs = now;
    console.warn(`⚠️ Redis replay/lock unavailable; using PostgreSQL fallback (${context}).`);
  }
}

export async function dbCheckReplayGuardKeys(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  keys: string[],
): Promise<DbReplayGuardCheckResult> {
  if (!supabase || typeof supabase.rpc !== "function") return { ok: false };
  const cleanKeys = Array.from(new Set(keys.map((k) => String(k || "").trim()).filter(Boolean)));
  if (cleanKeys.length === 0) return { ok: true, present: {} };
  if (cleanKeys.length > 32) return { ok: false };
  try {
    const res = await supabase.rpc("replay_guard_check_atomic", { p_keys: cleanKeys });
    if (res?.error || !res?.data || typeof res.data !== "object" || Array.isArray(res.data)) {
      return { ok: false };
    }
    const data = res.data as Record<string, unknown>;
    if (data.ok !== true || !data.present || typeof data.present !== "object" || Array.isArray(data.present)) {
      return { ok: false };
    }
    const present: Record<string, string> = {};
    for (const [k, v] of Object.entries(data.present as Record<string, unknown>)) {
      if (v !== null && v !== undefined) {
        present[k] = String(v);
      }
    }
    logFallbackOnce("check");
    return { ok: true, present };
  } catch {
    return { ok: false };
  }
}

export async function dbAcquireReplayGuard(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    checkAbsent?: string[];
    setNx?: DbReplayGuardSetNxEntry[];
    setEx?: DbReplayGuardSetExEntry[];
  },
): Promise<DbReplayGuardAcquireResult> {
  if (!supabase || typeof supabase.rpc !== "function") {
    return { ok: false, unavailable: true };
  }
  const checkAbsent = Array.from(
    new Set((params.checkAbsent || []).map((k) => String(k || "").trim()).filter(Boolean)),
  );
  const setNx: Array<Record<string, unknown>> = [];
  for (const e of params.setNx || []) {
    const key = e && typeof e.key === "string" ? e.key.trim() : "";
    const value = e && typeof e.value === "string" ? e.value : "";
    const ifNewKey = e && e.ifNewKey !== undefined && e.ifNewKey !== null ? String(e.ifNewKey).trim() : "";
    if (!key || key.length > 512 || !value || value.length > 512 || ifNewKey.length > 512) {
      return { ok: false, unavailable: true };
    }
    setNx.push({
      key,
      value,
      ttl_seconds: Math.max(1, Math.min(86_400, Math.floor(Number(e.ttlSeconds) || 0))),
      ...(e.optional || ifNewKey ? { optional: true } : {}),
      ...(ifNewKey ? { if_new_key: ifNewKey } : {}),
    });
  }
  const setEx: Array<Record<string, unknown>> = [];
  for (const e of params.setEx || []) {
    const key = e && typeof e.key === "string" ? e.key.trim() : "";
    const value = e && typeof e.value === "string" ? e.value : "";
    if (!key || key.length > 512 || !value || value.length > 512) {
      return { ok: false, unavailable: true };
    }
    setEx.push({
      key,
      value,
      ttl_seconds: Math.max(1, Math.min(86_400, Math.floor(Number(e.ttlSeconds) || 0))),
    });
  }

  if (checkAbsent.length === 0 && setNx.length === 0 && setEx.length === 0) {
    return { ok: true, newKeys: [] };
  }
  if (checkAbsent.length > 32 || setNx.length > 32 || setEx.length > 32) {
    return { ok: false, unavailable: true };
  }

  try {
    const res = await supabase.rpc("replay_guard_acquire_atomic", {
      p_check_absent: checkAbsent,
      p_set_nx: setNx,
      p_set_ex: setEx,
    });
    if (res?.error || !res?.data || typeof res.data !== "object" || Array.isArray(res.data)) {
      return { ok: false, unavailable: true };
    }
    const data = res.data as Record<string, unknown>;
    if (data.ok === true) {
      logFallbackOnce("acquire");
      const newKeys = Array.isArray(data.new_keys)
        ? data.new_keys.map((k) => String(k))
        : [];
      return { ok: true, newKeys };
    }
    const reason = String(data.reason || "");
    const conflictKey = String(data.conflict_key || "").trim();
    if (
      (reason === "absent_check_failed" || reason === "nx_conflict") &&
      conflictKey
    ) {
      logFallbackOnce("conflict");
      return { ok: false, unavailable: false, reason, conflictKey };
    }
    return { ok: false, unavailable: true };
  } catch {
    return { ok: false, unavailable: true };
  }
}

export async function dbReleaseReplayGuard(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  keys: string[],
  owner: string,
): Promise<void> {
  const cleanOwner = String(owner || "");
  if (!supabase || typeof supabase.rpc !== "function" || !cleanOwner) return;
  const cleanKeys = Array.from(new Set(keys.map((k) => String(k || "").trim()).filter(Boolean)));
  if (cleanKeys.length === 0 || cleanKeys.length > 32) return;
  try {
    await supabase.rpc("replay_guard_release_atomic", {
      p_keys: cleanKeys,
      p_owner: cleanOwner,
    });
  } catch {
    // Non-fatal: lease expires automatically via expires_at
  }
}

export type DbReplayGuardIncrResult =
  | { ok: true; allowed: boolean; count: number }
  | { ok: false };

export async function dbIncrReplayGuard(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  key: string,
  ttlSeconds: number,
  maxLimit?: number,
): Promise<DbReplayGuardIncrResult> {
  const cleanKey = String(key || "").trim();
  const safeTtl = Math.floor(Number(ttlSeconds) || 0);
  if (
    !supabase ||
    typeof supabase.rpc !== "function" ||
    !cleanKey ||
    cleanKey.length > 512 ||
    safeTtl < 1 ||
    safeTtl > 86_400
  ) {
    return { ok: false };
  }
  const hasLimit = maxLimit !== undefined && maxLimit !== null;
  const safeLimit = hasLimit ? Math.floor(Number(maxLimit)) : null;
  if (hasLimit && (!Number.isFinite(safeLimit) || (safeLimit as number) < 1 || (safeLimit as number) > 1_000_000)) {
    return { ok: false };
  }
  try {
    const res = await supabase.rpc("replay_guard_incr_atomic", {
      p_key: cleanKey,
      p_ttl_seconds: safeTtl,
      p_max_limit: safeLimit,
    });
    if (res?.error || !res?.data || typeof res.data !== "object" || Array.isArray(res.data)) {
      return { ok: false };
    }
    const data = res.data as Record<string, unknown>;
    if (data.ok !== true || typeof data.allowed !== "boolean") {
      return { ok: false };
    }
    const count = Number(data.count);
    if (!Number.isFinite(count) || count < 0) {
      return { ok: false };
    }
    logFallbackOnce("incr");
    return { ok: true, allowed: data.allowed, count: Math.floor(count) };
  } catch {
    return { ok: false };
  }
}
