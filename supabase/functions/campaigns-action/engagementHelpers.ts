import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";

export async function tryBurnSeenFeedProgress(token: string): Promise<boolean> {
  if (!token) return true;
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHash = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const res = await upstashPipeline([
      ["SET", `used:feed_progress:${tokenHash}`, "1", "EX", 1800, "NX"],
    ]);
    if (res) return res[0]?.result === "OK";
  } catch {}
  return true;
}

export function getFeedSigningCandidateSecrets(): string[] {
  const candidates = [
    Deno.env.get("EARN_TOKEN_SECRET"),
    Deno.env.get("AUTH0_SECRET"),
    Deno.env.get("NEXTAUTH_SECRET"),
  ].filter((val): val is string => Boolean(val && val.trim()));
  return Array.from(new Set(candidates));
}

export function getFeedSigningSecret(): string {
  return getFeedSigningCandidateSecrets()[0] || "";
}

export async function verifyEdgeFeedHmac(
  token: string,
  payload: string,
  secret: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const clean = String(token || "").trim();
    const hashAlgo =
      /^[0-9a-fA-F]{96}$/.test(clean)
        ? "SHA-384"
        : /^[0-9a-fA-F]{64}$/.test(clean)
        ? "SHA-256"
        : null;
    if (!hashAlgo) return false;
    const hexMatch = clean.match(/.{2}/g);
    if (!hexMatch) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: hashAlgo },
      false,
      ["verify"],
    );
    const sigBytes = new Uint8Array(hexMatch.map((byte) => parseInt(byte, 16)));
    return await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
  } catch {
    return false;
  }
}

export type EdgeFeedTokenScope = "feed" | "bookmark" | "shared";

export function parseEdgeTokenScope(rawToken: string): {
  scope: EdgeFeedTokenScope;
  signature: string;
  payloadPrefix: string;
} {
  const clean = String(rawToken || "").trim();
  if (clean.startsWith("bm:")) {
    return { scope: "bookmark", signature: clean.slice(3), payloadPrefix: "bm:" };
  }
  if (clean.startsWith("sh:")) {
    return { scope: "shared", signature: clean.slice(3), payloadPrefix: "sh:" };
  }
  return { scope: "feed", signature: clean, payloadPrefix: "" };
}

export async function verifySignedFeedTokenEdge(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  cleanEmail: string;
  body: Record<string, unknown>;
  incrementFraudOnMissingToken: boolean;
}): Promise<
  | { ok: true; token: string; nowMs: number; tokenScope: EdgeFeedTokenScope }
  | { ok: false; response: Response }
> {
  const { supabase, adId, cleanEmail, body, incrementFraudOnMissingToken } = params;
  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  const parsedScope = parseEdgeTokenScope(token);

  if (!incrementFraudOnMissingToken) {
    const candidateSecrets = getFeedSigningCandidateSecrets();
    if (candidateSecrets.length === 0) {
      return { ok: false, response: errorResponse("Something went wrong, please try again.", 500) };
    }
    if (!token || servedAtRaw === undefined || servedAtRaw === null) {
      return { ok: false, response: errorResponse("Verification token and timestamp are required.", 403) };
    }
    const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
    const nowMs = Date.now();
    if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
      return {
        ok: false,
        response: errorResponse("Feed verification token expired. Please refresh feed.", 403),
      };
    }
    let validToken = false;
    for (const secret of candidateSecrets) {
      if (
        await verifyEdgeFeedHmac(
          parsedScope.signature,
          `${parsedScope.payloadPrefix}${adId}:${cleanEmail}:${servedAtRaw}`,
          secret,
        )
      ) {
        validToken = true;
        break;
      }
    }
    if (!validToken) {
      await Promise.resolve(
        supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
      ).catch(() => {});
      return {
        ok: false,
        response: errorResponse("Cryptographic feed token verification failed.", 403, {
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        }),
      };
    }
    return { ok: true, token, nowMs, tokenScope: parsedScope.scope };
  }

  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return {
      ok: false,
      response: errorResponse("Verification token and timestamp are required.", 403, {
        code: "FRAUD_INTERCEPTED",
        intercepted: true,
      }),
    };
  }
  const candidateSecrets = getFeedSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return { ok: false, response: errorResponse("Something went wrong, please try again.", 500) };
  }
  const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
    return {
      ok: false,
      response: errorResponse("Feed verification token expired. Please refresh feed.", 403),
    };
  }
  let validToken = false;
  for (const secret of candidateSecrets) {
    if (
      await verifyEdgeFeedHmac(
        parsedScope.signature,
        `${parsedScope.payloadPrefix}${adId}:${cleanEmail}:${servedAtRaw}`,
        secret,
      )
    ) {
      validToken = true;
      break;
    }
  }
  if (!validToken) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return {
      ok: false,
      response: errorResponse("Cryptographic feed token verification failed.", 403, {
        code: "FRAUD_INTERCEPTED",
        intercepted: true,
      }),
    };
  }
  return { ok: true, token, nowMs, tokenScope: parsedScope.scope };
}

