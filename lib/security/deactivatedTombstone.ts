export const PERM_BAN_TOMBSTONE_REASONS = new Set([
  "admin_perm_banned",
  "perm_banned",
  "banned",
]);

export function isMissingTombstoneColumnError(err: unknown, column?: string): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "");
  const isMissing =
    code === "42703" ||
    code === "PGRST204" ||
    /column .* does not exist|could not find the .* column|schema cache/i.test(msg);
  if (!isMissing) return false;
  return column ? msg.toLowerCase().includes(column.toLowerCase()) : true;
}

export function isMissingTombstoneTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /relation .* does not exist|could not find the table/i.test(msg)
  );
}

export function isTombstoneRowPermBanned(
  row: { reason?: unknown } | null | undefined
): boolean {
  if (!row) return false;
  const reason = String(row.reason || "").toLowerCase().trim();
  return PERM_BAN_TOMBSTONE_REASONS.has(reason);
}

/**
 * Returns true when a `public.deactivated_users` row represents an ACTIVE
 * deactivation or permanent ban. Rows where `rejoined_at` is non-null AND
 * `reason` is not a permanent ban are retained strictly for AML pseudonym
 * linkage and MUST NOT block active users.
 */
export function isTombstoneRowActive(
  row: { email?: unknown; reason?: unknown; rejoined_at?: unknown } | null | undefined
): boolean {
  if (!row) return false;
  if (isTombstoneRowPermBanned(row)) return true;
  return row.rejoined_at === null || row.rejoined_at === undefined || row.rejoined_at === "";
}

/**
 * Records a `deactivated_users` tombstone WITHOUT overwriting an existing
 * row's `reason` on conflict (so `admin_perm_banned` / `perm_banned` /
 * `voluntary_deactivation` / `60_day_inactivity` reasons are never downgraded)
 * and without erasing any existing non-empty AML `pseudonym`.
 */
export async function recordDeactivatedTombstonePreservingReason(
  supabase: any,
  params: {
    email: string;
    reason: string;
    pseudonym?: string | null;
    deactivatedAt?: string;
  }
): Promise<{ ok: boolean; existingReason?: string | null; error?: unknown }> {
  const emailLower = String(params.email || "").toLowerCase().trim();
  if (!emailLower) return { ok: false, error: new Error("Invalid email") };

  const deactivatedAt = params.deactivatedAt || new Date().toISOString();
  const cleanPseudo =
    typeof params.pseudonym === "string" && params.pseudonym.trim()
      ? params.pseudonym.trim()
      : null;

  let includePseudonym = Boolean(cleanPseudo);
  let includeRejoinedAt = true;

  const buildInsertPayload = () => ({
    email: emailLower,
    reason: params.reason,
    deactivated_at: deactivatedAt,
    ...(includePseudonym && cleanPseudo ? { pseudonym: cleanPseudo } : {}),
    ...(includeRejoinedAt ? { rejoined_at: null } : {}),
  });

  // 1. Attempt INSERT first (never blindly `.upsert()`, which overwrites `reason` on conflict).
  for (let attempt = 0; attempt < 3; attempt++) {
    const insRes = await supabase.from("deactivated_users").insert(buildInsertPayload());
    const insErr = insRes?.error ?? null;
    if (!insErr) {
      return { ok: true, existingReason: params.reason };
    }
    if (includePseudonym && isMissingTombstoneColumnError(insErr, "pseudonym")) {
      console.warn(
        "⚠️ deactivated_users.pseudonym column not yet migrated; retrying tombstone insert without pseudonym."
      );
      includePseudonym = false;
      continue;
    }
    if (includeRejoinedAt && isMissingTombstoneColumnError(insErr, "rejoined_at")) {
      includeRejoinedAt = false;
      continue;
    }

    const pgCode = String((insErr as { code?: unknown }).code || "");
    const errMsg = String((insErr as { message?: unknown }).message || "").toLowerCase();
    const isConflict =
      pgCode === "23505" || errMsg.includes("duplicate key") || errMsg.includes("already exists");

    if (!isConflict) {
      console.error("❌ deactivated_users tombstone insert failed:", errMsg || insErr);
      return { ok: false, error: insErr };
    }

    // 2. Row already exists: preserve `reason` and any non-empty `pseudonym`.
    let existing: Record<string, any> | null = null;
    let selCols = "reason, pseudonym";
    for (let s = 0; s < 2; s++) {
      const selRes = await supabase
        .from("deactivated_users")
        .select(selCols)
        .eq("email", emailLower)
        .maybeSingle();
      if (!selRes?.error) {
        existing = selRes?.data ?? null;
        break;
      }
      if (selCols.includes("pseudonym") && isMissingTombstoneColumnError(selRes.error, "pseudonym")) {
        selCols = "reason";
        continue;
      }
      console.error(
        "❌ deactivated_users existing tombstone lookup failed:",
        selRes.error.message || selRes.error
      );
      return { ok: false, error: selRes.error };
    }

    const existingPseudo =
      typeof existing?.pseudonym === "string" && existing.pseudonym.trim()
        ? existing.pseudonym.trim()
        : null;
    const existingReason =
      typeof existing?.reason === "string" && existing.reason.trim()
        ? existing.reason.trim()
        : null;
    const incomingReasonNorm = String(params.reason || "").toLowerCase().trim();
    const existingReasonNorm = String(existingReason || "").toLowerCase().trim();
    const shouldUpgradeToPermBan =
      PERM_BAN_TOMBSTONE_REASONS.has(incomingReasonNorm) &&
      !PERM_BAN_TOMBSTONE_REASONS.has(existingReasonNorm);

    const updatePayload: Record<string, unknown> = {
      deactivated_at: deactivatedAt,
    };
    // Never downgrade a permanent ban or overwrite one soft reason with another,
    // but DO allow upgrading a softer reason (e.g. voluntary_deactivation) to a permanent ban.
    if (shouldUpgradeToPermBan) {
      updatePayload.reason = params.reason;
    }
    if (includeRejoinedAt) {
      updatePayload.rejoined_at = null;
    }
    if (includePseudonym && cleanPseudo && !existingPseudo) {
      updatePayload.pseudonym = cleanPseudo;
    }

    for (let u = 0; u < 3; u++) {
      const updRes = await supabase
        .from("deactivated_users")
        .update(updatePayload)
        .eq("email", emailLower);
      const updErr = updRes?.error ?? null;
      if (!updErr) {
        return {
          ok: true,
          existingReason: shouldUpgradeToPermBan ? params.reason : existingReason,
        };
      }
      if ("pseudonym" in updatePayload && isMissingTombstoneColumnError(updErr, "pseudonym")) {
        delete updatePayload.pseudonym;
        continue;
      }
      if ("rejoined_at" in updatePayload && isMissingTombstoneColumnError(updErr, "rejoined_at")) {
        delete updatePayload.rejoined_at;
        continue;
      }
      console.error("❌ deactivated_users tombstone update failed:", updErr.message || updErr);
      return { ok: false, error: updErr };
    }
  }

  return { ok: false, error: new Error("Tombstone write exhausted retries") };
}

