import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const MIG_REC28 = "supabase/migrations/20261223180000_decouple_claim_earning_hot_locks_rec28.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionDef(sql: string, fnName: string): { header: string; body: string; full: string } {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\s*\\([\\s\\S]*?\\$\\$;`,
    "i",
  );
  const match = sql.match(re);
  if (!match) {
    throw new Error(`Function public.${fnName} not found in migration`);
  }
  const full = match[0];
  const asIdx = full.indexOf("AS $$");
  const endIdx = full.lastIndexOf("$$;");
  if (asIdx < 0 || endIdx <= asIdx) {
    throw new Error(`Could not split header/body for public.${fnName}`);
  }
  return {
    header: full.slice(0, asIdx),
    body: full.slice(asIdx + 5, endIdx),
    full,
  };
}

interface CohortCounterRow {
  enrolledCount: number;
  reservedSlots: number;
  effectiveCap: number;
  broadeningStage: number;
}

/**
 * Pure simulation of the ad_cohort_counters state transitions inside
 * claim_ad_earning_atomic and record_ad_seen.
 */
function applyCohortTransition(
  counter: CohortCounterRow,
  event: {
    existingViews: number;
    isFreshEnrollment: boolean;
    skipProgress: boolean;
    isExhausted: boolean;
    effectiveCap: number;
    broadeningStage: number;
  },
): CohortCounterRow {
  if (event.skipProgress || event.effectiveCap <= 1) {
    return { ...counter };
  }
  if (event.isExhausted) {
    return {
      enrolledCount: 0,
      reservedSlots: 0,
      effectiveCap: event.effectiveCap,
      broadeningStage: Math.max(counter.broadeningStage, event.broadeningStage),
    };
  }
  if (event.isFreshEnrollment) {
    return {
      ...counter,
      enrolledCount: counter.enrolledCount + 1,
      reservedSlots: counter.reservedSlots + Math.max(0, event.effectiveCap - 1),
    };
  }
  if (event.existingViews < event.effectiveCap) {
    if (event.existingViews + 1 >= event.effectiveCap) {
      return {
        ...counter,
        enrolledCount: Math.max(0, counter.enrolledCount - 1),
        reservedSlots: Math.max(0, counter.reservedSlots - 1),
      };
    }
    return {
      ...counter,
      reservedSlots: Math.max(0, counter.reservedSlots - 1),
    };
  }
  return { ...counter };
}