export async function applySeenFallbackWrites(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  cleanEmail: string;
  capBefore: number;
  isMutualView?: boolean;
  hasMutualImpressionColumn?: boolean;
}): Promise<number | undefined> {
  const { supabase, adId, cleanEmail, capBefore, isMutualView = false, hasMutualImpressionColumn = true } = params;
  let impressionCount: number | undefined;

  const [adQueryRes, { data: existingImp }] = await Promise.all([
    supabase
      .from("addsactive")
      .select(
        hasMutualImpressionColumn
          ? "id, is_admin_post, impression_count, impressions, mutual_targets, mutual_impression_count, user_frequency_cap, daily_impression_count, last_reset_date"
          : "id, is_admin_post, impression_count, impressions, mutual_targets, user_frequency_cap, daily_impression_count, last_reset_date",
      )
      .eq("id", adId)
      .maybeSingle(),
    supabase
      .from("ad_impressions")
      .select("id, view_count, today_view_count, last_viewed_at")
      .eq("ad_id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle(),
  ]);

  let adRow = adQueryRes?.data;
  let canWriteMutualImpCol = hasMutualImpressionColumn;
  if (adQueryRes?.error && !adRow) {
    canWriteMutualImpCol = false;
    const fb = await supabase
      .from("addsactive")
      .select("id, is_admin_post, impression_count, impressions, mutual_targets, user_frequency_cap, daily_impression_count, last_reset_date")
      .eq("id", adId)
      .maybeSingle();
    adRow = fb?.data;
  }

  const nowIso = new Date().toISOString();
  const todayUtc = nowIso.slice(0, 10);
  const parsedMutuals = Array.isArray(adRow?.mutual_targets)
    ? adRow.mutual_targets
    : typeof adRow?.mutual_targets === "string"
      ? adRow.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const resolvedMutual =
    isMutualView ||
    parsedMutuals.some(
      (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
    );
  const cap = resolvedMutual
    ? 1
    : Math.max(capBefore, Number(adRow?.user_frequency_cap ?? adRow?.frequency_cap ?? 1));
  if (!existingImp || Number(existingImp.view_count || 0) < cap) {
    if (existingImp?.id) {
      const lastDate = existingImp.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
      const nextToday = lastDate === todayUtc ? Number(existingImp.today_view_count || 0) + 1 : 1;
      await supabase
        .from("ad_impressions")
        .update({
          view_count: Number(existingImp.view_count || 0) + 1,
          today_view_count: nextToday,
          last_viewed_at: nowIso,
        })
        .eq("id", existingImp.id);
    } else {
      await supabase
        .from("ad_impressions")
        .insert({
          ad_id: adId,
          user_email: cleanEmail,
          view_count: 1,
          today_view_count: 1,
          last_viewed_at: nowIso,
        });
    }
    if (adRow) {
      if (resolvedMutual) {
        // Mutual view: increment ONLY mutual_impression_count (never paid impression_count or completed_at)
        impressionCount = Number(adRow.impression_count || 0);
        if (canWriteMutualImpCol) {
          const mutualCap = parsedMutuals.filter((e: unknown) => String(e ?? "").trim().length > 0).length;
          const rawNextMutual = Number(adRow.mutual_impression_count || 0) + 1;
          const nextMutualCount = mutualCap > 0 ? Math.min(mutualCap, rawNextMutual) : rawNextMutual;
          await Promise.allSettled([
            supabase.from("addsactive").update({ mutual_impression_count: nextMutualCount }).eq("id", adId),
            supabase.from("adds").update({ mutual_impression_count: nextMutualCount }).eq("id", adId),
          ]);
        }
      } else {
        const prevReset = adRow.last_reset_date ? String(adRow.last_reset_date).slice(0, 10) : "";
        const nextDaily = prevReset === todayUtc ? Number(adRow.daily_impression_count || 0) + 1 : 1;
        const nextImpCount = Number(adRow.impression_count || 0) + 1;
        const targetImps = Number(adRow.impressions || 0);
        const isExhausted = !adRow.is_admin_post && targetImps > 0 && nextImpCount >= targetImps;
        impressionCount = nextImpCount;

        await Promise.allSettled([
          supabase
            .from("addsactive")
            .update({
              impression_count: nextImpCount,
              daily_impression_count: nextDaily,
              last_reset_date: todayUtc,
              ...(isExhausted ? { completed_at: nowIso } : {}),
            })
            .eq("id", adId),
          supabase
            .from("adds")
            .update({
              impression_count: nextImpCount,
              daily_impression_count: nextDaily,
              last_reset_date: todayUtc,
              ...(isExhausted ? { completed_at: nowIso } : {}),
            })
            .eq("id", adId),
        ]);
        if (isExhausted) {
          await Promise.resolve(supabase.rpc("archive_completed_ad", { p_ad_id: adId })).catch(() => {});
        }
      }
    }
  }

  return impressionCount;
}

export async function finalizeSeenUserProgress(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  // deno-lint-ignore no-explicit-any
  user: Record<string, any>;
  cleanEmail: string;
  // deno-lint-ignore no-explicit-any
  clickProgress: any;
  impressionCount: number | undefined;
  isMutualView?: boolean;
  mutualImpressionCount?: number;
}): Promise<Response> {
  const { supabase, user, cleanEmail, clickProgress, impressionCount, isMutualView, mutualImpressionCount } = params;
  const prevClicks = Number(user.monetization_clicks || 0);
  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const isExempt = Boolean(user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail));
  const prevMonetized =
    !hasCancelled &&
    (isExempt || ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase()));

  const progRow = Array.isArray(clickProgress) ? clickProgress[0] : clickProgress;
  let newCount =
    progRow && typeof progRow.new_click_count === "number"
      ? Number(progRow.new_click_count)
      : 0;
  let isMon = Boolean(progRow?.is_now_monetized);

  const usedRpc = newCount > 0;
  if (!usedRpc) {
    newCount = prevClicks + 1;
  }

  isMon = !hasCancelled && (isExempt || isMon || prevMonetized || newCount >= 500);

  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks: newCount,
    attentionWorthScore: user.attention_worth_score,
    currentTier: user.atw_tier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  if (!usedRpc || atw.tier !== user.atw_tier || (isMon && !prevMonetized)) {
    const updatePayload: Record<string, unknown> = {
      atw_tier: atw.tier,
      monetized: hasCancelled ? "false" : isMon ? "true" : "false",
      last_active_at: new Date().toISOString(),
    };
    if (!usedRpc) {
      updatePayload.monetization_clicks = newCount;
    }
    if (!hasCancelled && isMon && !prevMonetized) {
      updatePayload.monetized_at = new Date().toISOString();
    }
    await supabase.from("users").update(updatePayload).eq("id", user.id);
  }

  const milestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks,
    prevMonetized,
    prevAtwTier: user.atw_tier,
    nextClicks: newCount,
    nextMonetized: isMon,
    nextAtwTier: atw.tier,
    attentionWorthScore: user.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  upstashPipeline([
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ["SET", `user:live_clicks:v2:${cleanEmail}`, String(newCount), "EX", 86400],
  ]).catch(() => {});

  return jsonResponse({
    success: true,
    clicksCount: newCount || undefined,
    impressionCount,
    seen: impressionCount,
    ...(typeof isMutualView === "boolean" ? { isMutualView } : {}),
    ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
    isMonetized: hasCancelled ? false : isMon,
    atwTier: atw.tier,
    milestoneNotified: milestoneRes.monetizationNotified || milestoneRes.atwNotified,
    monetizationUnlocked: milestoneRes.monetizationNotified,
    atwUpgraded: milestoneRes.atwNotified,
  });
}