/**
 * Marks a non-permanent-ban `deactivated_users` row as rejoined (`rejoined_at = now()`)
 * instead of deleting it, preserving the `email <-> deleted_hmac_*` AML linkage.
 */
export async function markTombstoneRejoined(
  supabase: any,
  email: string
): Promise<{
  ok: boolean;
  permanentlyBanned: boolean;
  migrationPending?: boolean;
  error?: unknown;
}> {
  const emailLower = String(email || "").toLowerCase().trim();
  if (!emailLower) return { ok: false, permanentlyBanned: false };

  let existing: Record<string, any> | null = null;
  let hasRejoinedCount = true;
  let selCols = "email, reason, rejoined_at, rejoined_count";
  for (let i = 0; i < 3; i++) {
    const res = await supabase
      .from("deactivated_users")
      .select(selCols)
      .eq("email", emailLower)
      .maybeSingle();
    if (!res?.error) {
      existing = res?.data ?? null;
      break;
    }
    if (isMissingTombstoneTableError(res.error)) {
      return { ok: true, permanentlyBanned: false };
    }
    if (selCols.includes("rejoined_count") && isMissingTombstoneColumnError(res.error, "rejoined_count")) {
      hasRejoinedCount = false;
      selCols = "email, reason, rejoined_at";
      continue;
    }
    if (selCols.includes("rejoined_at") && isMissingTombstoneColumnError(res.error, "rejoined_at")) {
      console.warn(
        "⚠️ deactivated_users.rejoined_at column not yet migrated; refusing to delete AML tombstone row on rejoin."
      );
      return { ok: false, permanentlyBanned: false, migrationPending: true, error: res.error };
    }
    return { ok: false, permanentlyBanned: false, error: res.error };
  }

  if (!existing) {
    return { ok: true, permanentlyBanned: false };
  }
  if (isTombstoneRowPermBanned(existing)) {
    return { ok: false, permanentlyBanned: true };
  }

  // Already marked rejoined — keep idempotent without double-incrementing rejoined_count.
  if (existing.rejoined_at) {
    return { ok: true, permanentlyBanned: false };
  }

  const nextCount = Math.max(0, Number(existing.rejoined_count || 0)) + 1;
  const payload: Record<string, unknown> = {
    rejoined_at: new Date().toISOString(),
    ...(hasRejoinedCount ? { rejoined_count: nextCount } : {}),
  };

  const runProtectedUpdate = async (body: Record<string, unknown>) => {
    let q: any = supabase
      .from("deactivated_users")
      .update(body)
      .eq("email", emailLower);
    // Include reason.is.null so legacy rows with NULL reason still match while permanent bans stay excluded.
    if (typeof q?.or === "function") {
      q = q.or("reason.is.null,reason.not.in.(admin_perm_banned,perm_banned,banned)");
    } else if (typeof q?.not === "function") {
      q = q.not("reason", "in", '("admin_perm_banned","perm_banned","banned")');
    }
    return typeof q?.select === "function" ? await q.select("email") : await q;
  };

  let updRes = await runProtectedUpdate(payload);
  if (updRes?.error) {
    if (
      hasRejoinedCount &&
      isMissingTombstoneColumnError(updRes.error, "rejoined_count")
    ) {
      delete payload.rejoined_count;
      updRes = await runProtectedUpdate(payload);
      if (updRes?.error) {
        if (String((updRes.error as { message?: unknown }).message || "").includes("PERM_BAN_TOMBSTONE_PROTECTED")) {
          return { ok: false, permanentlyBanned: true };
        }
        return {
          ok: false,
          permanentlyBanned: false,
          migrationPending: isMissingTombstoneColumnError(updRes.error, "rejoined_at"),
          error: updRes.error,
        };
      }
    } else {
      if (String((updRes.error as { message?: unknown }).message || "").includes("PERM_BAN_TOMBSTONE_PROTECTED")) {
        return { ok: false, permanentlyBanned: true };
      }
      return {
        ok: false,
        permanentlyBanned: false,
        migrationPending: isMissingTombstoneColumnError(updRes.error, "rejoined_at"),
        error: updRes.error,
      };
    }
  }

  // Detect concurrent permanent-ban race when PostgREST returns 0 updated rows.
  if (Array.isArray(updRes?.data) && updRes.data.length === 0) {
    const recheck = await supabase
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", emailLower)
      .maybeSingle();
    if (recheck?.error) {
      return { ok: false, permanentlyBanned: false, error: recheck.error };
    }
    if (recheck?.data && isTombstoneRowPermBanned(recheck.data)) {
      return { ok: false, permanentlyBanned: true };
    }
    if (recheck?.data && !recheck.data.rejoined_at) {
      return { ok: false, permanentlyBanned: false, error: new Error("Tombstone rejoin update affected 0 rows") };
    }
  }

  return { ok: true, permanentlyBanned: false };
}

