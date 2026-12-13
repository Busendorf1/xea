import { jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";

export async function hashEdgeToken(token: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function tryBurnEdgeFeedProgress(token: string): Promise<boolean> {
  if (!token) return true;
  const tokenHash = await hashEdgeToken(token).catch(() => "");
  if (!tokenHash) return true;
  const res = await upstashPipeline([
    ["SET", `used:feed_progress:${tokenHash}`, "1", "EX", 1800, "NX"],
  ]);
  if (!res) return true;
  return res[0]?.result === "OK";
}

export async function checkEdgeEarnTokenReplay(
  cleanEmail: string,
  token: string,
): Promise<{ ok: true; tokenHash: string } | { ok: false; code: string; status: number; error: string }> {
  const tokenHash = await hashEdgeToken(token).catch(() => "");
  if (!tokenHash) return { ok: true, tokenHash: "" };
  const res = await upstashPipeline([
    ["GET", `used:feed_token:${tokenHash}`],
    ["GET", `used:earn_token:${tokenHash}`],
    ["GET", `lock:attention_pace:${cleanEmail}`],
  ]);
  if (res) {
    if (res[0]?.result != null || res[1]?.result != null) {
      return {
        ok: false,
        code: "TOKEN_REPLAYED",
        status: 409,
        error: "Reward for this view session has already been claimed.",
      };
    }
    if (res[2]?.result != null) {
      return {
        ok: false,
        code: "RATE_PACING",
        status: 429,
        error: "Please spend time viewing this campaign before claiming again.",
      };
    }
  }
  return { ok: true, tokenHash };
}

export async function burnEdgeEarnTokensAndPace(
  cleanEmail: string,
  tokenHash: string,
): Promise<{ ok: true } | { ok: false; code: string; status: number; error: string }> {
  if (!tokenHash) return { ok: true };
  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  const res = await upstashPipeline([
    ["SET", `used:feed_token:${tokenHash}`, cleanEmail, "EX", 1800, "NX"],
    ["SET", `used:earn_token:${tokenHash}`, cleanEmail, "EX", 1800, "NX"],
    ["SET", `used:feed_progress:${tokenHash}`, "1", "EX", 1800, "NX"],
    ["SET", `lock:attention_pace:${cleanEmail}`, "1", "EX", 12, "NX"],
  ]);
  // Fail closed when replay store is configured but unreachable (prevents replay drains during Redis blips)
  if (!res) {
    if (hasRedisConfig) {
      return {
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      };
    }
    return { ok: true };
  }
  const feedOk = res[0]?.result === "OK";
  const earnOk = res[1]?.result === "OK";
  if (!feedOk || !earnOk) {
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "Reward for this view session has already been claimed.",
    };
  }
  if (res[3]?.result !== "OK") {
    return {
      ok: false,
      code: "RATE_PACING",
      status: 429,
      error: "Please spend time viewing this campaign before claiming again.",
    };
  }
  return { ok: true };
}

export function getEarnSigningCandidateSecrets(): string[] {
  const candidates = [
    Deno.env.get("EARN_TOKEN_SECRET"),
    Deno.env.get("AUTH0_SECRET"),
    Deno.env.get("NEXTAUTH_SECRET"),
  ].filter((val): val is string => Boolean(val && val.trim()));
  return Array.from(new Set(candidates));
}

export function getEarnSigningSecret(): string {
  return getEarnSigningCandidateSecrets()[0] || "";
}

export async function signHmacToken(
  payload: string,
  secret: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-384" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyHmacToken(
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

export function extractFeedTokenParams(body: Record<string, unknown>): {
  token: string;
  servedAtRaw: unknown;
} {
  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  return { token, servedAtRaw };
}

export async function verifyFeedTokenMandatory(params: {
  adId: string;
  cleanEmail: string;
  requestedEmail: string;
  body: Record<string, unknown>;
  minDwellMs: number;
}): Promise<Response | null> {
  const candidateSecrets = getEarnSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return jsonResponse(
      { success: false, code: "SERVER_MISCONFIGURED", error: "Verification secret is not configured." },
      500,
    );
  }
  const { token, servedAtRaw } = extractFeedTokenParams(params.body);
  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    return jsonResponse(
      { success: false, code: "TOKEN_REQUIRED", error: "Verification token and timestamp are required." },
      403,
    );
  }
  const parsedSAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  const age = nowMs - parsedSAt;
  if (!Number.isFinite(parsedSAt) || parsedSAt > nowMs + 60_000 || age > 1_800_000) {
    return jsonResponse(
      { success: false, code: "TOKEN_EXPIRED", error: "Ad session expired (30-minute limit exceeded)." },
      403,
    );
  }
  if (params.minDwellMs > 0 && age < params.minDwellMs) {
    return jsonResponse(
      { success: false, code: "DWELL_TOO_SHORT", error: "Minimum attention duration not met." },
      400,
    );
  }
  if (token.startsWith("bm:")) {
    return jsonResponse(
      {
        success: false,
        code: "BOOKMARK_NOT_EARNABLE",
        error: "Bookmarked ads do not support Earn+, Mutual+, or view verification.",
      },
      403,
    );
  }
  const isSharedScoped = token.startsWith("sh:");
  const verifySig = isSharedScoped ? token.slice(3) : token;
  const scopePrefix = isSharedScoped ? "sh:" : "";
  const payloads = [
    `${scopePrefix}${params.adId}:${params.cleanEmail}:${servedAtRaw}`,
    ...(params.requestedEmail ? [`${scopePrefix}${params.adId}:${params.requestedEmail}:${servedAtRaw}`] : []),
  ];
  for (const secret of candidateSecrets) {
    for (const p of payloads) {
      if (await verifyHmacToken(verifySig, p, secret)) {
        return null;
      }
    }
  }
  return jsonResponse(
    { success: false, code: "INVALID_TOKEN", error: "Cryptographic token verification failed." },
    403,
  );
}

