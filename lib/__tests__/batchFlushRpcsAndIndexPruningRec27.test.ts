import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const root = process.cwd();
const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\s*\\([\\s\\S]*?\\$\\$;`,
    "i"
  );
  const match = sql.match(re);
  if (!match) {
    throw new Error(`Function public.${fnName} not found`);
  }
  return match[0];
}

describe("Recommendation #27 — Batch Flush RPC Hardening, Timeouts & Index Pruning", () => {
  const rpcSqlRaw = readRepoFile(
    "supabase/migrations/20261223160000_harden_batch_flush_rpcs_and_timeouts_rec27.sql"
  );
  const rpcSql = stripSqlComments(rpcSqlRaw);

  const indexSqlRaw = readRepoFile(
    "supabase/migrations/20261223170000_prune_redundant_bloated_indexes_rec27.sql"
  );
  const indexSql = stripSqlComments(indexSqlRaw);

  const flushWorkerSrc = readRepoFile("lib/ads/impressionFlushWorker.ts");
  const highlightBufferSrc = readRepoFile("lib/impressions/highlightBuffer.ts");

  describe("1. Migration 20261223160000 — zero temp tables, deterministic locking, duplicate aggregation, timeouts & grants", () => {
    it("completely eliminates TEMP TABLE _batch_imp_results and all CREATE TEMP TABLE / TRUNCATE catalog churn", () => {
      expect(rpcSql).not.toMatch(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE/i);
      expect(rpcSql).not.toMatch(/\b_batch_imp_results\b/i);
      expect(rpcSql).not.toMatch(/\bTRUNCATE\s+TABLE\b/i);
      expect(rpcSql).not.toMatch(/\bDROP\s+TABLE\b/i);
    });

    it("does NOT modify claim_ad_earning_atomic (strictly Rec #28 scope)", () => {
      expect(rpcSql).not.toMatch(
        /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.claim_ad_earning_atomic/i
      );
      expect(rpcSql).not.toMatch(
        /ALTER\s+FUNCTION\s+public\.claim_ad_earning_atomic/i
      );
      expect(rpcSql).not.toMatch(/claim_ad_earning_atomic\s*\(/i);
    });

    it("hardens all batch flush RPCs with search_path, statement_timeout, lock_timeout, duplicate aggregation, deterministic ORDER BY, and service_role-only grants", () => {
      const batchRpcs: Array<{ name: string; sig: string; orderedTables: string[] }> = [
        {
          name: "increment_ad_impressions_batch",
          sig: "UUID[], INT[]",
          orderedTables: ["addsactive", "adds", "completed_ads"],
        },
        {
          name: "increment_ad_clicks_batch",
          sig: "UUID[], TEXT[], INT[]",
          orderedTables: ["addsactive", "adds", "completed_ads"],
        },
        {
          name: "increment_ad_poll_votes_batch",
          sig: "UUID[], INT[], INT[]",
          orderedTables: ["addsactive", "adds", "completed_ads", "addscompleted"],
        },
        {
          name: "increment_ad_mutual_adds_batch",
          sig: "UUID[], INT[]",
          orderedTables: ["addsactive", "adds", "completed_ads"],
        },
        {
          name: "increment_ad_mutual_impressions_batch",
          sig: "UUID[], INT[]",
          orderedTables: ["addsactive", "adds", "completed_ads", "addscompleted"],
        },
        {
          name: "increment_highlight_impressions_batch",
          sig: "UUID[], INT[]",
          orderedTables: ["newsactive", "news"],
        },
      ];

      for (const rpc of batchRpcs) {
        const block = extractFunctionBlock(rpcSql, rpc.name);
        expect(block).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
        expect(block).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
        expect(block).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
        expect(block).toMatch(/GROUP\s+BY/i);
        expect(block).toMatch(/ORDER\s+BY\s+[\w.]+\s+ASC/i);
        expect(block).toMatch(/FOR\s+UPDATE/i);

        // Verify planner-independent imperative canonical table lock ordering
        if (rpc.name === "increment_ad_poll_votes_batch") {
          expect(block).toContain(
            "v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];"
          );
          expect(block).toMatch(/FOREACH\s+v_table\s+IN\s+ARRAY\s+v_tables\s+LOOP/i);
        } else {
          // Verify pre-lock PERFORM/EXECUTE pass locks tables in exact canonical order BEFORE any UPDATE
          const firstUpdateIdx = block.search(/\bUPDATE\s+public\./i);
          expect(firstUpdateIdx, `Expected UPDATE in ${rpc.name}`).toBeGreaterThan(-1);
          const lockPrefix = block.slice(0, firstUpdateIdx);
          let prevPos = -1;
          for (const tbl of rpc.orderedTables) {
            const tblMatch = new RegExp(`\\bpublic\\.${tbl}\\b`).exec(lockPrefix);
            const idx = tblMatch ? tblMatch.index : -1;
            expect(idx, `Expected pre-lock for public.${tbl} before UPDATE in ${rpc.name}`).toBeGreaterThan(-1);
            expect(
              idx,
              `Expected canonical pre-lock order for public.${tbl} in ${rpc.name}`
            ).toBeGreaterThan(prevPos);
            prevPos = idx;
          }
        }

        // Verify locked execute permissions
        expect(rpcSql).toContain(
          `REVOKE ALL ON FUNCTION public.${rpc.name}(${rpc.sig}) FROM PUBLIC, anon, authenticated;`
        );
        expect(rpcSql).toContain(
          `GRANT EXECUTE ON FUNCTION public.${rpc.name}(${rpc.sig}) TO service_role;`
        );
      }
    });

    it("hardens bulk_apply_atw_deltas, mark_rollover_notified_batch, upsert_traffic_rollups_batch_atomic, apply_ad_bookmark_count_deltas_batch, and flush_bookmark_last_viewed_batch", () => {
      const specs = [
        { name: "bulk_apply_atw_deltas", sig: "TEXT[], NUMERIC[]", timeout: "10s", lock: "2s", groupBy: true, forUpdate: true },
        { name: "mark_rollover_notified_batch", sig: "UUID[]", timeout: "10s", lock: "2s", groupBy: false, forUpdate: true },
        { name: "upsert_traffic_rollups_batch_atomic", sig: "JSONB, JSONB", timeout: "10s", lock: "2s", groupBy: true, forUpdate: false },
        { name: "apply_ad_bookmark_count_deltas_batch", sig: "UUID[], INTEGER[]", timeout: "5s", lock: "1500ms", groupBy: true, forUpdate: true },
        { name: "flush_bookmark_last_viewed_batch", sig: "TEXT[], TIMESTAMPTZ[]", timeout: "5s", lock: "1500ms", groupBy: true, forUpdate: true },
      ];

      for (const spec of specs) {
        const block = extractFunctionBlock(rpcSql, spec.name);
        expect(block).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
        expect(block).toContain(`SET statement_timeout = '${spec.timeout}'`);
        expect(block).toContain(`SET lock_timeout = '${spec.lock}'`);
        expect(block).toMatch(/ORDER\s+BY\s+[\s\S]*?\bASC\b/i);
        if (spec.groupBy) expect(block).toMatch(/GROUP\s+BY/i);
        if (spec.forUpdate) expect(block).toMatch(/FOR\s+UPDATE/i);
        expect(rpcSql).toContain(
          `REVOKE ALL ON FUNCTION public.${spec.name}(${spec.sig}) FROM PUBLIC, anon, authenticated;`
        );
        expect(rpcSql).toContain(
          `GRANT EXECUTE ON FUNCTION public.${spec.name}(${spec.sig}) TO service_role;`
        );
      }

      // Ensure mark_rollover_notified_batch locks addsactive -> adds before UPDATE
      const rolloverBlock = extractFunctionBlock(rpcSql, "mark_rollover_notified_batch");
      const firstUpd = rolloverBlock.search(/\bUPDATE\s+public\./i);
      const lockPrefix = rolloverBlock.slice(0, firstUpd);
      const addsActivePos = lockPrefix.search(/\bpublic\.addsactive\b/);
      const addsPos = lockPrefix.search(/\bpublic\.adds\b/);
      expect(addsActivePos).toBeGreaterThan(-1);
      expect(addsPos).toBeGreaterThan(addsActivePos);
    });

    it("hardens flush_ad_cta_clicks_batch and flush_ad_impression_telemetry_batch with ORDER BY, timeouts, and grants", () => {
      const ctaBlock = extractFunctionBlock(rpcSql, "flush_ad_cta_clicks_batch");
      expect(ctaBlock).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(ctaBlock).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(ctaBlock).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(ctaBlock).toMatch(/GROUP\s+BY\s+ad_id,\s*user_email,\s*click_type/i);
      expect(ctaBlock).toMatch(/ORDER\s+BY\s+ad_id\s+ASC,\s*user_email\s+ASC,\s*click_type\s+ASC/i);
      expect(ctaBlock).toMatch(/ORDER\s+BY\s+user_email\s+ASC/i);

      const telBlock = extractFunctionBlock(rpcSql, "flush_ad_impression_telemetry_batch");
      expect(telBlock).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(telBlock).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(telBlock).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(telBlock).toMatch(/GROUP\s+BY\s+ad_id,\s*user_email/i);
      expect(telBlock).toMatch(/ORDER\s+BY\s+ai\.ad_id\s+ASC,\s*ai\.user_email\s+ASC/i);
      expect(telBlock).toMatch(/FOR\s+UPDATE\s+OF\s+ai/i);
    });

    it("preserves exact parameter & return contract compatibility with impressionFlushWorker.ts and highlightBuffer.ts", () => {
      // increment_ad_impressions_batch
      const impBatch = extractFunctionBlock(rpcSql, "increment_ad_impressions_batch");
      expect(flushWorkerSrc).toContain('rpc("increment_ad_impressions_batch"');
      expect(impBatch).toContain("p_ad_ids UUID[]");
      expect(impBatch).toContain("p_deltas INT[]");
      expect(impBatch).toContain("ad_id UUID");
      expect(impBatch).toContain("new_impression_count BIGINT");
      expect(impBatch).toContain("target_impressions BIGINT");
      expect(impBatch).toContain("is_exhausted BOOLEAN");
      expect(impBatch).toContain("PERFORM public.archive_completed_ad(v_exhausted_id)");

      // increment_ad_clicks_batch
      const clickBatch = extractFunctionBlock(rpcSql, "increment_ad_clicks_batch");
      expect(flushWorkerSrc).toContain('rpc("increment_ad_clicks_batch"');
      expect(clickBatch).toContain("p_ad_ids UUID[]");
      expect(clickBatch).toContain("p_click_types TEXT[]");
      expect(clickBatch).toContain("p_deltas INT[]");
      expect(clickBatch).toContain("jsonb_build_object('success', true, 'updated_count'");

      // increment_ad_poll_votes_batch
      const pollBatch = extractFunctionBlock(rpcSql, "increment_ad_poll_votes_batch");
      expect(flushWorkerSrc).toContain('rpc("increment_ad_poll_votes_batch"');
      expect(pollBatch).toContain("p_ad_ids UUID[]");
      expect(pollBatch).toContain("p_option_indices INT[]");
      expect(pollBatch).toContain("p_deltas INT[]");
      expect(pollBatch).toContain("jsonb_build_object('success', true, 'updated_count'");

      // increment_ad_mutual_adds_batch
      const mutAddBatch = extractFunctionBlock(rpcSql, "increment_ad_mutual_adds_batch");
      expect(flushWorkerSrc).toContain('rpc("increment_ad_mutual_adds_batch"');
      expect(mutAddBatch).toContain("p_ad_ids UUID[]");
      expect(mutAddBatch).toContain("p_deltas INT[]");
      expect(mutAddBatch).toContain("mutual_adds_count");
      expect(mutAddBatch).toContain("jsonb_build_object('success', true, 'updated_count'");

      // increment_ad_mutual_impressions_batch
      const mutImpBatch = extractFunctionBlock(rpcSql, "increment_ad_mutual_impressions_batch");
      expect(flushWorkerSrc).toContain('rpc("increment_ad_mutual_impressions_batch"');
      expect(mutImpBatch).toContain("p_ad_ids UUID[]");
      expect(mutImpBatch).toContain("p_deltas INT[]");
      expect(mutImpBatch).toContain("new_mutual_impression_count BIGINT");
      expect(mutImpBatch).toContain("mutual_target_count BIGINT");
      expect(mutImpBatch).toContain("LEAST(");
      expect(mutImpBatch).toContain("addscompleted");
      expect(mutImpBatch).toMatch(/combined\s+AS\s*\(\s*SELECT\s+ua\.ad_id,\s*ua\.new_mutual,\s*ua\.target_mutual\s+FROM\s+upd_active\s+ua\s+UNION\s+ALL\s+SELECT\s+uc\.ad_id,\s*uc\.new_mutual,\s*uc\.target_mutual\s+FROM\s+upd_completed\s+uc\s*\)/i);
      expect(mutImpBatch).toMatch(/upd_adds\s+AS\s*\(\s*UPDATE\s+public\.adds\s+a\s+SET\s+mutual_impression_count\s*=\s*GREATEST\(COALESCE\(a\.mutual_impression_count,\s*0\),\s*c\.new_mutual::INT\)\s+FROM\s+combined\s+c\s+WHERE\s+a\.id\s*=\s*c\.ad_id/i);
      expect(mutImpBatch).not.toMatch(/\bimpression_count\s*=/i);
      expect(mutImpBatch).not.toMatch(/\bcompleted_at\s*=/i);

      // increment_highlight_impressions_bulk
      const hlBulk = extractFunctionBlock(rpcSql, "increment_highlight_impressions_bulk");
      expect(highlightBufferSrc).toContain('"increment_highlight_impressions_bulk"');
      expect(highlightBufferSrc).toContain("p_highlight_id");
      expect(highlightBufferSrc).toContain("p_count");
      expect(hlBulk).toContain("p_highlight_id UUID");
      expect(hlBulk).toContain("p_count INT DEFAULT 1");
      expect(hlBulk).toContain("SET search_path = public, pg_temp");
      expect(hlBulk).toContain("SET statement_timeout = '5s'");
      expect(hlBulk).toContain("SET lock_timeout = '2s'");
      expect(hlBulk).toContain("'success', v_updated");
      expect(hlBulk).toContain("'highlight_id', p_highlight_id");
      expect(hlBulk).toContain("'delta', v_count");
      expect(hlBulk).toContain("'impression_count', v_new_val");
      expect(rpcSql).toContain(
        "REVOKE ALL ON FUNCTION public.increment_highlight_impressions_bulk(UUID, INT) FROM PUBLIC, anon, authenticated;"
      );
      expect(rpcSql).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_highlight_impressions_bulk(UUID, INT) TO service_role;"
      );
    });

    it("applies search_path, statement_timeout, and lock_timeout to remaining hot RPCs via ALTER FUNCTION", () => {
      const expectedHotRpcSignatures = [
        "public.increment_ad_impressions_bulk(uuid,integer,integer)",
        "public.increment_ad_clicks_bulk(uuid,text,integer)",
        "public.increment_ad_mutual_impressions_bulk(uuid,integer)",
        "public.record_ad_seen(uuid,text)",
        "public.record_user_ad_impression_atomic(uuid,text)",
        "public.archive_completed_ad(uuid)",
        "public.get_user_bookmark_summary_atomic(text,timestamp with time zone,integer)",
        "public.get_user_bookmarks_page_atomic(text,integer,timestamp with time zone,uuid)",
        "public.delete_expired_news()",
        "public.get_ads_reserved_slots(uuid[])",
        "public.record_ad_cta_click_atomic(uuid,text,text)",
        "public.record_ad_impression_telemetry(uuid,text,integer,numeric)",
        "public.record_mutual_click_atomic(uuid,text,boolean)",
        "public.vote_ad_poll_atomic(uuid,text,smallint,boolean)",
        "public.toggle_ad_bookmark_atomic(text,uuid,text,boolean)",
        "public.flush_bookmark_messages_batch(uuid[],text[],text[],timestamp with time zone[])",
        "public.send_ad_bookmark_message_atomic(text,uuid,text)",
        "public.clear_ad_bookmarks_atomic(uuid,integer)",
        "public.process_ad_rollover_batch(uuid,integer)",
        "public.archive_expired_platform_ads(integer)",
        "public.remove_agent_followers_batch(text,integer)",
        "public.cleanup_orphaned_referrals_batch(integer)",
        "public.flush_affiliate_yield_shards_atomic(text)",
        "public.flush_agent_commission_shards_atomic(text,integer)",
        "public.delete_expired_completed_ads()",
        "public.delete_expired_notifications()",
        "public.record_user_security_event_atomic(text,text,text,text,text,text,jsonb)",
        "public.record_wallet_pin_attempt(text,boolean,integer,integer)",
        "public.get_ad_sharded_impression_total(uuid)",
        "public.record_sharded_ad_impression(uuid,integer)",
        "public.admin_list_bookmark_messages_lean(integer,integer,uuid,text,boolean)",
        "public.admin_list_bookmark_messages_dedup(integer,integer,uuid,text,boolean)",
        "public.resolve_transfer_recipient(text)",
      ];

      expect(rpcSql).toContain("ALTER FUNCTION %s SET search_path = public, pg_temp");
      expect(rpcSql).toContain("ALTER FUNCTION %s SET statement_timeout = %L");
      expect(rpcSql).toContain("ALTER FUNCTION %s SET lock_timeout = %L");

      for (const sig of expectedHotRpcSignatures) {
        expect(rpcSql).toContain(`'${sig}'`);
      }
    });
  });

  describe("2. Migration 20261223170000 — safe CONCURRENT index pruning with zero protected index drops", () => {
    it("contains NO BEGIN/COMMIT transaction wrapper and NO DO block", () => {
      expect(indexSql).not.toMatch(/\bBEGIN\b/i);
      expect(indexSql).not.toMatch(/\bCOMMIT\b/i);
      expect(indexSql).not.toMatch(/\bDO\s*\$\$/i);
    });

    it("uses ONLY DROP INDEX CONCURRENTLY IF EXISTS public.<name>; statements", () => {
      const statements = indexSql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      expect(statements.length).toBe(26);
      for (const stmt of statements) {
        expect(stmt).toMatch(
          /^DROP INDEX CONCURRENTLY IF EXISTS public\.[a-z0-9_]+$/
        );
      }
    });

    it("never drops Rec #4, Rec #5, Rec #26, active GIN, primary key, or unique constraint indexes", () => {
      const protectedIndexes = [
        // Rec #4
        "idx_payments_transfers_reconcile_cursor",
        // Rec #5 (ledger_entries)
        "idx_ledger_entries_user_created",
        "idx_ledger_entries_tx_ref",
        "idx_ledger_entries_created_at",
        // Rec #26
        "idx_addsactive_mutual_targets_gin",
        "idx_addsactive_active_bm_msg_hot",
        // Active canonical / GIN / query-path indexes
        "idx_users_lower_email",
        "idx_users_email_lower",
        "idx_users_email_btree",
        "idx_users_lower_username",
        "idx_users_lower_username_pattern",
        "idx_users_mutuals_gin",
        "idx_users_interest_gin",
        "idx_users_industry_gin",
        "idx_users_country_state_hash",
        "idx_users_dormant_sweep_partial",
        "idx_users_dormant_active_sweep",
        "idx_users_lower_referred_by",
        "idx_users_is_agent_created_at",
        "idx_payments_user_created_id_desc",
        "idx_payments_user_email_created_id",
        "idx_payments_status_type_amount",
        "idx_payments_withdrawal_status_created",
        "idx_payments_withdrawals_hot_queue",
        "idx_ad_impressions_ad_last_viewed_cover",
        "idx_ad_impressions_ad_user_lower",
        "idx_ad_impressions_lower_user_ad",
        "idx_ad_impressions_user_ad_btree",
        "idx_ad_impressions_ad_id_user_email_exact",
        "idx_ad_impressions_ad_earned_desc",
        "idx_ad_impressions_ad_focus_desc",
        "idx_addsactive_bid_feed_active",
        "idx_addsactive_active_bid_auction",
        "idx_addsactive_country_exact_active",
        "idx_addsactive_country_lower_auction",
        "idx_addsactive_lower_user_created",
        "idx_addsactive_rollover_candidates_keyset",
      ];

      for (const idx of protectedIndexes) {
        expect(indexSql).not.toContain(`public.${idx};`);
      }
      expect(indexSql).not.toMatch(/_pkey\b/i);
      expect(indexSql).not.toMatch(/\buq_/i);
      expect(indexSql).not.toMatch(/ledger_entries/i);
    });
  });
});
