import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "@/lib/services/recoveryService";
import { buildCompletedAdSnapshot } from "@/lib/ads/completedAdSnapshot";

const IDEMPOTENCY_TTL_SECONDS = 120;
const RELEASE_LOCK_LUA =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';

function toSafeIdempotencySuffix(rawKey: string): string {
  if (/^[A-Za-z0-9_.:-]{8,128}$/.test(rawKey)) return rawKey;
  return crypto.createHash("sha256").update(rawKey).digest("hex").slice(0, 32);
}

export async function POST(request: NextRequest) {
  let idemLockKey = "";
  let idemLockToken = "";
  let idemLockAcquired = false;
  let idemCommitted = false;
  let redisModRef: typeof import("@/lib/redis") | null = null;

  const releaseIdemLock = async () => {
    if (!idemLockAcquired || idemCommitted || !idemLockKey || !idemLockToken) return;
    try {
      const mod = redisModRef ?? (await import("@/lib/redis"));
      if (mod.isRedisReady() && typeof (mod.default as any).eval === "function") {
        await (mod.default as any).eval(RELEASE_LOCK_LUA, 1, idemLockKey, idemLockToken).catch(() => {});
      }
    } catch {}
  };

  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rawIdemKey = String(request.headers.get("x-idempotency-key") || "").trim();
    if (rawIdemKey.length >= 8) {
      redisModRef = await import("@/lib/redis").catch(() => null);
      if (redisModRef && redisModRef.isRedisReady()) {
        idemLockKey = `idempotency:campaign_cancel:${emailLower}:${toSafeIdempotencySuffix(rawIdemKey)}`;
        idemLockToken = crypto.randomUUID();
        const acquired = await redisModRef.default
          .set(idemLockKey, idemLockToken, "EX", IDEMPOTENCY_TTL_SECONDS, "NX")
          .catch(() => "OUTAGE");
        if (acquired === "OK") {
          idemLockAcquired = true;
        } else if (!acquired && redisModRef.isRedisReady()) {
          return NextResponse.json(
            { error: "Duplicate cancellation request detected." },
            { status: 409 }
          );
        }
      }
    }
    const body = await request.json();
    const adIdInput = body.adId || body.id;
    if (!adIdInput) {
      return NextResponse.json({ error: "Missing adId" }, { status: 400 });
    }

    const adId = String(adIdInput).replace(/^["']|["']$/g, "").trim();
    if (!adId || adId.length > 128 || /[\s:]/.test(adId)) {
      return NextResponse.json({ error: "Invalid adId" }, { status: 400 });
    }

    // 1. Check in 'adds' master queue (review / draft / pending publish)
    const { data: draftAd } = await supabaseAdmin
      .from("adds")
      .select("*")
      .eq("id", adId)
      .maybeSingle();

    if (draftAd) {
      if (draftAd.user_email?.toLowerCase() !== emailLower) {
        return NextResponse.json({ error: "Forbidden: You do not own this campaign" }, { status: 403 });
      }

      // Archive draft + media coordinates before deletion
      const draftArchivedBatchId = await archiveRowsToRecoveryTrash({
        actionType: "user_cancel_ad",
        sourceTable: "adds",
        rows: [draftAd],
        deletedBy: `user:${emailLower}`,
        reason: "Advertiser deleted campaign draft",
      });

      // Keep storage objects intact when archived to recovery_trash so 30-day rollback never leaves broken media.
      // Only purge storage on unrecoverable permanent deletion (no archive row written).
      const draftMedia = draftAd.ad_media || draftAd.ad_media_url;
      if (!draftArchivedBatchId && draftMedia) {
        await purgeStorageMedia(draftMedia, "ad-media", emailLower).catch(() => {});
      }

      // Permanently remove the draft from adds
      const { error: deleteErr } = await supabaseAdmin
        .from("adds")
        .delete()
        .eq("id", adId);

      if (deleteErr) {
        console.error("Error deleting campaign from adds:", deleteErr);
        return NextResponse.json({ error: "Failed to delete campaign" }, { status: 500 });
      }
      idemCommitted = true;

      const { clearAdBookmarks } = await import("@/lib/bookmarks/bookmarkService");
      await clearAdBookmarks(adId);
      const { invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
      await invalidateCachedUserCampaigns(emailLower);
      try {
        const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
        if (isRedisReady() && typeof (redisConnection as any).incr === "function") {
          await redisConnection.incr("admin:campaigns:version").catch(() => {});
        }
      } catch {}

      return NextResponse.json({ success: true, message: "Campaign draft deleted successfully." });
    }

    // 2. Check in 'addsactive' table (live running campaign)
    const { data: activeAd } = await supabaseAdmin
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .maybeSingle();

    if (activeAd) {
      if (activeAd.user_email?.toLowerCase() !== emailLower) {
        return NextResponse.json({ error: "Forbidden: You do not own this campaign" }, { status: 403 });
      }

      const isAlreadyCompleted =
        Boolean(activeAd.completed_at) ||
        (Number(activeAd.impressions || 0) > 0 &&
          Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0));

      if (!isAlreadyCompleted && body?.permanent === true) {
        return NextResponse.json(
          {
            error:
              "Live running campaigns cannot be permanently deleted. Pause or stop the campaign first.",
          },
          { status: 409 }
        );
      }

      if (isAlreadyCompleted) {
        let activeArchivedBatchId: string | null = null;
        try {
          const batchId = crypto.randomUUID();
          const [{ data: bids }, { data: bookmarks }] = await Promise.all([
            supabaseAdmin.from("bidded_ads").select("*").eq("ad_id", adId).limit(50),
            supabaseAdmin.from("ad_bookmarks").select("*").eq("ad_id", adId).limit(500),
          ]);
          activeArchivedBatchId = await archiveRowsToRecoveryTrash({
            actionType: "user_cancel_ad",
            sourceTable: "addsactive",
            rows: [activeAd],
            batchId,
            deletedBy: `user:${emailLower}`,
            reason: "Advertiser permanently removed completed campaign",
            relatedRowsBySourceId: {
              [adId]: [
                ...(Array.isArray(bids) && bids.length > 0 ? [{ table: "bidded_ads", rows: bids }] : []),
                ...(Array.isArray(bookmarks) && bookmarks.length > 0
                  ? [{ table: "ad_bookmarks", rows: bookmarks }]
                  : []),
              ],
            },
          });
        } catch {}
        const activeMedia = activeAd.ad_media || activeAd.ad_media_url;
        if (!activeArchivedBatchId && activeMedia) {
          await purgeStorageMedia(activeMedia, "ad-media", emailLower).catch(() => {});
        }
        await Promise.allSettled([
          supabaseAdmin.from("addsactive").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("addscompleted").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
        ]);
        idemCommitted = true;
        const { clearAdBookmarks } = await import("@/lib/bookmarks/bookmarkService");
        await clearAdBookmarks(adId);
      } else {
        const nowTimestamp = new Date().toISOString();

        // Primary path: atomic SQL archival RPC (dynamic column parity + ad_media -> ad_media_url + deletes live rows)
        let archErr: unknown = null;
        try {
          const { error: rpcErr } = await supabaseAdmin.rpc("archive_completed_ad", {
            p_ad_id: adId,
          });
          if (rpcErr) {
            archErr = rpcErr;
          }
        } catch (err) {
          archErr = err;
        }

        if (archErr) {
          // Sequential fallback: completed_ads.insert MUST succeed before deleting live addsactive/bidded_ads rows!
          const completedAdSnapshot = buildCompletedAdSnapshot(activeAd, {
            completedAt: nowTimestamp,
          });
          let completedInsertErr: unknown = null;
          try {
            const { error: insErr } = await supabaseAdmin
              .from("completed_ads")
              .insert([completedAdSnapshot]);
            if (insErr && insErr.code !== "23505") {
              completedInsertErr = insErr;
            }
          } catch (err) {
            completedInsertErr = err;
          }

          if (completedInsertErr) {
            console.error("[cancel_ad] Aborting live delete because completed_ads.insert failed:", {
              adId,
              error: completedInsertErr,
            });
            return NextResponse.json(
              { error: "Unable to archive campaign right now. Please try again." },
              { status: 500 }
            );
          }

          try {
            const { error: legacyErr } = await supabaseAdmin
              .from("addscompleted")
              .insert([{ ...activeAd, is_paused: true, completed_at: nowTimestamp }]);
            if (legacyErr && legacyErr.code !== "23505") {
              console.error("[cancel_ad] addscompleted.insert failed after completed_ads succeeded:", {
                adId,
                error: legacyErr,
              });
            }
          } catch (err) {
            console.error("[cancel_ad] addscompleted.insert threw after completed_ads succeeded:", {
              adId,
              error: err,
            });
          }

          // Delete from active delivery only after archive succeeded
          await Promise.allSettled([
            supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
            supabaseAdmin.from("addsactive").delete().eq("id", adId),
          ]);
        }
        idemCommitted = true;
        // Clean up any stale pending draft row after archiving the live campaign
        await Promise.resolve(
          supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower)
        ).catch(() => {});
      }

      const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
      evictAdFromL1FeedCaches(adId);
      try {
        const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
        if (isRedisReady()) {
          const [{ evictAdFromRedisCategoryPools }, { deleteRedisKeysClusterSafe }] =
            await Promise.all([
              import("@/lib/feed/categoryPoolKeys"),
              import("@/lib/redis/clusterKeys"),
            ]);
          await Promise.allSettled([
            deleteRedisKeysClusterSafe(redisConnection, [
              `ad:detail:${adId}`,
              `ad:public:status:${adId}`,
              "campaigns:shared_pool:v1",
            ]),
            typeof (redisConnection as any).incr === "function"
              ? redisConnection.incr("admin:campaigns:version").catch(() => {})
              : Promise.resolve(),
            evictAdFromRedisCategoryPools(redisConnection, adId, {
              adType: activeAd.ad_type,
              isAdminPost: Boolean(activeAd.is_admin_post),
              country: activeAd.country,
            }),
          ]);
        }
      } catch {}
      await invalidateCachedUserCampaigns(emailLower);

      return NextResponse.json({
        success: true,
        message: isAlreadyCompleted ? "Campaign removed." : "Campaign stopped successfully.",
      });
    }

    // 3. Check in 'completed_ads' or 'addscompleted' tables
    const [{ data: completedAd }, { data: addsCompletedAd }] = await Promise.all([
      supabaseAdmin.from("completed_ads").select("*").eq("id", adId).maybeSingle(),
      supabaseAdmin.from("addscompleted").select("*").eq("id", adId).maybeSingle(),
    ]);

    const ownedCompleted = completedAd || addsCompletedAd;
    if (ownedCompleted) {
      if (ownedCompleted.user_email?.toLowerCase() === emailLower) {
        let completedArchivedBatchId: string | null = null;
        try {
          const [{ data: bids }, { data: bookmarks }] = await Promise.all([
            supabaseAdmin.from("bidded_ads").select("*").eq("ad_id", adId).limit(50),
            supabaseAdmin.from("ad_bookmarks").select("*").eq("ad_id", adId).limit(500),
          ]);
          completedArchivedBatchId = await archiveRowsToRecoveryTrash({
            actionType: "user_cancel_ad",
            sourceTable: completedAd ? "completed_ads" : "addscompleted",
            rows: [ownedCompleted],
            deletedBy: `user:${emailLower}`,
            reason: "Advertiser removed completed campaign",
            relatedRowsBySourceId: {
              [adId]: [
                ...(Array.isArray(bids) && bids.length > 0 ? [{ table: "bidded_ads", rows: bids }] : []),
                ...(Array.isArray(bookmarks) && bookmarks.length > 0
                  ? [{ table: "ad_bookmarks", rows: bookmarks }]
                  : []),
              ],
            },
          });
        } catch {}
        const compMedia = ownedCompleted.ad_media || ownedCompleted.ad_media_url;
        if (!completedArchivedBatchId && compMedia) {
          await purgeStorageMedia(compMedia, "ad-media", emailLower).catch(() => {});
        }
        await Promise.allSettled([
          supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("addscompleted").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
        ]);
        idemCommitted = true;
        const { clearAdBookmarks } = await import("@/lib/bookmarks/bookmarkService");
        await clearAdBookmarks(adId);
        const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
        evictAdFromL1FeedCaches(adId);
        try {
          const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
          if (isRedisReady()) {
            const [{ evictAdFromRedisCategoryPools }, { deleteRedisKeysClusterSafe }] =
              await Promise.all([
                import("@/lib/feed/categoryPoolKeys"),
                import("@/lib/redis/clusterKeys"),
              ]);
            await Promise.allSettled([
              deleteRedisKeysClusterSafe(redisConnection, [
                `ad:detail:${adId}`,
                `ad:public:status:${adId}`,
                "campaigns:shared_pool:v1",
              ]),
              typeof (redisConnection as any).incr === "function"
                ? redisConnection.incr("admin:campaigns:version").catch(() => {})
                : Promise.resolve(),
              evictAdFromRedisCategoryPools(redisConnection, adId, {
                adType: ownedCompleted.ad_type,
                isAdminPost: Boolean(ownedCompleted.is_admin_post),
                country: ownedCompleted.country,
              }),
            ]);
          }
        } catch {}
        await invalidateCachedUserCampaigns(emailLower);
        return NextResponse.json({ success: true, message: "Campaign removed." });
      }
    }

    if (body?.permanent === true) {
      const { data: activeHl } = await supabaseAdmin
        .from("newsactive")
        .select("id, user_email, expires_at, scheduled_end_at, created_at, campaign_days")
        .eq("id", adId)
        .maybeSingle();
      if (activeHl) {
        if (activeHl.user_email?.toLowerCase().trim() !== emailLower) {
          return NextResponse.json(
            { error: "Forbidden: You do not own this campaign" },
            { status: 403 }
          );
        }
        const nowMs = Date.now();
        const explicitEnd = activeHl.expires_at || activeHl.scheduled_end_at;
        const endMs = explicitEnd
          ? new Date(explicitEnd).getTime()
          : activeHl.created_at
            ? new Date(activeHl.created_at).getTime() +
              Math.max(1, Number(activeHl.campaign_days || 1)) * 86_400_000
            : NaN;
        const isExpired = Number.isFinite(endMs) && endMs <= nowMs;
        if (!isExpired) {
          return NextResponse.json(
            {
              error:
                "Live running highlights cannot be permanently deleted. Pause or remove the highlight after it ends.",
            },
            { status: 409 }
          );
        }
      }
    }

    return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
  } catch (err: any) {
    console.error("Unexpected error in POST /api/campaigns/cancel:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  } finally {
    await releaseIdemLock();
  }
}