describe("Recommendation #28: Decouple claim_ad_earning_atomic hot locks, ad_cohort scan & affiliate users updates", () => {
  const rawSql = readRepo(MIG_REC28);
  const sql = stripSqlComments(rawSql);

  it("passes ALL CI migration lint rules across the entire supabase/migrations directory", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    const legacyKnownDuplicates = new Set(["003", "008", "20261220020000"]);
    const seen = new Map<string, string>();
    const errors: string[] = [];

    for (const file of files) {
      const prefix = file.split("_")[0];
      if (seen.has(prefix)) {
        if (!legacyKnownDuplicates.has(prefix) || file >= "20261221") {
          errors.push(`Duplicate migration prefix ${prefix}: ${seen.get(prefix)} & ${file}`);
        }
      } else {
        seen.set(prefix, file);
      }
      if (file >= "20261221") {
        const content = fs.readFileSync(path.join(migDir, file), "utf8");
        const stripped = stripSqlComments(content);
        if (!stripped.trim()) errors.push(`Empty migration: ${file}`);
        if (/SECURITY\s+DEFINER/i.test(stripped)) {
          if (!/SET\s+search_path\s*=/i.test(stripped)) {
            errors.push(`SECURITY DEFINER missing SET search_path in ${file}`);
          }
          if (!/REVOKE\s+ALL/i.test(stripped)) {
            errors.push(`SECURITY DEFINER missing REVOKE ALL in ${file}`);
          }
        }
        // Match .github/workflows/db-migration.yml exact-value partial-index allowlist
        if (/\bILIKE\b/i.test(stripped)) {
          const isAllowlistedIndexMigration =
            file === "20261226140000_auto_restore_withdrawal_indexes_rec1.sql";
          const badIlikeLines = stripped.split(/\r?\n/).filter((line) => {
            if (!/\bILIKE\b/i.test(line)) return false;
            if (!isAllowlistedIndexMigration) return true;
            const upper = line.toUpperCase();
            return (
              line.includes("%") ||
              !upper.includes("NOT ILIKE") ||
              (!upper.includes("SUCCESS") && !upper.includes("EXPIRED_RESTORED"))
            );
          });
          if (badIlikeLines.length > 0) {
            errors.push(`Active ILIKE found in forward migration ${file}`);
          }
        }
        const bareIndexLines = content.split(/\r?\n/).filter(
          (l) =>
            /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
            !/CONCURRENTLY/i.test(l) &&
            !/ci:allow-blocking-index/i.test(l),
        );
        if (bareIndexLines.length > 0) {
          errors.push(`Non-CONCURRENTLY CREATE INDEX in ${file}: ${bareIndexLines.join("; ")}`);
        }
      }
    }

    expect(errors).toEqual([]);
    expect(sql).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it("A. replaces global ad_cohort advisory lock and steady-state ad_impressions scan with isolated public.ad_cohort_counters", () => {
    // Isolated counter table with strict RLS & non-negative invariants
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.ad_cohort_counters");
    expect(sql).toContain("enrolled_count INT NOT NULL DEFAULT 0 CHECK (enrolled_count >= 0)");
    expect(sql).toContain("reserved_slots INT NOT NULL DEFAULT 0 CHECK (reserved_slots >= 0)");
    expect(sql).toContain("ALTER TABLE public.ad_cohort_counters ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("REVOKE ALL ON TABLE public.ad_cohort_counters FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT ALL ON TABLE public.ad_cohort_counters TO service_role;");

    // Zero ALTER TABLE rewrite on addsactive
    expect(sql).not.toMatch(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?public\.addsactive/i);

    const claimFn = extractFunctionDef(sql, "claim_ad_earning_atomic");
    // ZERO ad_cohort advisory lock anywhere in claim_ad_earning_atomic
    expect(claimFn.body).not.toMatch(/pg_advisory_xact_lock/i);
    expect(claimFn.body).not.toContain("ad_cohort:");

    // Reads single PK row with FOR UPDATE first; only scans ad_impressions on lazy one-time seed or rare resync
    expect(claimFn.body).toContain("FROM public.ad_cohort_counters acc");
    expect(claimFn.body).toContain("ON CONFLICT (ad_id) DO NOTHING;");
    expect(claimFn.body).toContain("ELSIF v_cc_effective_cap <> v_effective_cap");
    expect(claimFn.body).toContain("enrolled_count = enrolled_count + 1");
    expect(claimFn.body).toContain("enrolled_count = GREATEST(0, enrolled_count - 1)");
    expect(claimFn.body).toContain("reserved_slots = GREATEST(0, reserved_slots - 1)");

    // Exact normalized deactivated_users check (no lower(du.email) full scan)
    expect(claimFn.body).not.toMatch(/lower\(\s*du\.email\s*\)/i);
    expect(claimFn.body).toContain("WHERE du.email = ai.user_email");

    // Verify get_ads_reserved_slots stays pure STABLE with O(1) counter read + LATERAL fallback
    const reservedFn = extractFunctionDef(sql, "get_ads_reserved_slots");
    expect(reservedFn.header).toMatch(/\bSTABLE\b/i);
    expect(reservedFn.header).toContain("SET search_path = public, pg_temp");
    expect(reservedFn.header).toContain("SET statement_timeout = '5s'");
    expect(reservedFn.header).toContain("SET lock_timeout = '2s'");
    expect(reservedFn.body).toContain("LEFT JOIN public.ad_cohort_counters acc ON acc.ad_id = s.id");
    expect(reservedFn.body).toContain("WHEN awc.acc_fresh THEN GREATEST(0, awc.cc_reserved_slots)::INTEGER");
    expect(reservedFn.body).toContain("LEFT JOIN LATERAL (");
    expect(reservedFn.body).toContain("WHERE NOT awc.acc_fresh");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_ads_reserved_slots(UUID[]) FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.get_ads_reserved_slots(UUID[]) TO service_role;");

    // Verify record_ad_seen keeps ad_cohort_counters aligned in canonical lock order:
    // ad_impressions -> ad_cohort_counters -> addsactive (no AB-BA deadlock with claim_ad_earning_atomic)
    const seenFn = extractFunctionDef(sql, "record_ad_seen");
    expect(seenFn.header).toContain("SET search_path = public, pg_temp");
    expect(seenFn.header).toContain("SET statement_timeout = '5s'");
    expect(seenFn.header).toContain("SET lock_timeout = '2s'");
    const impPos = seenFn.body.indexOf("INSERT INTO public.ad_impressions");
    const cohortLockPos = seenFn.body.indexOf("FROM public.ad_cohort_counters acc");
    const cohortPos = seenFn.body.indexOf("UPDATE public.ad_cohort_counters");
    const bulkPos = seenFn.body.indexOf("public.increment_ad_impressions_bulk(");
    expect(impPos).toBeGreaterThan(-1);
    expect(cohortLockPos).toBeGreaterThan(impPos);
    expect(cohortPos).toBeGreaterThan(cohortLockPos);
    expect(bulkPos).toBeGreaterThan(cohortPos);
    // Exhaustion reset MUST be guarded by v_counter_locked so addsactive -> ad_cohort_counters inversion is impossible
    expect(seenFn.body).toContain("v_counter_locked := FOUND;");
    expect(seenFn.body).toContain("IF v_counter_locked AND COALESCE(v_res.is_exhausted, FALSE) THEN");
    expect(seenFn.body).toContain("'is_mutual_view'");
    expect(seenFn.body).toContain("'already_seen'");
    expect(seenFn.body).toContain("'is_exhausted'");

    // Verify claim_ad_earning_atomic locks ad_cohort_counters BEFORE UPDATE addsactive for BOTH fresh AND returning retarget claims
    expect(claimFn.body).toContain("ELSIF NOT v_skip_progress AND v_effective_cap > 1 THEN");
    expect(claimFn.body).toContain("IF NOT v_skip_progress AND v_effective_cap > 1 AND v_counter_locked THEN");
    expect(claimFn.body).toContain("ELSIF v_cc_effective_cap = v_effective_cap AND COALESCE(v_existing_views, 0) < v_effective_cap THEN");
    const claimRetargetLockPos = claimFn.body.indexOf("ELSIF NOT v_skip_progress AND v_effective_cap > 1 THEN");
    const claimAddsUpdatePos = claimFn.body.indexOf("UPDATE public.addsactive");
    expect(claimRetargetLockPos).toBeGreaterThan(-1);
    expect(claimAddsUpdatePos).toBeGreaterThan(claimRetargetLockPos);
    // Exhaustion path must NOT INSERT a new row into ad_cohort_counters after locking addsactive
    const afterAddsUpdate = claimFn.body.slice(claimAddsUpdatePos);
    expect(afterAddsUpdate).not.toMatch(/INSERT\s+INTO\s+public\.ad_cohort_counters/i);
  });

  it("B. routes ALL affiliate yield to 64-way affiliate_yield_shards with ZERO direct affiliate UPDATE public.users", () => {
    const affFn = extractFunctionDef(sql, "credit_affiliate_platform_share_atomic");
    expect(affFn.header).toContain("SET search_path = public, pg_temp");
    expect(affFn.header).toContain("SET statement_timeout = '10s'");
    expect(affFn.header).toContain("SET lock_timeout = '2s'");

    // ZERO UPDATE public.users and ZERO advisory lock inside credit_affiliate_platform_share_atomic
    expect(affFn.body).not.toMatch(/UPDATE\s+public\.users/i);
    expect(affFn.body).not.toMatch(/pg_try_advisory_xact_lock/i);
    expect(affFn.body).not.toMatch(/pg_advisory_xact_lock/i);

    // Fails closed if affiliate_yield_shards table is missing
    expect(affFn.body).toContain("IF to_regclass('public.affiliate_yield_shards') IS NULL THEN");
    expect(affFn.body).toContain("ERRCODE = '42P01'");

    // Preserves 1.8% CPI mandate & 64-way deterministic shard routing without INT64_MIN overflow
    expect(affFn.body).toContain("ROUND((v_cpi * 0.018) / v_aff_count, 4)");
    expect(affFn.body).toContain(") & 9223372036854775807) % 64");
    expect(affFn.body).toContain("INSERT INTO public.affiliate_yield_shards");
    expect(affFn.body).toContain("'credited_direct', 0");
    expect(affFn.body).toContain("'credited_sharded', v_sharded_count");
    expect(affFn.body).toContain("'total_pool_share_pct', 1.8");
    // On lock_not_available subtransaction rollback, reported credited_sharded must be 0
    expect(affFn.body).toContain("'credited_sharded', 0");
    expect(affFn.body).not.toContain("'code', 'LOCK_TIMEOUT',\n            'credited_direct', 0,\n            'credited_sharded', v_sharded_count");

    // In claim_ad_earning_atomic, ONLY the claimant row (WHERE id = v_user_id) is ever updated
    const claimFn = extractFunctionDef(sql, "claim_ad_earning_atomic");
    const userUpdates = claimFn.body.match(/UPDATE\s+public\.users\b[\s\S]*?;/gi) || [];
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0]).toContain("WHERE id = v_user_id;");
    expect(claimFn.body).toContain("v_aff_res := public.credit_affiliate_platform_share_atomic(");
    expect(claimFn.body).toContain("v_affiliate_credited := COALESCE((v_aff_res->>'success')::boolean, FALSE);");

    // Verify flush_affiliate_yield_shards_atomic uses 64-bit lock + canonical users -> shards ordering,
    // SKIP LOCKED on multi-affiliate background sweeps, and sub-kobo remainder conservation
    const flushFn = extractFunctionDef(sql, "flush_affiliate_yield_shards_atomic");
    expect(flushFn.header).toContain("SET search_path = public, pg_temp");
    expect(flushFn.header).toContain("SET statement_timeout = '10s'");
    expect(flushFn.header).toContain("SET lock_timeout = '2s'");
    expect(flushFn.body).toContain("hashtextextended('aff_yield:' || v_aff.affiliate_email, 0)");
    expect(flushFn.body).toContain("FOR UPDATE SKIP LOCKED;");
    expect(flushFn.body).toContain("FLOOR(COALESCE(v_drained, 0) * 100.0) / 100.0");
    expect(flushFn.body).toContain("v_remainder := ROUND(GREATEST(0, COALESCE(v_drained, 0) - v_flush_amount), 4);");
    const lockUserPos = flushFn.body.indexOf("FROM public.users");
    const drainShardPos = flushFn.body.indexOf("UPDATE public.affiliate_yield_shards");
    expect(lockUserPos).toBeGreaterThan(-1);
    expect(drainShardPos).toBeGreaterThan(lockUserPos);
    expect(flushFn.body).toContain("WHERE email = v_aff.affiliate_email");
    expect(flushFn.body).toContain("WHERE id = v_aff_user_id;");

    // Verify active background drain jobs exist in the codebase
    const lifecycleSrc = readRepo("lib/workers/lifecycle.ts");
    const cronOrchSrc = readRepo("lib/services/cronOrchestrator.ts");
    const cleanupSrc = readRepo("lib/cron/databaseCleanupTasks.ts");
    const withdrawSrc = readRepo("supabase/functions/withdrawals-action/index.ts");
    expect(lifecycleSrc).toContain('flush_affiliate_yield_shards_atomic');
    expect(cronOrchSrc).toContain('flush_affiliate_yield_shards_atomic');
    expect(cleanupSrc).toContain('flush_affiliate_yield_shards_atomic');
    expect(withdrawSrc).toContain('flush_affiliate_yield_shards_atomic');
  });

  it("C. executes read-only advertiser/campaign lookups strictly BEFORE claimant users FOR UPDATE and removes notifications SQL I/O", () => {
    const claimFn = extractFunctionDef(sql, "claim_ad_earning_atomic");

    const userForUpdateMatch = /FROM\s+public\.users\s+u[\s\S]*?FOR\s+UPDATE\s*;/i.exec(claimFn.body);
    expect(userForUpdateMatch).not.toBeNull();
    const userLockPos = userForUpdateMatch!.index;

    const preLockSection = claimFn.body.slice(0, userLockPos);
    const lockSection = claimFn.body.slice(userLockPos);

    // Campaign read, rollover state, bidded_ads, ad_poll_votes, and advertiser lookup MUST execute before users FOR UPDATE
    expect(preLockSection).toContain("FROM public.addsactive");
    expect(preLockSection).toContain("FROM public.get_campaign_rollover_state(");
    expect(preLockSection).toContain("FROM public.bidded_ads ba");
    expect(preLockSection).toContain("FROM public.ad_poll_votes pv");
    expect(preLockSection).toContain("SELECT id, business_name, \"firstName\", username");
    expect(preLockSection).toContain("FROM public.users\n        WHERE email = v_payer_email\n        ORDER BY created_at ASC");

    // Critical section must NOT perform advertiser or enrichment lookups
    expect(lockSection).not.toContain("FROM public.bidded_ads");
    expect(lockSection).not.toContain("FROM public.ad_poll_votes");
    expect(lockSection).not.toContain("WHERE email = v_payer_email");

    // ZERO public.notifications reads or INSERTs anywhere inside claim_ad_earning_atomic
    expect(claimFn.body).not.toMatch(/public\.notifications/i);
    expect(claimFn.body).toContain("v_notifications_to_emit");
    expect(claimFn.body).toContain("'notifications_to_emit', v_notifications_to_emit");
    expect(claimFn.body).toContain("'monetization_notified', v_monetization_notified");
    expect(claimFn.body).toContain("'atw_notified', v_atw_notified");

    // Confirm Web & Edge callers already emit milestone notifications asynchronously post-RPC
    // and guard prevClicks when progress_skipped = true
    const webPost = readRepo("lib/earn/claimPostProcess.ts");
    const edgeProc = readRepo("supabase/functions/earn-payout/claimProcessor.ts");
    expect(webPost).toContain("checkAndNotifyClickAndAtwMilestones");
    expect(webPost).toContain("atomicResult.progress_skipped");
    expect(edgeProc).toContain("checkAndInsertEdgeMilestoneNotifications");
    expect(edgeProc).toContain("rpcResult.progress_skipped");
  });

  it("D. strictly preserves ALL Rec #2, #5, #11, #15, and #27 invariants", () => {
    const claimFn = extractFunctionDef(sql, "claim_ad_earning_atomic");

    // Rec #27 function headers & grants
    expect(claimFn.header).toContain("SECURITY DEFINER");
    expect(claimFn.header).toContain("SET search_path = public, pg_temp");
    expect(claimFn.header).toContain("SET statement_timeout = '10s'");
    expect(claimFn.header).toContain("SET lock_timeout = '2s'");
    expect(claimFn.body).not.toMatch(/SET\s+LOCAL\s+(?:lock_timeout|statement_timeout)/i);
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;",
    );

    // Rec #2: never claims agent_commission_applied = true
    expect(claimFn.body).not.toContain("agent_commission_applied");

    // Rec #5: balanced double-entry ledger & fail-closed public.payments check, zero swallows
    expect(claimFn.body).toContain("IF to_regclass('public.payments') IS NULL THEN");
    expect(claimFn.body).toContain("ERRCODE = '42P01'");
    expect(claimFn.body).toContain("PERFORM public.write_double_entry_ledger_pair(");
    expect(claimFn.body).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);

    // Rec #11: authoritative payout from cost_per_impression + clamped p_bonus_seconds, p_expected_rate ignored
    expect(claimFn.body).not.toMatch(/\bp_expected_rate\b/i);
    expect(claimFn.body).toContain("v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);");
    expect(claimFn.body).toContain("LEAST(20, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at))) - 20))::INT");
    expect(claimFn.body).toContain("v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;");
    expect(claimFn.body).toContain("v_earn_rate := ROUND((v_raw_cpi * v_attention_share)::numeric, 2);");

    // Rec #15: earn-specific tracking + p_skip_progress_counter guard
    expect(claimFn.header).toContain("p_skip_progress_counter BOOLEAN DEFAULT FALSE");
    expect(claimFn.body).toContain("last_earned_at");
    expect(claimFn.body).toContain("earned_count");
    expect(claimFn.body).toContain("today_earned_count");
    expect(claimFn.body).toContain("v_skip_progress");
    expect(claimFn.body).toContain("IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_effective_cap > 1 THEN");
  });

  it("simulates ad_cohort_counters O(1) lifecycle accurately across enrollment, retarget, completion, skip_progress, and exhaustion", () => {
    // Campaign with target I=10, effective_cap K=3 (supports 3 full users + 1 tail)
    let c: CohortCounterRow = { enrolledCount: 0, reservedSlots: 0, effectiveCap: 3, broadeningStage: 0 };

    // Fresh user A views 1/3 -> enrolls and reserves 2 slots
    c = applyCohortTransition(c, { existingViews: 0, isFreshEnrollment: true, skipProgress: false, isExhausted: false, effectiveCap: 3, broadeningStage: 0 });
    expect(c).toEqual({ enrolledCount: 1, reservedSlots: 2, effectiveCap: 3, broadeningStage: 0 });

    // Fresh user B views 1/3 -> enrolls and reserves 2 slots (total 4)
    c = applyCohortTransition(c, { existingViews: 0, isFreshEnrollment: true, skipProgress: false, isExhausted: false, effectiveCap: 3, broadeningStage: 0 });
    expect(c).toEqual({ enrolledCount: 2, reservedSlots: 4, effectiveCap: 3, broadeningStage: 0 });

    // User A calls Earn+ with skipProgress=true after /api/seen -> counter MUST NOT double-change
    c = applyCohortTransition(c, { existingViews: 1, isFreshEnrollment: false, skipProgress: true, isExhausted: false, effectiveCap: 3, broadeningStage: 0 });
    expect(c).toEqual({ enrolledCount: 2, reservedSlots: 4, effectiveCap: 3, broadeningStage: 0 });

    // User A views 2/3 -> still enrolled, reserves 1 fewer slot (total 3)
    c = applyCohortTransition(c, { existingViews: 1, isFreshEnrollment: false, skipProgress: false, isExhausted: false, effectiveCap: 3, broadeningStage: 0 });
    expect(c).toEqual({ enrolledCount: 2, reservedSlots: 3, effectiveCap: 3, broadeningStage: 0 });

    // User A views 3/3 (completion!) -> decrements enrolledCount AND reservedSlots
    c = applyCohortTransition(c, { existingViews: 2, isFreshEnrollment: false, skipProgress: false, isExhausted: false, effectiveCap: 3, broadeningStage: 0 });
    expect(c).toEqual({ enrolledCount: 1, reservedSlots: 2, effectiveCap: 3, broadeningStage: 0 });

    // Single-view ad (K=1) never mutates counter
    const single = applyCohortTransition({ enrolledCount: 0, reservedSlots: 0, effectiveCap: 1, broadeningStage: 0 }, { existingViews: 0, isFreshEnrollment: true, skipProgress: false, isExhausted: false, effectiveCap: 1, broadeningStage: 0 });
    expect(single).toEqual({ enrolledCount: 0, reservedSlots: 0, effectiveCap: 1, broadeningStage: 0 });

    // Exhaustion resets counter cleanly to zero
    c = applyCohortTransition(c, { existingViews: 1, isFreshEnrollment: false, skipProgress: false, isExhausted: true, effectiveCap: 3, broadeningStage: 0 });
    expect(c).toEqual({ enrolledCount: 0, reservedSlots: 0, effectiveCap: 3, broadeningStage: 0 });

    // Underflow protection when a stale-released user finishes after counter was reset
    c = applyCohortTransition(c, { existingViews: 2, isFreshEnrollment: false, skipProgress: false, isExhausted: false, effectiveCap: 3, broadeningStage: 1 });
    expect(c.enrolledCount).toBe(0);
    expect(c.reservedSlots).toBe(0);
  });

  it("verifies 1.8% affiliate pool math and non-negative 64-way shard bounds", () => {
    const computeCut = (cpi: number, affCount: number) =>
      Math.round(((cpi * 0.018) / affCount) * 10000) / 10000;

    // ₦25 CPI split across 2 active affiliates = ₦0.2250 each (total ₦0.4500 = 1.8%)
    expect(computeCut(25, 2)).toBe(0.225);
    expect(computeCut(100, 3)).toBe(0.6);
    expect(computeCut(50, 2)).toBe(0.45);

    // Masking with INT64_MAX (0x7fffffffffffffff) guarantees shard_id in [0, 63] even for INT64_MIN
    const int64Min = -(BigInt(1) << BigInt(63));
    const int64Max = (BigInt(1) << BigInt(63)) - BigInt(1);
    const shardFromMin = Number((int64Min & int64Max) % BigInt(64));
    const shardFromMax = Number((int64Max & int64Max) % BigInt(64));
    expect(shardFromMin).toBeGreaterThanOrEqual(0);
    expect(shardFromMin).toBeLessThan(64);
    expect(shardFromMax).toBeGreaterThanOrEqual(0);
    expect(shardFromMax).toBeLessThan(64);
  });
});