export async function verifyEarnDwellAndTokens(params: {
  adId: string;
  cleanEmail: string;
  requestedEmail: string;
  body: Record<string, unknown>;
}): Promise<{ ok: true; viewDuration: number } | { ok: false; response: Response }> {
  const candidateSecrets = getEarnSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "SERVER_MISCONFIGURED", error: "Earn verification secret is not configured." },
        500,
      ),
    };
  }

  const { token, servedAtRaw } = extractFeedTokenParams(params.body);
  const viewToken = String(params.body?.viewToken || "").trim();
  const viewStartedAtRaw = params.body?.viewStartedAt;

  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "TOKEN_REQUIRED", error: "Verification token and timestamp are required to claim reward." },
        403,
      ),
    };
  }

  const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  const batchAge = nowMs - parsedServedAt;
  if (!Number.isFinite(parsedServedAt) || batchAge > 1_800_000) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "TOKEN_EXPIRED", error: "Ad session expired (30-minute limit exceeded). Please refresh your feed." },
        403,
      ),
    };
  }

  const payloads = [
    `${params.adId}:${params.cleanEmail}:${servedAtRaw}`,
    ...(params.requestedEmail ? [`${params.adId}:${params.requestedEmail}:${servedAtRaw}`] : []),
  ];
  let tokenValid = false;
  for (const secret of candidateSecrets) {
    for (const p of payloads) {
      if (await verifyHmacToken(token, p, secret)) {
        tokenValid = true;
        break;
      }
    }
    if (tokenValid) break;
  }
  if (!tokenValid) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "INVALID_TOKEN", error: "Cryptographic token verification failed. Reward rejected." },
        403,
      ),
    };
  }

  if (!viewToken || viewStartedAtRaw === undefined || viewStartedAtRaw === null) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "VIEW_START_REQUIRED", error: "Per-card view verification required. Please view the ad completely before claiming." },
        403,
      ),
    };
  }

  const viewPayloads = [
    `view:${params.adId}:${params.cleanEmail}:${viewStartedAtRaw}:${servedAtRaw}`,
    ...(params.requestedEmail
      ? [`view:${params.adId}:${params.requestedEmail}:${viewStartedAtRaw}:${servedAtRaw}`]
      : []),
  ];
  let viewTokenValid = false;
  for (const secret of candidateSecrets) {
    for (const vp of viewPayloads) {
      if (await verifyHmacToken(viewToken, vp, secret)) {
        viewTokenValid = true;
        break;
      }
    }
    if (viewTokenValid) break;
  }
  if (!viewTokenValid) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "INVALID_VIEW_TOKEN", error: "Per-card cryptographic view verification failed. Reward rejected." },
        403,
      ),
    };
  }

  const parsedViewStartedAt = Number.parseInt(String(viewStartedAtRaw), 10);
  if (
    !Number.isFinite(parsedViewStartedAt) ||
    parsedViewStartedAt > nowMs + 15_000 ||
    parsedViewStartedAt < parsedServedAt - 15_000
  ) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "INVALID_DWELL", error: "Invalid card view timestamp. Please refresh your feed." },
        400,
      ),
    };
  }

  const viewDuration = nowMs - parsedViewStartedAt;
  if (viewDuration < 14_000) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "DWELL_TOO_SHORT", error: "Minimum attention duration not met (16s required). Please view ad completely." },
        400,
      ),
    };
  }
  if (viewDuration > 1_800_000) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "TOKEN_EXPIRED", error: "Ad session expired (30-minute limit exceeded). Please refresh your feed." },
        403,
      ),
    };
  }

  return { ok: true, viewDuration };
}

