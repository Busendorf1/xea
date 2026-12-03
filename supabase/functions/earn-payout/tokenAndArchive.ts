import { jsonResponse } from "../_shared/cors.ts";

export function getEarnSigningSecret(): string {
  return (
    Deno.env.get("EARN_TOKEN_SECRET") ||
    Deno.env.get("NEXTAUTH_SECRET") ||
    Deno.env.get("AUTH0_SECRET") ||
    ""
  );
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
  const secret = getEarnSigningSecret();
  if (!secret) {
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
  const payloads = [
    `${params.adId}:${params.cleanEmail}:${servedAtRaw}`,
    ...(params.requestedEmail ? [`${params.adId}:${params.requestedEmail}:${servedAtRaw}`] : []),
  ];
  for (const p of payloads) {
    if (await verifyHmacToken(token, p, secret)) {
      return null;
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
  const secret = getEarnSigningSecret();
  if (!secret) {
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
  for (const p of payloads) {
    if (await verifyHmacToken(token, p, secret)) {
      tokenValid = true;
      break;
    }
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
  for (const vp of viewPayloads) {
    if (await verifyHmacToken(viewToken, vp, secret)) {
      viewTokenValid = true;
      break;
    }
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
