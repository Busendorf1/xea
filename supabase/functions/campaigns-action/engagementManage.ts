import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getScoreIncrementForStars } from "../_shared/atwEngine.ts";
import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import {
  evictAdFromRedisCategoryPoolsEdge,
  invalidateAdBudgetCacheEdge,
  invalidateHighlightsPoolCacheEdge,
  syncBiddedAdActivationEdge,
} from "../_shared/categoryPool.ts";
import { buildCompletedAdSnapshot } from "../_shared/completedAdSnapshot.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { archiveRowsToRecoveryTrashEdge } from "../_shared/recovery.ts";
import { evictAdFromEdgeL1FeedCaches } from "./feedAds.ts";
import { invalidateEdgeHighlightsPoolL1 } from "./feedHighlights.ts";

// deno-lint-ignore no-explicit-any
let cachedEdgeReadOnly: any = null;
// deno-lint-ignore no-explicit-any
function getEdgeReadOnlyClient(fallbackSupabase: any): any {
  if (typeof Deno === "undefined") return fallbackSupabase;
  const roUrl = (Deno.env.get("SUPABASE_READONLY_URL") || "").trim();
  const roKey = (Deno.env.get("SUPABASE_READONLY_SERVICE_ROLE_KEY") || "").trim();
  if (!roUrl || !roKey) return fallbackSupabase;
  if (!cachedEdgeReadOnly) {
    cachedEdgeReadOnly = createClient(roUrl, roKey);
  }
  return cachedEdgeReadOnly;
}

const REPORT_UUID_RE_EDGE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_INQUIRY_CHANNELS_EDGE = new Set([
  "whatsapp",
  "email",
  "phone",
  "website",
  "product_cta",
  "other",
]);
const ALLOWED_INQUIRY_OUTCOMES_EDGE = new Set(["bought_booked", "talking", "not_yet"]);

const REPORT_RATE_INCR_LUA_EDGE =
  "local c = redis.call('INCR', KEYS[1]); if c == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1])) end; if c > tonumber(ARGV[2]) then redis.call('DECR', KEYS[1]); return {0, c - 1} end; return {1, c}";

const REPORT_RATE_ROLLBACK_LUA_EDGE =
  "local c = tonumber(redis.call('GET', KEYS[1]) or '0'); if c <= 1 then redis.call('DEL', KEYS[1]); return 0 end; return redis.call('DECR', KEYS[1])";

function isMissingEdgeReportRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  const code = String(rec.code || "");
  const msg = String(rec.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist") ||
    msg.includes("submit_ad_report_atomic")
  );
}

async function clearAdBookmarksEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
): Promise<void> {
  try {
    const { data, error } = await supabase.rpc("clear_ad_bookmarks_atomic", {
      p_ad_id: adId,
      p_batch_limit: 5000,
    });
    const errRec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
    const errCode = String(errRec?.code || "");
    const errMsg = String(errRec?.message || "").toLowerCase();
    const isMissingRpc =
      errCode === "42883" ||
      errCode === "PGRST202" ||
      errMsg.includes("could not find the function") ||
      errMsg.includes("does not exist");
    if (error && isMissingRpc) {
      await Promise.allSettled([
        supabase.from("ad_bookmark_messages").delete().eq("ad_id", adId),
        supabase.from("ad_bookmarks").delete().eq("ad_id", adId),
      ]);
      await upstashPipeline([["DEL", "ad:detail:" + adId]]).catch(() => null);
    } else if (!error && data && typeof data === "object" && (data as Record<string, unknown>).hasMore === true) {
      await upstashPipeline([
        ["SADD", "cleanup:deleted_bookmark_ads", adId],
        ["DEL", "ad:detail:" + adId],
      ]).catch(() => null);
    } else {
      await upstashPipeline([["DEL", "ad:detail:" + adId]]).catch(() => null);
    }
  } catch {
    await Promise.allSettled([
      supabase.from("ad_bookmark_messages").delete().eq("ad_id", adId),
      supabase.from("ad_bookmarks").delete().eq("ad_id", adId),
    ]);
    await upstashPipeline([["DEL", "ad:detail:" + adId]]).catch(() => null);
  }
}

async function invalidateUserCampaignsCacheEdge(ownerEmail: string): Promise<void> {
  const emailLower = String(ownerEmail || "").toLowerCase().trim();
  if (!emailLower) return;
  await upstashPipeline([
    ["DEL", `user:campaigns:${emailLower}`],
    ["DEL", `edge:campaigns:v1:${emailLower}`],
    ["DEL", `user:campaign_analytics:${emailLower}`],
  ]).catch(() => null);
}

function isAdminPauseStatementEdge(rawStmt: unknown): boolean {
  const stmt = String(rawStmt || "").trim();
  if (!stmt) return false;
  const upper = stmt.toUpperCase();
  if (
    upper.startsWith("APPROVED:") ||
    upper.startsWith("REJECTED:") ||
    upper.startsWith("STATUS:") ||
    stmt === "pending_review"
  ) {
    return false;
  }
  return true;
}

async function isNewsStoragePathSafeToDeleteEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  storagePath: string,
  ownerEmailLower: string,
  bucket: "news" | "ad-media" = "news",
): Promise<boolean> {
  if (
    !storagePath ||
    storagePath.startsWith("/") ||
    storagePath.includes("\\") ||
    storagePath.includes("\0") ||
    storagePath.split("/").some((seg) => seg === ".." || seg === ".")
  ) {
    return false;
  }
  const cleanPrefix = ownerEmailLower.replace(/[^a-z0-9]/g, "_").slice(0, 24);
  const lowerPath = storagePath.toLowerCase();
  const basename = lowerPath.split("/").pop() || lowerPath;
  if (
    cleanPrefix.length >= 3 &&
    (lowerPath.startsWith(`${cleanPrefix}/`) ||
      lowerPath.startsWith(`${cleanPrefix}_`) ||
      basename.startsWith(`${cleanPrefix}_`) ||
      new RegExp(`^\\d+_${cleanPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_`).test(basename))
  ) {
    return true;
  }
  const escaped = storagePath.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const pattern = `%/${escaped}%`;
  try {
    if (bucket === "ad-media") {
      const [draftRef, activeRef, compRef, legacyCompRef] = await Promise.all([
        supabase.from("adds").select("id, user_email").like("ad_media", pattern).neq("user_email", ownerEmailLower).limit(1),
        supabase.from("addsactive").select("id, user_email").like("ad_media", pattern).neq("user_email", ownerEmailLower).limit(1),
        supabase.from("completed_ads").select("id, user_email").like("ad_media", pattern).neq("user_email", ownerEmailLower).limit(1),
        supabase.from("addscompleted").select("id, user_email").like("ad_media", pattern).neq("user_email", ownerEmailLower).limit(1),
      ]);
      if (draftRef.error || activeRef.error || compRef.error || legacyCompRef.error) return false;
      return (
        (!draftRef.data || draftRef.data.length === 0) &&
        (!activeRef.data || activeRef.data.length === 0) &&
        (!compRef.data || compRef.data.length === 0) &&
        (!legacyCompRef.data || legacyCompRef.data.length === 0)
      );
    }
    const [draftRef, activeRef] = await Promise.all([
      supabase.from("news").select("id, user_email").like("image_url", pattern).neq("user_email", ownerEmailLower).limit(1),
      supabase.from("newsactive").select("id, user_email").like("image_url", pattern).neq("user_email", ownerEmailLower).limit(1),
    ]);
    if (draftRef.error || activeRef.error) return false;
    return (!draftRef.data || draftRef.data.length === 0) && (!activeRef.data || activeRef.data.length === 0);
  } catch {
    return false;
  }
}