export async function archiveExhaustedAd(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adRow: Record<string, unknown>,
  finalImpressionCount: number,
): Promise<void> {
  const adId = String(adRow.id || "");
  if (!adId) return;

  const { error: rpcErr } = await supabase.rpc("archive_completed_ad", { p_ad_id: adId });
  if (!rpcErr) return;

  const nowIso = new Date().toISOString();
  const completedAdSnapshot = {
    id: adRow.id,
    ad_type: adRow.ad_type,
    industry: adRow.industry,
    interest: adRow.interest,
    lifestyle: adRow.lifestyle,
    behavior: adRow.behavior,
    personality: adRow.personality,
    age_range: adRow.age_range,
    targeting_all: adRow.targeting_all,
    impressions: adRow.impressions,
    country: adRow.country,
    state: adRow.state,
    province: adRow.province,
    gender: adRow.gender,
    employment_status: adRow.employment_status,
    ad_media_type: adRow.ad_media_type,
    ad_content: adRow.ad_content,
    ad_media_url: adRow.ad_media ?? adRow.ad_media_url ?? null,
    ad_action_buttons: adRow.ad_action_buttons,
    action_phone: adRow.action_phone,
    action_whatsapp: adRow.action_whatsapp,
    action_website: adRow.action_website,
    action_email: adRow.action_email,
    cost_per_impression: adRow.cost_per_impression,
    total_cost: adRow.total_cost,
    created_at: adRow.created_at || nowIso,
    completed_at: nowIso,
    user_id: adRow.user_id,
    user_email: adRow.user_email,
    impression_count: finalImpressionCount,
    fraud_intercepted_count: Number(adRow.fraud_intercepted_count ?? 0),
    clicks_phone: Number(adRow.clicks_phone ?? 0),
    clicks_whatsapp: Number(adRow.clicks_whatsapp ?? 0),
    clicks_website: Number(adRow.clicks_website ?? 0),
    clicks_email: Number(adRow.clicks_email ?? 0),
    clicks_product_cta: Number(adRow.clicks_product_cta ?? 0),
    clicks_ios: Number(adRow.clicks_ios ?? 0),
    clicks_android: Number(adRow.clicks_android ?? 0),
    clicks_watch_now: Number(adRow.clicks_watch_now ?? 0),
    clicks_read_more: Number(adRow.clicks_read_more ?? 0),
    clicks_poll: Number(adRow.clicks_poll ?? 0),
    poll_question: adRow.poll_question ?? null,
    poll_options: adRow.poll_options ?? [],
    poll_vote_counts: adRow.poll_vote_counts ?? [],
    poll_total_votes: Number(adRow.poll_total_votes ?? 0),
    post_style: adRow.post_style ?? "standard",
    custom_brand_name: adRow.custom_brand_name ?? null,
    custom_logo_url: adRow.custom_logo_url ?? null,
    is_admin_post: Boolean(adRow.is_admin_post),
  };

  await Promise.allSettled([
    supabase.from("completed_ads").upsert(completedAdSnapshot, { onConflict: "id" }),
    supabase.from("addscompleted").upsert(
      { ...adRow, impression_count: finalImpressionCount, completed_at: nowIso },
      { onConflict: "id" },
    ),
    supabase.from("bidded_ads").delete().eq("ad_id", adId),
    supabase.from("addsactive").delete().eq("id", adId),
  ]);
}
