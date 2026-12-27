import crypto from "crypto";
import dotenv from "dotenv";
dotenv.config();

import {
  streamImpressionsToClickHouse,
  flushClickHouseQueue,
  getClickHouseClient,
  closeClickHouseClient,
} from "../lib/clickhouse";

const SYNTHETIC_AD_ID = "00000000-0000-0000-0000-000000000001";

function resolveSafeDatabase(): string {
  const raw = String(process.env.CLICKHOUSE_DATABASE || "default").trim();
  return /^[A-Za-z0-9_]+$/.test(raw) ? raw : "default";
}

function qualifySql(sql: string, db: string): string {
  return db === "default" ? sql : sql.replace(/\bdefault\./g, `${db}.`);
}

async function main() {
  const keepRows = process.argv.includes("--keep");
  const db = resolveSafeDatabase();
  const eventDate = new Date().toISOString().slice(0, 10);
  const eventId = `verify-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

  console.log("Connecting to ClickHouse Cloud...");
  const client = getClickHouseClient();
  if (!client) {
    console.error("Failed to initialize client - check CLICKHOUSE_HOST / CLICKHOUSE_PASSWORD");
    process.exitCode = 1;
    return;
  }

  let attemptedWrite = false;
  let inserted = false;
  let flushed = false;
  let baselineImpRows = 0;
  let baselineStatsRows = 0;
  let baselineDedupRows = 0;
  let baselineDedupViews = 0;

  try {
    const pingResult = await client.ping();
    console.log("ClickHouse ping success:", pingResult.success);
    if (!pingResult.success) {
      throw new Error("ClickHouse ping returned success=false");
    }

    const baseImpRs = await client.query({
      query: qualifySql(
        `
        SELECT count() AS total_rows
        FROM default.ad_impressions_v2 FINAL
        WHERE ad_id = {adId:String} AND event_date = toDate({eventDate:String})
      `,
        db
      ),
      query_params: { adId: SYNTHETIC_AD_ID, eventDate },
      format: "JSONEachRow",
    });
    const baseImp = (await baseImpRs.json()) as Array<{ total_rows: string | number }>;
    baselineImpRows = Number(baseImp[0]?.total_rows || 0);

    const baseStatsRs = await client.query({
      query: qualifySql(
        `
        SELECT count() AS total_rows
        FROM default.ad_daily_stats
        WHERE ad_id = {adId:String} AND event_date = toDate({eventDate:String})
      `,
        db
      ),
      query_params: { adId: SYNTHETIC_AD_ID, eventDate },
      format: "JSONEachRow",
    });
    const baseStats = (await baseStatsRs.json()) as Array<{ total_rows: string | number }>;
    baselineStatsRows = Number(baseStats[0]?.total_rows || 0);

    const baseDedupRs = await client.query({
      query: qualifySql(
        `
        SELECT count() AS total_rows, uniqExactMerge(views_state) AS dedup_views
        FROM default.ad_daily_stats_dedup
        WHERE ad_id = {adId:String} AND event_date = toDate({eventDate:String})
      `,
        db
      ),
      query_params: { adId: SYNTHETIC_AD_ID, eventDate },
      format: "JSONEachRow",
    });
    const baseDedup = (await baseDedupRs.json()) as Array<{
      total_rows: string | number;
      dedup_views: string | number;
    }>;
    baselineDedupRows = Number(baseDedup[0]?.total_rows || 0);
    baselineDedupViews = Number(baseDedup[0]?.dedup_views || 0);

    const testEvent = {
      event_id: eventId,
      event_date: eventDate,
      ad_id: SYNTHETIC_AD_ID,
      user_email: "test_verification@xea.app",
      cost_per_impression: 25.0,
      interaction_type: "view" as const,
      device_type: "mobile_android",
      country: "NG",
    };

    attemptedWrite = true;
    inserted = await streamImpressionsToClickHouse([testEvent]);
    flushed = await flushClickHouseQueue();
    console.log("Stream test impression queued/flushed:", { eventId, inserted, flushed });
    if (!inserted || !flushed) {
      throw new Error(`Failed to queue/flush synthetic event (inserted=${inserted}, flushed=${flushed})`);
    }

    const impRs = await client.query({
      query: qualifySql(
        `
        SELECT count() AS total_rows, sum(count_delta) AS total_units
        FROM default.ad_impressions_v2 FINAL
        WHERE ad_id = {adId:String} AND event_id = {eventId:String}
      `,
        db
      ),
      query_params: { adId: SYNTHETIC_AD_ID, eventId },
      format: "JSONEachRow",
    });
    const impRows = (await impRs.json()) as Array<{
      total_rows: string | number;
      total_units: string | number;
    }>;
    const matchedRows = Number(impRows[0]?.total_rows || 0);
    const matchedUnits = Number(impRows[0]?.total_units || 0);
    console.log("Synthetic row in ad_impressions_v2 FINAL:", {
      eventId,
      total_rows: matchedRows,
      total_units: matchedUnits,
    });
    if (matchedRows !== 1 || matchedUnits !== 1) {
      throw new Error(`Expected 1 row / 1 unit in ad_impressions_v2 FINAL, got rows=${matchedRows} units=${matchedUnits}`);
    }

    const dedupRs = await client.query({
      query: qualifySql(
        `
        SELECT uniqExactMerge(views_state) AS dedup_views
        FROM default.ad_daily_stats_dedup
        WHERE ad_id = {adId:String} AND event_date = toDate({eventDate:String})
      `,
        db
      ),
      query_params: { adId: SYNTHETIC_AD_ID, eventDate },
      format: "JSONEachRow",
    });
    const dedupRows = (await dedupRs.json()) as Array<{ dedup_views: string | number }>;
    const dedupViews = Number(dedupRows[0]?.dedup_views || 0);
    console.log("Synthetic rollup in ad_daily_stats_dedup:", {
      eventDate,
      baselineDedupViews,
      dedupViews,
    });
    if (dedupViews !== baselineDedupViews + 1) {
      throw new Error(
        `Expected ad_daily_stats_dedup uniqExactMerge(views_state) = ${baselineDedupViews + 1}, got ${dedupViews}`
      );
    }
  } catch (err) {
    console.error("ClickHouse verification failed:", (err as Error)?.message || err);
    process.exitCode = 1;
  } finally {
    if (attemptedWrite && !keepRows) {
      if (inserted && !flushed) {
        console.warn(
          `Warning: synthetic event ${eventId} was not confirmed flushed; suppressing close-time L1 flush. If Redis was active, verify ${eventId} is not later drained into ClickHouse.`
        );
      }

      const cleanupClient = getClickHouseClient() || client;
      const cleanupErrors: string[] = [];
      try {
        await cleanupClient.command({
          query: qualifySql(
            "ALTER TABLE default.ad_impressions_v2 DELETE WHERE ad_id = {adId:String} AND event_id = {eventId:String}",
            db
          ),
          query_params: { adId: SYNTHETIC_AD_ID, eventId },
          clickhouse_settings: { mutations_sync: "1" },
          abort_signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        cleanupErrors.push(`ad_impressions_v2: ${(err as Error)?.message || err}`);
      }

      if (baselineImpRows === 0 && baselineStatsRows === 0 && baselineDedupRows === 0) {
        for (const rollupTable of ["ad_daily_stats", "ad_daily_stats_dedup"]) {
          try {
            await cleanupClient.command({
              query: qualifySql(
                `ALTER TABLE default.${rollupTable} DELETE WHERE ad_id = {adId:String} AND event_date = toDate({eventDate:String})`,
                db
              ),
              query_params: { adId: SYNTHETIC_AD_ID, eventDate },
              clickhouse_settings: { mutations_sync: "1" },
              abort_signal: AbortSignal.timeout(10_000),
            });
          } catch (err) {
            cleanupErrors.push(`${rollupTable}: ${(err as Error)?.message || err}`);
          }
        }
      } else {
        console.warn(
          `Skipped rollup cleanup for (${SYNTHETIC_AD_ID}, ${eventDate}) because pre-existing synthetic rows were present (impressions=${baselineImpRows}, ad_daily_stats=${baselineStatsRows}, ad_daily_stats_dedup=${baselineDedupRows}).`
        );
      }

      if (cleanupErrors.length > 0) {
        console.error("ClickHouse synthetic test cleanup errors:", cleanupErrors);
        process.exitCode = 1;
      } else {
        console.log("Cleaned up synthetic verification rows:", { eventId, eventDate });
      }
    } else if (keepRows) {
      console.log("Retaining synthetic verification rows (--keep):", { eventId, eventDate });
    }

    await closeClickHouseClient({ flushPending: keepRows || !inserted || flushed });
  }
}

main().catch((err) => {
  console.error("Unhandled verification error:", (err as Error)?.message || err);
  process.exitCode = 1;
});