/**
 * Fetches the subset of emails that currently have an ACTIVE (non-rejoined or
 * permanently banned) tombstone in `public.deactivated_users`.
 * Falls back cleanly if `rejoined_at` is not yet migrated.
 */
export async function fetchActiveDeactivatedEmailSet(
  supabase: any,
  emails: string[]
): Promise<{ set: Set<string>; errored: boolean }> {
  const unique = Array.from(
    new Set(emails.map((e) => String(e || "").toLowerCase().trim()).filter(Boolean))
  );
  const out = new Set<string>();
  if (unique.length === 0) return { set: out, errored: false };

  let cols = "email, reason, rejoined_at";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const q: any = supabase.from("deactivated_users").select(cols);
      if (typeof q?.in !== "function") return { set: out, errored: false };
      const res = await q.in("email", unique);
      if (res?.error) {
        if (isMissingTombstoneTableError(res.error)) return { set: out, errored: false };
        if (
          cols.includes("rejoined_at") &&
          isMissingTombstoneColumnError(res.error, "rejoined_at")
        ) {
          cols = "email, reason";
          continue;
        }
        return { set: out, errored: true };
      }
      const rows = Array.isArray(res?.data) ? res.data : [];
      for (const row of rows) {
        const em = String((row as any)?.email || "").toLowerCase().trim();
        if (!em) continue;
        if (cols.includes("rejoined_at")) {
          if (isTombstoneRowActive(row)) out.add(em);
        } else {
          out.add(em);
        }
      }
      return { set: out, errored: false };
    } catch {
      return { set: out, errored: true };
    }
  }
  return { set: out, errored: true };
}