export async function handlePauseOrCancel(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  action: "pause_ad" | "pause_highlight" | "cancel_ad" | "delete_highlight",
  body: Record<string, unknown>,
): Promise<Response> {
  if (action === "pause_ad") {
    const adId = String(body?.adId || "").trim();
    if (!adId) return errorResponse("Campaign ID is required.", 400);
    if (adId.length > 128 || /[\s:]/.test(adId)) {
      return errorResponse("Invalid campaign ID.", 400);
    }
    const isPaused = Boolean(body?.isPaused);

    const [{ data: activeRow }, { data: draftRow }] = await Promise.all([
      supabase.from("addsactive").select("id, is_paused, admin_statement, ad_type, industry, cost_per_impression, bid_price, is_bidded, is_admin_post, country").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("adds").select("id, is_paused, admin_statement, ad_type, industry, cost_per_impression, bid_price, is_bidded, is_admin_post, country").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
    ]);
    if (!activeRow && !draftRow) {
      return errorResponse("Campaign not found or unauthorized.", 404);
    }

    const rl = await checkEdgeRateLimit(`pause_ad:${cleanEmail}:${adId}`, 5, 43_200);
    if (!rl.allowed) {
      return errorResponse(
        "Pause/resume limit reached (max 5 actions per 12 hours per campaign).",
        429,
        { retryAfter: rl.retryAfter },
      );
    }
    const targetRow = activeRow || draftRow;
    if (!isPaused && isAdminPauseStatementEdge(targetRow?.admin_statement)) {
      return errorResponse(
        "This campaign was paused or moderated by an administrator and cannot be resumed.",
        403,
      );
    }

    const [activeRes, addsRes] = await Promise.all([
      activeRow
        ? supabase.from("addsactive").update({ is_paused: isPaused }).eq("id", adId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
      draftRow
        ? supabase.from("adds").update({ is_paused: isPaused }).eq("id", adId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
    ]);
    if (activeRes.error && addsRes.error) {
      return errorResponse("Could not update campaign status.", 400);
    }
    evictAdFromEdgeL1FeedCaches(adId);
    const isResumingBiddedAd =
      !isPaused && Boolean(targetRow?.is_bidded) && !Boolean(targetRow?.is_admin_post);
    await Promise.allSettled([
      isPaused
        ? evictAdFromRedisCategoryPoolsEdge(adId, {
            adType: targetRow?.ad_type,
            isAdminPost: Boolean(targetRow?.is_admin_post),
            country:
              typeof targetRow?.country === "string" || Array.isArray(targetRow?.country)
                ? (targetRow.country as string | string[])
                : null,
          })
        : isResumingBiddedAd
        ? syncBiddedAdActivationEdge(supabase, {
            adId,
            userEmail: cleanEmail,
            adType: targetRow?.ad_type,
            industry: targetRow?.industry,
            costPerImpression: targetRow?.cost_per_impression,
            bidPrice: targetRow?.bid_price,
            isBidded: Boolean(targetRow?.is_bidded),
            isAdminPost: Boolean(targetRow?.is_admin_post),
          })
        : Promise.resolve(),
      !isPaused ? invalidateAdBudgetCacheEdge(adId) : Promise.resolve(),
      invalidateUserCampaignsCacheEdge(cleanEmail),
      upstashPipeline([
        ["DEL", `ad:detail:${adId}`],
        ["DEL", `ad:public:status:${adId}`],
        ["INCR", "feed:pool:version"],
        ["INCR", "admin:campaigns:version"],
      ]).catch(() => null),
    ]);
    return jsonResponse({ success: true, isPaused });
  }

  if (action === "pause_highlight") {
    const highlightId = String(body?.highlightId || "").trim();
    if (!highlightId) return errorResponse("Highlight ID is required.", 400);
    if (highlightId.length > 128 || /[\s:]/.test(highlightId)) {
      return errorResponse("Invalid highlight ID.", 400);
    }
    const isPaused = Boolean(body?.isPaused);

    const [{ data: activeRow }, { data: draftRow }] = await Promise.all([
      supabase.from("newsactive").select("id, is_paused, admin_statement").eq("id", highlightId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("news").select("id, is_paused, admin_statement").eq("id", highlightId).eq("user_email", cleanEmail).maybeSingle(),
    ]);
    if (!activeRow && !draftRow) {
      return errorResponse("Highlight not found or unauthorized.", 404);
    }

    const rl = await checkEdgeRateLimit(`pause_hl:${cleanEmail}:${highlightId}`, 5, 43_200);
    if (!rl.allowed) {
      return errorResponse(
        "Pause/resume limit reached (max 5 actions per 12 hours per highlight).",
        429,
        { retryAfter: rl.retryAfter },
      );
    }
    const targetRow = activeRow || draftRow;
    if (!isPaused && isAdminPauseStatementEdge(targetRow?.admin_statement)) {
      return errorResponse(
        "This highlight was paused or moderated by an administrator and cannot be resumed.",
        403,
      );
    }

    const [activeRes, newsRes] = await Promise.all([
      activeRow
        ? supabase.from("newsactive").update({ is_paused: isPaused }).eq("id", highlightId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
      draftRow
        ? supabase.from("news").update({ is_paused: isPaused }).eq("id", highlightId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
    ]);
    if (activeRes.error && newsRes.error) {
      return errorResponse("Could not update highlight status.", 400);
    }
    invalidateEdgeHighlightsPoolL1();
    await Promise.allSettled([
      invalidateHighlightsPoolCacheEdge(highlightId),
      invalidateUserCampaignsCacheEdge(cleanEmail),
      upstashPipeline([
        ["DEL", `hl:meta:${highlightId}`],
        ["INCR", "admin:campaigns:version"],
      ]).catch(() => null),
    ]);
    return jsonResponse({ success: true, isPaused });
  }

  if (action === "cancel_ad") {
    const adId = String(body?.adId || "").trim();
    if (!adId || adId.length > 128 || /[\s:]/.test(adId)) {
      return errorResponse("Invalid campaign ID.", 400);
    }
    const { data: activeAd } = await supabase
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle();

    if (activeAd) {
      const isAlreadyCompleted =
        Boolean(activeAd.completed_at) ||
        (Number(activeAd.impressions || 0) > 0 &&
          Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0));

      if (!isAlreadyCompleted && body?.permanent === true) {
        return errorResponse(
          "Live running campaigns cannot be permanently deleted. Pause or stop the campaign first.",
          409,
        );
      }

      if (isAlreadyCompleted) {
        const [{ data: bids }, { data: bookmarks }] = await Promise.all([
          supabase.from("bidded_ads").select("*").eq("ad_id", adId),
          supabase.from("ad_bookmarks").select("*").eq("ad_id", adId),
        ]);
        const activeArchivedBatchId = await archiveRowsToRecoveryTrashEdge(supabase, {
          actionType: "mobile_user_cancel_ad",
          sourceTable: "addsactive",
          rows: [activeAd],
          deletedBy: `user:${cleanEmail}`,
          reason: "Advertiser removed completed campaign (mobile)",
          relatedRowsBySourceId: {
            [adId]: [
              ...(Array.isArray(bids) && bids.length > 0 ? [{ table: "bidded_ads", rows: bids }] : []),
              ...(Array.isArray(bookmarks) && bookmarks.length > 0
                ? [{ table: "ad_bookmarks", rows: bookmarks }]
                : []),
            ],
          },
        });
        await Promise.allSettled([
          supabase.from("addsactive").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("adds").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("completed_ads").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("addscompleted").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("bidded_ads").delete().eq("ad_id", adId),
          clearAdBookmarksEdge(supabase, adId),
        ]);
        const activeMediaUrl = String(activeAd.ad_media || activeAd.ad_media_url || "").trim();
        const activeMarker = "/ad-media/";
        const activeIdx = activeMediaUrl.indexOf(activeMarker);
        if (!activeArchivedBatchId && activeIdx >= 0) {
          try {
            const storagePath = decodeURIComponent(
              activeMediaUrl.slice(activeIdx + activeMarker.length).split("?")[0],
            ).trim();
            if (storagePath && (await isNewsStoragePathSafeToDeleteEdge(supabase, storagePath, cleanEmail, "ad-media"))) {
              await supabase.storage.from("ad-media").remove([storagePath]).catch(() => {});
            }
          } catch {}
        }
        evictAdFromEdgeL1FeedCaches(adId);
        await Promise.allSettled([
          evictAdFromRedisCategoryPoolsEdge(adId, {
            adType: activeAd.ad_type,
            isAdminPost: Boolean(activeAd.is_admin_post),
            country: typeof activeAd.country === "string" ? activeAd.country : null,
          }),
          invalidateUserCampaignsCacheEdge(cleanEmail),
          upstashPipeline([["INCR", "admin:campaigns:version"]]).catch(() => null),
        ]);
        return jsonResponse({ success: true, refunded: 0, message: "Campaign removed." });
      }

      let archErr: unknown = null;
      try {
        const { error: rpcErr } = await supabase.rpc("archive_completed_ad", {
          p_ad_id: adId,
        });
        if (rpcErr) {
          archErr = rpcErr;
        }
      } catch (err) {
        archErr = err;
      }
      if (archErr) {
        const nowIso = new Date().toISOString();
        const completedAdRow = {
          ...buildCompletedAdSnapshot(activeAd, { completedAt: nowIso }),
          boosted_amount: Number(activeAd.boosted_amount || 0),
          allow_bookmark: activeAd.allow_bookmark !== false,
          bookmark_count: Number(activeAd.bookmark_count ?? 0),
        };
        const addsCompletedRow = {
          ...activeAd,
          is_paused: true,
          completed_at: nowIso,
        };
        // Sequential archive: completed_ads.upsert MUST succeed BEFORE deleting live addsactive/bidded_ads rows!
        let completedUpsertErr: unknown = null;
        try {
          const { error: compErr } = await supabase
            .from("completed_ads")
            .upsert([completedAdRow], { onConflict: "id" });
          if (compErr) {
            completedUpsertErr = compErr;
          }
        } catch (err) {
          completedUpsertErr = err;
        }

        if (completedUpsertErr) {
          console.error("[cancel_ad] Aborting live delete because completed_ads.upsert failed:", {
            adId,
            error: completedUpsertErr,
          });
          return errorResponse("Unable to archive campaign right now. Please try again.", 500);
        }

        try {
          const { error: legacyErr } = await supabase
            .from("addscompleted")
            .upsert([addsCompletedRow], { onConflict: "id" });
          if (legacyErr) {
            console.error("[cancel_ad] addscompleted.upsert failed after completed_ads succeeded:", {
              adId,
              error: legacyErr,
            });
          }
        } catch (err) {
          console.error("[cancel_ad] addscompleted.upsert threw after completed_ads succeeded:", {
            adId,
            error: err,
          });
        }

        await Promise.allSettled([
          supabase.from("bidded_ads").delete().eq("ad_id", adId),
          supabase.from("addsactive").delete().eq("id", adId).eq("user_email", cleanEmail),
        ]);
      }
      await supabase.from("adds").delete().eq("id", adId).eq("user_email", cleanEmail);
      evictAdFromEdgeL1FeedCaches(adId);
      await Promise.allSettled([
        evictAdFromRedisCategoryPoolsEdge(adId, {
          adType: activeAd.ad_type,
          isAdminPost: Boolean(activeAd.is_admin_post),
          country: typeof activeAd.country === "string" ? activeAd.country : null,
        }),
        invalidateUserCampaignsCacheEdge(cleanEmail),
        upstashPipeline([["INCR", "admin:campaigns:version"]]).catch(() => null),
      ]);
      return jsonResponse({
        success: true,
        refunded: 0,
        message: "Campaign stopped and moved to completed campaigns.",
      });
    }

    const [{ data: draftRow }, { data: completedRow }, { data: addsCompletedRow }] = await Promise.all([
      supabase.from("adds").select("*").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("completed_ads").select("*").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("addscompleted").select("*").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
    ]);
    const ownedCompleted = completedRow || addsCompletedRow;
    if (!draftRow && !ownedCompleted) {
      return errorResponse("Campaign not found or unauthorized.", 404);
    }
    let archivedBatchId: string | null = null;
    if (draftRow) {
      archivedBatchId = await archiveRowsToRecoveryTrashEdge(supabase, {
        actionType: "mobile_user_cancel_ad",
        sourceTable: "adds",
        rows: [draftRow],
        deletedBy: `user:${cleanEmail}`,
        reason: "Advertiser removed draft campaign (mobile)",
      });
    } else if (ownedCompleted) {
      archivedBatchId = await archiveRowsToRecoveryTrashEdge(supabase, {
        actionType: "mobile_user_cancel_ad",
        sourceTable: completedRow ? "completed_ads" : "addscompleted",
        rows: [ownedCompleted],
        deletedBy: `user:${cleanEmail}`,
        reason: "Advertiser removed completed campaign (mobile)",
      });
    }

    await Promise.allSettled([
      supabase.from("adds").delete().eq("id", adId).eq("user_email", cleanEmail),
      supabase.from("completed_ads").delete().eq("id", adId).eq("user_email", cleanEmail),
      supabase.from("addscompleted").delete().eq("id", adId).eq("user_email", cleanEmail),
      clearAdBookmarksEdge(supabase, adId),
    ]);
    const removedMediaUrl = String(
      draftRow?.ad_media || draftRow?.ad_media_url || ownedCompleted?.ad_media || ownedCompleted?.ad_media_url || "",
    ).trim();
    const removedMarker = "/ad-media/";
    const removedIdx = removedMediaUrl.indexOf(removedMarker);
    if (!archivedBatchId && removedIdx >= 0) {
      try {
        const storagePath = decodeURIComponent(
          removedMediaUrl.slice(removedIdx + removedMarker.length).split("?")[0],
        ).trim();
        if (storagePath && (await isNewsStoragePathSafeToDeleteEdge(supabase, storagePath, cleanEmail, "ad-media"))) {
          await supabase.storage.from("ad-media").remove([storagePath]).catch(() => {});
        }
      } catch {}
    }
    evictAdFromEdgeL1FeedCaches(adId);
    await Promise.allSettled([
      evictAdFromRedisCategoryPoolsEdge(adId, {
        adType: draftRow?.ad_type ?? ownedCompleted?.ad_type,
        isAdminPost: Boolean(draftRow?.is_admin_post ?? ownedCompleted?.is_admin_post),
        country: typeof (draftRow?.country ?? ownedCompleted?.country) === "string"
          ? String(draftRow?.country ?? ownedCompleted?.country)
          : null,
      }),
      invalidateUserCampaignsCacheEdge(cleanEmail),
      upstashPipeline([["INCR", "admin:campaigns:version"]]).catch(() => null),
    ]);
    return jsonResponse({ success: true, refunded: 0, message: "Campaign removed." });
  }

  const highlightId = String(body?.highlightId || "").trim();
  if (!highlightId) {
    return errorResponse("Highlight ID is required.", 400);
  }
  if (highlightId.length > 128 || /[\s:]/.test(highlightId)) {
    return errorResponse("Invalid highlight ID.", 400);
  }
  const [newsLookup, activeLookup] = await Promise.all([
    supabase.from("news").select("*").eq("id", highlightId).maybeSingle(),
    supabase.from("newsactive").select("*").eq("id", highlightId).maybeSingle(),
  ]);
  if (newsLookup.error || activeLookup.error) {
    return errorResponse("Unable to verify highlight right now. Please try again.", 500);
  }
  const newsRow = newsLookup.data;
  const activeRow = activeLookup.data;
  if (!newsRow && !activeRow) {
    return errorResponse("Highlight not found.", 404);
  }
  const notOwned =
    (newsRow && String(newsRow.user_email || "").toLowerCase().trim() !== cleanEmail) ||
    (activeRow && String(activeRow.user_email || "").toLowerCase().trim() !== cleanEmail);
  if (notOwned) {
    return errorResponse("Forbidden: You do not own this highlight.", 403);
  }
  const [newsArchivedBatchId, activeArchivedBatchId] = await Promise.all([
    newsRow
      ? archiveRowsToRecoveryTrashEdge(supabase, {
          actionType: "mobile_user_delete_highlight",
          sourceTable: "news",
          rows: [newsRow],
          deletedBy: `user:${cleanEmail}`,
          reason: activeRow
            ? "Publisher removed highlight pending edit (mobile)"
            : "Publisher removed highlight draft (mobile)",
        })
      : Promise.resolve(null),
    activeRow
      ? archiveRowsToRecoveryTrashEdge(supabase, {
          actionType: "mobile_user_delete_highlight",
          sourceTable: "newsactive",
          rows: [activeRow],
          deletedBy: `user:${cleanEmail}`,
          reason: "Publisher removed active highlight (mobile)",
        })
      : Promise.resolve(null),
  ]);
  const unarchivedImgUrls = Array.from(
    new Set(
      [
        newsRow?.image_url && !newsArchivedBatchId ? newsRow.image_url : "",
        activeRow?.image_url && !activeArchivedBatchId ? activeRow.image_url : "",
      ]
        .map((u) => String(u || "").trim())
        .filter((u) => {
          if (!u) return false;
          // Do not purge a URL still referenced by an archived counterpart row
          if (newsRow?.image_url === u && newsArchivedBatchId) return false;
          if (activeRow?.image_url === u && activeArchivedBatchId) return false;
          return true;
        }),
    ),
  );
  const deleteResults = await Promise.allSettled([
    newsRow
      ? supabase.from("news").delete().eq("id", highlightId).eq("user_email", cleanEmail)
      : Promise.resolve({ error: null }),
    activeRow
      ? supabase.from("newsactive").delete().eq("id", highlightId).eq("user_email", cleanEmail)
      : Promise.resolve({ error: null }),
  ]);
  const failedRowDelete = deleteResults.some(
    (r) => r.status === "rejected" || Boolean((r.value as { error?: unknown })?.error),
  );
  if (failedRowDelete) {
    return errorResponse("Unable to delete highlight right now. Please try again.", 500);
  }
  await Promise.resolve(
    supabase.from("bidded_highlights").delete().eq("highlight_id", highlightId),
  ).catch(() => null);
  invalidateEdgeHighlightsPoolL1();
  await Promise.allSettled([
    invalidateHighlightsPoolCacheEdge(highlightId),
    invalidateUserCampaignsCacheEdge(cleanEmail),
    upstashPipeline([
      ["DEL", `hl:meta:${highlightId}`],
      ["INCR", "admin:campaigns:version"],
    ]).catch(() => null),
  ]);
  for (const imgUrl of unarchivedImgUrls) {
    const marker = "/news/";
    const idx = imgUrl.indexOf(marker);
    if (idx >= 0) {
      try {
        const storagePath = decodeURIComponent(imgUrl.slice(idx + marker.length).split("?")[0]).trim();
        if (storagePath && (await isNewsStoragePathSafeToDeleteEdge(supabase, storagePath, cleanEmail))) {
          await supabase.storage.from("news").remove([storagePath]).catch(() => {});
        }
      } catch {
        // Skip malformed URI
      }
    }
  }
  return jsonResponse({ success: true });
}

const RATING_CHUNK_SIZE = 2000;
const MAX_RATING_CHUNKS = 10;

export async function handleRateListeners(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.ad_id || body?.adId || "").trim();
  const rawStarRating = body?.star_rating ?? body?.starRating;
  const starRating = typeof rawStarRating === "boolean" ? NaN : Number(rawStarRating);

  if (!adId) return errorResponse("Missing required field: ad_id", 400);
  if (!Number.isInteger(starRating) || starRating < 1 || starRating > 5) {
    return errorResponse("Star rating must be an integer between 1 and 5.", 400);
  }

  const [compRes, addsCompRes, activeRes, draftRes] = await Promise.all([
    supabase.from("completed_ads").select("id, user_email").eq("id", adId).maybeSingle(),
    supabase.from("addscompleted").select("id, user_email").eq("id", adId).maybeSingle(),
    supabase.from("addsactive").select("id, user_email").eq("id", adId).maybeSingle(),
    supabase.from("adds").select("id, user_email").eq("id", adId).maybeSingle(),
  ]);

  const ownedAd = compRes.data || addsCompRes.data || activeRes.data || draftRes.data;
  if (!ownedAd) return errorResponse("Campaign not found.", 404);
  if (String(ownedAd.user_email || "").toLowerCase().trim() !== cleanEmail) {
    return errorResponse("You do not own this campaign and cannot rate its listeners.", 403);
  }

  const { data: existingRating } = await supabase
    .from("completed_ads_ratings")
    .select("id, star_rating")
    .eq("ad_id", adId)
    .eq("advertiser_email", cleanEmail)
    .maybeSingle();

  if (existingRating) {
    return errorResponse(
      `You have already rated this campaign (${existingRating.star_rating} Stars).`,
      409,
    );
  }

  const scoreIncrement = getScoreIncrementForStars(starRating);

  // Atomically claim the (ad_id, advertiser_email) rating slot BEFORE running chunked RPCs
  // so concurrent submissions cannot double-rate listeners.
  const { error: insErr } = await supabase.from("completed_ads_ratings").insert([
    {
      ad_id: adId,
      advertiser_email: cleanEmail,
      star_rating: starRating,
      score_increment: scoreIncrement,
      listeners_count: 0,
    },
  ]);
  if (insErr) {
    const insMsg = String(insErr.message || "").toLowerCase();
    if (insErr.code === "23505" || insMsg.includes("already") || insMsg.includes("duplicate")) {
      return errorResponse("You have already rated this campaign.", 409);
    }
    console.error("[handleRateListeners] Failed to insert completed_ads_ratings:", {
      adId,
      advertiserEmail: cleanEmail,
      error: insErr,
    });
    return errorResponse("Unable to record campaign rating right now.", 500);
  }

  let hasMore = true;
  let lastEmail: string | null = null;
  let totalUpdated = 0;
  let completedChunks = 0;
  let effectiveIncrement = scoreIncrement;
  let chunkFailed = false;
  let cursorStalled = false;

  for (let i = 0; i < MAX_RATING_CHUNKS && hasMore; i++) {
    const { data: chunkRes, error: chunkErr } = await supabase.rpc("apply_ad_rating_chunk", {
      p_ad_id: adId,
      p_star_rating: starRating,
      p_batch_size: RATING_CHUNK_SIZE,
      p_last_email: lastEmail,
    });

    if (chunkErr || !chunkRes || typeof chunkRes !== "object") {
      console.error("[handleRateListeners] apply_ad_rating_chunk failed:", {
        adId,
        advertiserEmail: cleanEmail,
        chunkIndex: i,
        completedChunks,
        lastEmail,
        totalUpdated,
        error: chunkErr || "invalid_chunk_response",
      });
      chunkFailed = true;
      break;
    }

    const res = chunkRes as {
      updated_count?: number;
      last_email?: string | null;
      has_more?: boolean;
      increment?: number;
    };
    completedChunks++;
    const updatedCount = Number(res.updated_count ?? 0);
    if (Number.isFinite(updatedCount) && updatedCount > 0) {
      totalUpdated += updatedCount;
    }
    const resIncrement = Number(res.increment ?? 0);
    if (Number.isFinite(resIncrement) && resIncrement > 0) {
      effectiveIncrement = resIncrement;
    }
    const nextLastEmail = typeof res.last_email === "string" && res.last_email.length > 0
      ? res.last_email
      : null;
    const cursorAdvanced = nextLastEmail !== null && nextLastEmail !== lastEmail;
    // Never overwrite a valid cursor with null on an empty or malformed response
    if (nextLastEmail !== null) {
      lastEmail = nextLastEmail;
    }
    if (res.has_more && !cursorAdvanced) {
      console.error("[handleRateListeners] apply_ad_rating_chunk cursor did not advance:", {
        adId,
        advertiserEmail: cleanEmail,
        chunkIndex: i,
        completedChunks,
        lastEmail,
        nextLastEmail,
        totalUpdated,
      });
      cursorStalled = true;
      hasMore = true;
      break;
    }
    hasMore = Boolean(res.has_more && cursorAdvanced);
  }

  // If the first chunk failed before any listener was updated (or stalled with 0 updated),
  // release the rating slot so retry/Web failover can proceed cleanly.
  if ((chunkFailed && completedChunks === 0) || (cursorStalled && totalUpdated === 0)) {
    try {
      const ratingsTable = supabase.from("completed_ads_ratings");
      if (typeof ratingsTable?.delete === "function") {
        const delRes = await ratingsTable.delete().eq("ad_id", adId).eq("advertiser_email", cleanEmail);
        if (delRes?.error) {
          console.error("[handleRateListeners] Rollback DELETE completed_ads_ratings returned error:", {
            adId,
            advertiserEmail: cleanEmail,
            error: delRes.error,
          });
        }
      }
    } catch (rollbackErr) {
      console.error("[handleRateListeners] Failed to rollback completed_ads_ratings after chunk failure:", {
        adId,
        advertiserEmail: cleanEmail,
        error: rollbackErr,
      });
    }
    return errorResponse("Rating processor is temporarily unavailable. Please try again shortly.", 503);
  }

  try {
    const ratingsTable = supabase.from("completed_ads_ratings");
    if (typeof ratingsTable?.update === "function") {
      const updRes = await ratingsTable
        .update({ listeners_count: totalUpdated, score_increment: effectiveIncrement })
        .eq("ad_id", adId)
        .eq("advertiser_email", cleanEmail);
      if (updRes?.error) {
        console.warn("[handleRateListeners] Update listeners_count returned error:", {
          adId,
          advertiserEmail: cleanEmail,
          error: updRes.error,
        });
      }
    }
  } catch (updErr) {
    console.warn("[handleRateListeners] Failed to update listeners_count on completed_ads_ratings:", {
      adId,
      advertiserEmail: cleanEmail,
      error: updErr,
    });
  }

  await invalidateUserCampaignsCacheEdge(cleanEmail).catch(() => {});

  if (hasMore || chunkFailed || cursorStalled) {
    console.warn("[handleRateListeners] Bounded chunk loop exited with remaining listeners:", {
      adId,
      advertiserEmail: cleanEmail,
      completedChunks,
      totalUpdated,
      lastEmail,
      chunkFailed,
      cursorStalled,
    });
    return jsonResponse(
      {
        success: true,
        partial: true,
        has_more: true,
        max_chunks_reached: !chunkFailed && !cursorStalled,
        cursor_stalled: cursorStalled,
        last_email: lastEmail,
        star_rating: starRating,
        score_increment: effectiveIncrement,
        listeners_updated: totalUpdated,
        chunks_processed: completedChunks,
        message: `Rating recorded! +${effectiveIncrement.toFixed(2)} Attention Score applied to ${totalUpdated} listeners so far; remaining listeners could not finish in this edge request.`,
      },
      202,
    );
  }

  return jsonResponse({
    success: true,
    star_rating: starRating,
    score_increment: effectiveIncrement,
    listeners_updated: totalUpdated,
    chunks_processed: completedChunks,
    message: `Thank you for rating! +${effectiveIncrement.toFixed(2)} Attention Score applied to participating listeners.`,
  });
}

export async function handleReportAd(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseReadOnlyArg?: any,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawType = String(body?.reportType || body?.type || "").toLowerCase().trim();
  const reason = body?.reason ? String(body.reason).slice(0, 500) : null;

  const normalizedType =
    rawType === "block_ad" || rawType === "ad"
      ? "ad"
      : rawType === "block_advertiser" || rawType === "advertiser"
      ? "advertiser"
      : rawType === "dont_show"
      ? "dont_show"
      : "";

  if (!adId || !normalizedType) {
    return errorResponse("Valid adId and reportType (ad, advertiser, dont_show) are required.", 400);
  }
  if (!REPORT_UUID_RE_EDGE.test(adId)) {
    return errorResponse("Invalid ad ID.", 400);
  }

  const burstRl = await checkEdgeRateLimit("report_burst:" + cleanEmail, 15, 60);
  if (!burstRl.allowed) {
    return errorResponse("Too many report requests. Please try again shortly.", 429);
  }

  let targetAdvertiser = "";
  let adExists = false;
  const detailRes = await upstashPipeline([["GET", "ad:detail:" + adId]]).catch(() => null);
  const cachedDetailRaw = detailRes?.[0]?.result;
  if (typeof cachedDetailRaw === "string" && cachedDetailRaw) {
    try {
      const parsed = JSON.parse(cachedDetailRaw);
      if (parsed && typeof parsed === "object" && parsed.id) {
        adExists = true;
      }
      if (parsed?.user_email) {
        targetAdvertiser = String(parsed.user_email).toLowerCase().trim();
        adExists = true;
      }
    } catch {}
  }

  if (!adExists || !targetAdvertiser) {
    const supabaseReadOnly = supabaseReadOnlyArg || getEdgeReadOnlyClient(supabase);
    const [{ data: adRow }, { data: hlRow }] = await Promise.all([
      supabaseReadOnly.from("addsactive").select("id, user_email").eq("id", adId).maybeSingle(),
      supabaseReadOnly.from("newsactive").select("id, user_email").eq("id", adId).maybeSingle(),
    ]);
    if (adRow || hlRow) adExists = true;
    targetAdvertiser = String(adRow?.user_email || hlRow?.user_email || "").toLowerCase().trim();
    if (!adExists || !targetAdvertiser) {
      const [{ data: fallbackAd }, { data: fallbackCompleted }, { data: fallbackNews }] = await Promise.all([
        supabaseReadOnly.from("adds").select("id, user_email").eq("id", adId).maybeSingle(),
        supabaseReadOnly.from("completed_ads").select("id, user_email").eq("id", adId).maybeSingle(),
        supabaseReadOnly.from("news").select("id, user_email").eq("id", adId).maybeSingle(),
      ]);
      if (fallbackAd || fallbackCompleted || fallbackNews) adExists = true;
      const resolvedEmail =
        fallbackAd?.user_email || fallbackCompleted?.user_email || fallbackNews?.user_email;
      if (resolvedEmail) {
        targetAdvertiser = String(resolvedEmail).toLowerCase().trim();
      }
    }
  }

  if (!adExists) {
    return errorResponse("Campaign not found.", 404);
  }

  if (normalizedType === "advertiser" && !targetAdvertiser) {
    return errorResponse("Advertiser not found for this campaign.", 404);
  }

  const reportRateKey = `ratelimit:report:${cleanEmail}`;
  let upstashCounterIncremented = false;
  const rollbackUpstashCounter = async () => {
    if (upstashCounterIncremented) {
      upstashCounterIncremented = false;
      await upstashPipeline([["EVAL", REPORT_RATE_ROLLBACK_LUA_EDGE, 1, reportRateKey]]).catch(
        () => null,
      );
    }
  };

  if (normalizedType === "ad" || normalizedType === "advertiser") {
    const evalOut = await upstashPipeline([
      ["EVAL", REPORT_RATE_INCR_LUA_EDGE, 1, reportRateKey, 86400, 4],
    ]).catch(() => null);
    let newCount = 0;
    let rateLimited = false;
    const rawEval = evalOut?.[0]?.result;
    if (Array.isArray(rawEval) && rawEval.length >= 2) {
      rateLimited = Number(rawEval[0]) === 0;
      newCount = Number(rawEval[1] ?? 0);
    } else if (Array.isArray(rawEval) && rawEval.length === 1) {
      newCount = Number(rawEval[0] ?? 0);
      rateLimited = newCount > 4;
    } else if (!evalOut?.[0]?.error && rawEval !== undefined && rawEval !== null) {
      newCount = Number(rawEval);
      rateLimited = newCount > 4;
    } else if (evalOut?.[0]?.error) {
      const errLower = String(evalOut[0].error).toLowerCase();
      const evalUnsupported =
        errLower.includes("unknown command") ||
        errLower.includes("not allowed") ||
        errLower.includes("noperm") ||
        errLower.includes("eval");
      if (evalUnsupported) {
        const incrOut = await upstashPipeline([
          ["INCR", reportRateKey],
          ["TTL", reportRateKey],
        ]).catch(() => null);
        newCount = Number(incrOut?.[0]?.result ?? 0);
        const curTtl = Number(incrOut?.[1]?.result ?? -1);
        if (newCount > 0 && (newCount === 1 || curTtl < 0)) {
          await upstashPipeline([["EXPIRE", reportRateKey, 86400]]).catch(() => null);
        }
        if (newCount > 4) {
          await upstashPipeline([["DECR", reportRateKey]]).catch(() => null);
          rateLimited = true;
        }
      }
    }
    if (rateLimited) {
      return errorResponse("Limit reached, try again later.", 429);
    }
    if (newCount > 0) {
      upstashCounterIncremented = true;
    }
  }

  let alreadyReported = false;
  let handledByRpc = false;

  if (typeof supabase?.rpc === "function") {
    try {
      const { data: rpcData, error: rpcErr } = await supabase.rpc("submit_ad_report_atomic", {
        p_reporter_email: cleanEmail,
        p_ad_id: adId,
        p_advertiser_email: targetAdvertiser || null,
        p_report_type: normalizedType,
        p_reason: reason,
        p_daily_limit: 4,
      });

      if (!rpcErr && rpcData && typeof rpcData === "object") {
        handledByRpc = true;
        const resObj = rpcData as Record<string, unknown>;
        if (resObj.rateLimited) {
          await rollbackUpstashCounter();
          return errorResponse("Limit reached, try again later.", 429);
        }
        if (resObj.success === false && !resObj.alreadyReported) {
          await rollbackUpstashCounter();
          const errCode = String(resObj.code || "");
          const status = errCode === "AD_NOT_FOUND" ? 404 : errCode === "BUSY" ? 503 : 500;
          return errorResponse(
            String(resObj.error || "Unable to submit report right now. Please try again."),
            status,
          );
        }
        alreadyReported = Boolean(resObj.alreadyReported);
        if (alreadyReported) {
          await rollbackUpstashCounter();
        }
      } else if (rpcErr && String((rpcErr as Record<string, unknown>)?.code || "") === "22P02") {
        await rollbackUpstashCounter();
        return errorResponse("Invalid ad ID.", 400);
      } else if (rpcErr && !isMissingEdgeReportRpcError(rpcErr)) {
        await rollbackUpstashCounter();
        return errorResponse("Unable to submit report right now. Please try again.", 500);
      }
    } catch {
      // Fallback to direct queries below
    }
  }

  if (!handledByRpc) {
    if (normalizedType === "ad" || normalizedType === "advertiser") {
      const { data: existingReport } = await supabase
        .from("ad_reports")
        .select("id")
        .eq("reporter_email", cleanEmail)
        .eq("ad_id", adId)
        .eq("report_type", normalizedType)
        .maybeSingle();

      if (existingReport?.id) {
        alreadyReported = true;
        await rollbackUpstashCounter();
      } else {
        if (!upstashCounterIncremented) {
          const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const { data: recentReports } = await supabase
            .from("ad_reports")
            .select("id")
            .eq("reporter_email", cleanEmail)
            .gte("created_at", sinceIso)
            .limit(4);
          if (Array.isArray(recentReports) && recentReports.length >= 4) {
            return errorResponse("Limit reached, try again later.", 429);
          }
        }

        const { error: reportErr } = await supabase.from("ad_reports").insert({
          reporter_email: cleanEmail,
          ad_id: adId,
          advertiser_email: targetAdvertiser || null,
          report_type: normalizedType,
          reason,
          status: "pending",
        });
        if (reportErr) {
          if (reportErr.code === "23505") {
            alreadyReported = true;
            await rollbackUpstashCounter();
          } else {
            await rollbackUpstashCounter();
            return errorResponse("Unable to submit report right now. Please try again.", 500);
          }
        }
      }
    }

    if (normalizedType === "ad" || normalizedType === "dont_show") {
      const { error: blockErr } = await supabase.from("blocked_ads").upsert(
        { reporter_email: cleanEmail, ad_id: adId },
        { onConflict: "reporter_email,ad_id" },
      );
      if (blockErr) {
        await rollbackUpstashCounter();
        return errorResponse("Failed to save ad block preference.", 500);
      }
    } else if (normalizedType === "advertiser" && targetAdvertiser) {
      const { error: blockAdvErr } = await supabase.from("blocked_advertisers").upsert(
        { reporter_email: cleanEmail, advertiser_email: targetAdvertiser },
        { onConflict: "reporter_email,advertiser_email" },
      );
      if (blockAdvErr) {
        await rollbackUpstashCounter();
        return errorResponse("Failed to save advertiser block preference.", 500);
      }
    }
  }

  const getVersionedFeedDelKeys = async (): Promise<string[]> => {
    const base = [
      `feed:ad_ids:${cleanEmail}`,
      `feed:ads:${cleanEmail}`,
      `feed:profiles:${cleanEmail}`,
    ];
    try {
      const verRes = await upstashPipeline([["GET", "feed:pool:version"]], 400).catch(() => null);
      const rawVer = verRes?.[0]?.result;
      if (rawVer && /^\d+$/.test(String(rawVer)) && String(rawVer) !== "0") {
        const v = String(rawVer);
        base.push(`feed:ad_ids:${cleanEmail}:v${v}`, `feed:profiles:${cleanEmail}:v${v}`);
      }
    } catch {}
    return base;
  };
  if (normalizedType === "ad" || normalizedType === "dont_show") {
    const feedDelKeys = Array.from(new Set((await getVersionedFeedDelKeys()).filter(Boolean)));
    await upstashPipeline([
      ["SADD", `blocked:ads:${cleanEmail}`, adId],
      ["EXPIRE", `blocked:ads:${cleanEmail}`, 86400 * 90],
      ...feedDelKeys.map((k): Array<string | number> => ["DEL", k]),
    ]).catch(() => null);
  } else if (normalizedType === "advertiser" && targetAdvertiser) {
    const feedDelKeys = Array.from(new Set((await getVersionedFeedDelKeys()).filter(Boolean)));
    await upstashPipeline([
      ["SADD", `blocked:advertisers:${cleanEmail}`, targetAdvertiser],
      ["EXPIRE", `blocked:advertisers:${cleanEmail}`, 86400 * 90],
      ...feedDelKeys.map((k): Array<string | number> => ["DEL", k]),
    ]).catch(() => null);
  }

  return jsonResponse({
    success: true,
    alreadyReported,
    reportType: normalizedType,
    message: alreadyReported
      ? "This report was already submitted and the campaign remains hidden from your feed."
      : "Report submitted successfully.",
  });
}

export async function handleInquiryOutcome(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseReadOnlyArg?: any,
): Promise<Response> {
  const rl = await checkEdgeRateLimit(`inquiry_outcome:${cleanEmail}`, 20, 60);
  if (!rl.allowed) {
    return errorResponse("Too many requests. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }

  const adId = String(body?.adId || body?.ad_id || "").trim();
  const outcome = String(body?.outcome || "").trim().toLowerCase();
  const rawChannel = String(body?.channel || "other")
    .trim()
    .toLowerCase()
    .replace(/^action_/, "");
  const channel = ALLOWED_INQUIRY_CHANNELS_EDGE.has(rawChannel) ? rawChannel : "other";

  if (!REPORT_UUID_RE_EDGE.test(adId)) {
    return errorResponse("Invalid ad id", 400);
  }
  if (!ALLOWED_INQUIRY_OUTCOMES_EDGE.has(outcome)) {
    return errorResponse("Invalid inquiry outcome", 400);
  }

  const { data, error } = await supabase.rpc("record_ad_inquiry_outcome_atomic", {
    p_user_email: cleanEmail,
    p_ad_id: adId,
    p_channel: channel,
    p_outcome: outcome,
  });

  if (error) {
    const code = String((error as Record<string, unknown>)?.code || "");
    const msg = String((error as Record<string, unknown>)?.message || "").toLowerCase();
    if (
      code === "42883" ||
      code === "PGRST202" ||
      msg.includes("could not find the function") ||
      msg.includes("does not exist")
    ) {
      return errorResponse("Inquiry feedback is temporarily unavailable", 503);
    }
    if (code === "55P03" || msg.includes("lock_not_available")) {
      return errorResponse("Campaign is busy, please try again shortly.", 503);
    }
    return errorResponse("Could not save response", 500);
  }

  const result = (data && typeof data === "object" ? data : null) as Record<string, unknown> | null;
  if (!result?.success) {
    const errCode = String(result?.code || "");
    const status =
      errCode === "AD_NOT_FOUND"
        ? 404
        : errCode === "SELF_RESPONSE" || errCode === "NO_INTERACTION" || errCode === "FORBIDDEN"
          ? 403
          : errCode === "BUSY"
            ? 503
            : 400;
    return errorResponse(String(result?.error || "Could not save response"), status, {
      ...(errCode ? { code: errCode } : {}),
    });
  }

  let advertiserEmail =
    typeof result.advertiser_email === "string"
      ? result.advertiser_email.toLowerCase().trim()
      : "";
  if (!advertiserEmail) {
    const ro = supabaseReadOnlyArg || getEdgeReadOnlyClient(supabase);
    const [{ data: activeRow }, { data: compRow }] = await Promise.all([
      ro.from("addsactive").select("user_email").eq("id", adId).maybeSingle(),
      ro.from("completed_ads").select("user_email").eq("id", adId).maybeSingle(),
    ]);
    advertiserEmail = String(activeRow?.user_email || compRow?.user_email || "")
      .toLowerCase()
      .trim();
  }

  evictAdFromEdgeL1FeedCaches(adId);
  await Promise.allSettled([
    upstashPipeline([["DEL", `ad:detail:${adId}`]]).catch(() => null),
    advertiserEmail ? invalidateUserCampaignsCacheEdge(advertiserEmail) : Promise.resolve(),
  ]);

  return jsonResponse({
    success: true,
    outcome: String(result.outcome || outcome),
    changed: Boolean(result.changed),
  });
}