export async function handleRecordHighlightImpression(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const highlightId = String(body?.highlightId || body?.highlight_id || body?.id || "").trim();
  if (!highlightId) {
    return errorResponse("Missing highlightId.", 400);
  }

  const hlImpRate = await checkEdgeRateLimit(`hl_imp_user:${cleanEmail}`, 60, 60);
  if (!hlImpRate.allowed) {
    return errorResponse("Too many highlight impression requests. Please wait a moment.", 429, {
      retryAfter: hlImpRate.retryAfter,
    });
  }

  const dedup = await checkEdgeRateLimit(`hl:imp:${cleanEmail}:${highlightId}`, 1, 15);
  const { data: row } = await supabase
    .from("newsactive")
    .select("id, user_email, impression_count")
    .eq("id", highlightId)
    .maybeSingle();

  if (!row) {
    return errorResponse("Active highlight not found.", 404);
  }

  if (row.user_email && String(row.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({
      success: true,
      isOwner: true,
      highlightId,
      impressionCount: Number(row.impression_count || 0),
      views: Number(row.impression_count || 0),
    });
  }

  if (!dedup.allowed) {
    return jsonResponse({
      success: true,
      duplicate: true,
      highlightId,
      impressionCount: Number(row.impression_count || 0),
      views: Number(row.impression_count || 0),
    });
  }

  const { error: rpcErr } = await supabase.rpc("increment_highlight_impressions_bulk", {
    p_highlight_id: highlightId,
    p_count: 1,
  });

  const nextCount = Number(row.impression_count || 0) + 1;
  if (rpcErr) {
    await Promise.allSettled([
      supabase.from("newsactive").update({ impression_count: nextCount }).eq("id", highlightId),
      supabase.from("news").update({ impression_count: nextCount }).eq("id", highlightId),
    ]);
  }

  return jsonResponse({
    success: true,
    highlightId,
    count: nextCount,
    impressionCount: nextCount,
    views: nextCount,
  });
}
