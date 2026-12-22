import { invalidateEdgeAuthCacheForUser } from "../_shared/auth.ts";
import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";

async function pseudonymiseEmailHmacEdge(email: string): Promise<string | null> {
  const secret = (
    Deno.env.get("PSEUDONYM_SALT") ||
    Deno.env.get("LEDGER_HMAC_SECRET") ||
    ""
  ).trim();
  if (!secret || secret.length < 16) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`aml-pseudonym-v1:${email.toLowerCase().trim()}`),
  );
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `deleted_${hex.slice(0, 32)}@pseudonym.paayh.invalid`;
}

function extractBucketPathsEdge(rawUrls: Array<unknown>, bucket: string): string[] {
  const marker = `/${bucket}/`;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawUrls) {
    if (!raw || typeof raw !== "string") continue;
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      const idx = trimmed.indexOf(marker);
      if (idx < 0) continue;
      try {
        const clean = decodeURIComponent(trimmed.slice(idx + marker.length).split("?")[0] || "")
          .replace(/^\/+/, "");
        if (
          !clean ||
          clean.includes("\\") ||
          clean.includes("\0") ||
          clean.split("/").some((seg) => seg === ".." || seg === ".")
        ) {
          continue;
        }
        if (!seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      } catch {
        // Ignore malformed URI segment
      }
    }
  }
  return out;
}

async function deleteAuth0IdentitiesByEmailEdge(email: string): Promise<void> {
  const domain = (Deno.env.get("AUTH0_DOMAIN") || "")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const clientId = (Deno.env.get("AUTH0_MGMT_CLIENT_ID") || "").trim();
  const clientSecret = (Deno.env.get("AUTH0_MGMT_CLIENT_SECRET") || "").trim();
  if (!domain || !clientId || !clientSecret) return;
  try {
    const tokenRes = await fetch(`https://${domain}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        audience: `https://${domain}/api/v2/`,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!tokenRes.ok) return;
    const tokenJson = await tokenRes.json().catch(() => null);
    const accessToken = typeof tokenJson?.access_token === "string" ? tokenJson.access_token : "";
    if (!accessToken) return;

    const searchRes = await fetch(
      `https://${domain}/api/v2/users-by-email?email=${encodeURIComponent(email.toLowerCase().trim())}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!searchRes.ok) return;
    const users = await searchRes.json().catch(() => []);
    if (!Array.isArray(users)) return;
    for (const u of users) {
      const uid = typeof u?.user_id === "string" ? u.user_id.trim() : "";
      if (!uid) continue;
      await fetch(`https://${domain}/api/v2/users/${encodeURIComponent(uid)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  } catch (err) {
    console.warn("deleteAuth0IdentitiesByEmailEdge warning:", err instanceof Error ? err.message : String(err));
  }
}

export async function handleDeactivateAccount(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const confirmText = String(body?.confirmText || "").trim().toUpperCase();
  const confirmEmail = String(body?.confirmEmail || "").toLowerCase().trim();
  const isConfirmed =
    confirmText === "DEACTIVATE" || (confirmEmail && confirmEmail === cleanEmail);

  if (!isConfirmed) {
    return errorResponse(
      "Confirmation required. Type DEACTIVATE or enter your account email to proceed.",
      400,
    );
  }

  const { data: user, error: userErr } = await supabase
    .from("users")
    .select('id, email, username, balance, mutuals, referred_by, "profileImage", wallet_pin_hash, passphrase')
    .eq("email", cleanEmail)
    .maybeSingle();

  if (userErr || !user) {
    await supabase
      .from("deactivated_users")
      .upsert(
        {
          email: cleanEmail,
          reason: "voluntary_deactivation",
          deactivated_at: new Date().toISOString(),
        },
        { onConflict: "email" },
      );
    await Promise.allSettled([
      supabase.rpc("delete_auth_user_by_email", { p_email: cleanEmail }),
      deleteAuth0IdentitiesByEmailEdge(cleanEmail),
    ]);
    invalidateEdgeAuthCacheForUser(cleanEmail);
    return jsonResponse({
      success: true,
      message: "Account permanently deactivated.",
    });
  }

  const balance = Math.round(Number(user.balance || 0) * 100) / 100;

  // Require raw 4-digit Wallet PIN (never reusable walletUnlockToken) when user has a PIN configured
  const directPinHash =
    typeof user.wallet_pin_hash === "string" ? user.wallet_pin_hash.trim() : "";
  const fallbackPass =
    typeof user.passphrase === "string" ? user.passphrase.trim() : "";
  const hasConfiguredPin = Boolean(
    directPinHash ||
      fallbackPass.startsWith("pin:v2:") ||
      fallbackPass.startsWith("pin:v1:") ||
      fallbackPass.startsWith("hash:v1:"),
  );
  if (hasConfiguredPin) {
    const rawPin = typeof body?.pin === "string" ? body.pin.trim() : "";
    if (!/^\d{4}$/.test(rawPin)) {
      return errorResponse(
        "Your 4-digit Wallet PIN is required to confirm permanent account deactivation.",
        403,
        { requiresPin: true },
      );
    }
    const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, rawPin, null);
    if (!pinCheck.valid) {
      return errorResponse(
        pinCheck.error || "Invalid Wallet PIN.",
        pinCheck.statusCode || 401,
        {
          ...(pinCheck.attemptsLeft !== undefined ? { attemptsLeft: pinCheck.attemptsLeft } : {}),
          ...(pinCheck.retryAfter !== undefined ? { retryAfter: pinCheck.retryAfter } : {}),
        },
      );
    }
  }

  // Fail closed on pending-withdrawal lookup across all active/held/recon statuses
  const { data: pendingWithdrawals, error: pendingErr } = await supabase
    .from("payments")
    .select("id")
    .eq("user_email", cleanEmail)
    .eq("type", "withdrawal")
    .or(
      "status.in.(pending,processing,queued,hold_review,pending_recon),metadata->>security_status.in.(hold_review,pending_recon)",
    )
    .limit(1);

  if (pendingErr) {
    console.error("deactivation pending withdrawal lookup failed (failing closed):", pendingErr.message || pendingErr);
    return errorResponse(
      "Unable to verify pending withdrawals right now. Please try again shortly.",
      503,
    );
  }

  if (Array.isArray(pendingWithdrawals) && pendingWithdrawals.length > 0) {
    return errorResponse(
      "You have a pending or processing bank withdrawal. Please wait until it settles before deactivating your account.",
      400,
      { pendingWithdrawal: true },
    );
  }

  if (balance >= 10000) {
    return errorResponse(
      `You have ₦${balance.toLocaleString()} in your wallet. Please withdraw funds (balances ≥ ₦10,000 cannot be forfeited) before deactivating your account.`,
      400,
      { balance, withdrawalRequired: true },
    );
  }

  if (balance > 0 && body?.forfeitConfirmed !== true) {
    return errorResponse(
      `Your remaining balance of ₦${balance.toLocaleString()} is below ₦10,000 and will be permanently forfeited upon deactivation. Confirm forfeiture to proceed.`,
      400,
      {
        requiresForfeitConfirmation: true,
        forfeitableAmount: balance,
      },
    );
  }

  // Capture user Storage media paths BEFORE permanent DB deletion removes rows
  const [userAdsRes, userActiveAdsRes, userNewsRes, userActiveNewsRes] = await Promise.all([
    supabase.from("adds").select("ad_media, custom_sponsor_logo").eq("user_email", cleanEmail),
    supabase.from("addsactive").select("ad_media, custom_sponsor_logo").eq("user_email", cleanEmail),
    supabase.from("news").select("image_url").eq("user_email", cleanEmail),
    supabase.from("newsactive").select("image_url").eq("user_email", cleanEmail),
  ]);
  const adMediaPaths = extractBucketPathsEdge(
    [...(userAdsRes.data || []), ...(userActiveAdsRes.data || [])].flatMap(
      (r: Record<string, unknown>) => [r?.ad_media, r?.custom_sponsor_logo],
    ),
    "ad-media",
  );
  const newsMediaPaths = extractBucketPathsEdge(
    [...(userNewsRes.data || []), ...(userActiveNewsRes.data || [])].map(
      (r: Record<string, unknown>) => r?.image_url,
    ),
    "news",
  );
  const dpPaths = extractBucketPathsEdge([user.profileImage], "dp");

  if (balance > 0) {
    await supabase.from("forfeited_balances").insert({
      user_email: cleanEmail,
      username: user.username || null,
      amount: balance,
      currency: "NGN",
      reason: "Account deactivation forfeiture",
      status: "PENDING",
    });

    await supabase.from("system_reconciliation_logs").insert({
      status: "RESOLVED",
      total_credits_kobo: 0,
      total_debits_kobo: Math.round(balance * 100),
      variance_kobo: -Math.round(balance * 100),
      notes: "Voluntary account deactivation balance forfeiture processed.",
    });

    const configuredAdmins = (Deno.env.get("ADMIN_EMAIL") || "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const adminEmail = configuredAdmins[0] || "";
    if (adminEmail) {
      await Promise.resolve(
        supabase.from("notifications").insert({
          user_email: adminEmail,
          title: "Account Balance Forfeited",
          message: `₦${balance.toLocaleString()} was forfeited from a deactivated account and queued in Forfeited Balances.`,
          type: "admin_alert",
          read: false,
        }),
      ).catch(() => {});
    }
  }

  // Permanent deletion via atomic RPC (NO recovery_trash snapshot anywhere!)
  const { data: rpcRes, error: rpcErr } = await supabase.rpc(
    "deactivate_user_atomic",
    { p_email: cleanEmail },
  );

  let asReferee: Array<{ referrer_email: string }> | null = null;
  let asReferrer: Array<{ referee_email: string }> | null = null;
  let mutualRows: Array<{ email: string }> | null = null;

  const rpcFailed = Boolean(rpcErr || !rpcRes?.success);
  const needsFallbackLookup =
    rpcFailed ||
    (Number(rpcRes?.notifications_sent || 0) === 0 &&
      !rpcRes?.referrer_email &&
      !Array.isArray(rpcRes?.referee_emails) &&
      !Array.isArray(rpcRes?.mutual_holder_emails));

  if (needsFallbackLookup) {
    const [refereeRes, referrerRes, mutualsRes] = await Promise.all([
      supabase.from("referrals").select("referrer_email").eq("referee_email", cleanEmail).limit(10),
      supabase.from("referrals").select("referee_email").eq("referrer_email", cleanEmail).limit(5000),
      supabase.from("users").select("email").contains("mutuals", [cleanEmail]).limit(5000),
    ]);
    asReferee = refereeRes.data || [];
    asReferrer = referrerRes.data || [];
    mutualRows = mutualsRes.data || [];
  }

  if (rpcFailed) {
    const anonEmail = await pseudonymiseEmailHmacEdge(cleanEmail);
    if (!anonEmail) {
      console.error("CRITICAL: Missing PSEUDONYM_SALT / LEDGER_HMAC_SECRET during fallback deactivation; failing closed.");
      return errorResponse(
        "Account deletion is temporarily unavailable. Please try again shortly.",
        503,
      );
    }

    await supabase
      .from("deactivated_users")
      .upsert(
        {
          email: cleanEmail,
          reason: "voluntary_deactivation",
          deactivated_at: new Date().toISOString(),
        },
        { onConflict: "email" },
      );

    await Promise.allSettled([
      supabase.from("adds").delete().eq("user_email", cleanEmail),
      supabase.from("addsactive").delete().eq("user_email", cleanEmail),
      supabase.from("completed_ads").delete().eq("user_email", cleanEmail),
      supabase.from("addscompleted").delete().eq("user_email", cleanEmail),
      supabase.from("news").delete().eq("user_email", cleanEmail),
      supabase.from("newsactive").delete().eq("user_email", cleanEmail),
      supabase.from("ad_bookmark_messages").delete().eq("sender_email", cleanEmail),
      supabase.from("ad_bookmarks").delete().eq("user_email", cleanEmail),
      supabase.from("ad_poll_votes").delete().eq("user_email", cleanEmail),
      supabase.from("ad_8h_engagement_windows").delete().eq("user_email", cleanEmail),
      supabase.from("forfeited_balances").update({ user_email: anonEmail, username: null }).eq("user_email", cleanEmail),
      supabase.from("wallet_atomic_ops").update({ user_email: anonEmail }).eq("user_email", cleanEmail),
      supabase.from("ledger_entries").update({ user_email: anonEmail }).eq("user_email", cleanEmail),
      supabase.from("ledger_hmac_seals").update({ user_email: anonEmail }).eq("user_email", cleanEmail),
      supabase.from("withdrawal_security_audits").update({ user_email: anonEmail, actor_email: anonEmail }).eq("user_email", cleanEmail),
      supabase.from("platform_fee_ledger").update({ user_email: anonEmail }).eq("user_email", cleanEmail),
      supabase.from("payments").update({ user_email: anonEmail }).eq("user_email", cleanEmail),
      supabase.from("users").update({ referred_by: null }).eq("referred_by", cleanEmail),
      supabase.from("referrals").delete().eq("referrer_email", cleanEmail),
      supabase.from("referrals").delete().eq("referee_email", cleanEmail),
    ]);

    for (const mRow of mutualRows || []) {
      const mEmail = String(mRow.email || "").toLowerCase().trim();
      if (!mEmail) continue;
      const { data: holder } = await supabase
        .from("users")
        .select("mutuals, mutual_count")
        .eq("email", mEmail)
        .maybeSingle();
      if (holder && Array.isArray(holder.mutuals)) {
        const filtered = holder.mutuals.filter(
          (e: string) => String(e).toLowerCase().trim() !== cleanEmail,
        );
        await supabase
          .from("users")
          .update({ mutuals: filtered, mutual_count: filtered.length })
          .eq("email", mEmail);
      }
    }

    await supabase.from("users").delete().eq("id", user.id);
  }

  // Purge user-owned Storage media permanently (best-effort after DB rows are deleted)
  await Promise.allSettled([
    adMediaPaths.length > 0 ? supabase.storage.from("ad-media").remove(adMediaPaths) : Promise.resolve(),
    newsMediaPaths.length > 0 ? supabase.storage.from("news").remove(newsMediaPaths) : Promise.resolve(),
    dpPaths.length > 0 ? supabase.storage.from("dp").remove(dpPaths) : Promise.resolve(),
  ]);

  const alreadyNotifiedCount = Number(rpcRes?.notifications_sent || 0);
  if (alreadyNotifiedCount === 0) {
    const handle = user.username ? `@${String(user.username).replace(/^@/, "")}` : "A connection";
    const notifRows: Array<Record<string, unknown>> = [];
    const recipientSet = new Set<string>();

    const referrerEmails = (rpcRes?.referrer_email
      ? [String(rpcRes.referrer_email)]
      : (asReferee || []).map((r: { referrer_email: string }) => String(r.referrer_email || ""))
    )
      .map((e) => e.toLowerCase().trim())
      .filter((e) => e && e !== cleanEmail);

    for (const rEmail of referrerEmails) {
      if (recipientSet.has(`ref:${rEmail}`)) continue;
      recipientSet.add(`ref:${rEmail}`);
      notifRows.push({
        user_email: rEmail,
        title: "Network Update",
        message: `${handle} deactivated their account and was removed from your referrals.`,
        type: "network",
        read: false,
      });
    }

    const refereeEmails: string[] = Array.isArray(rpcRes?.referee_emails)
      ? rpcRes.referee_emails
      : (asReferrer || []).map((r: { referee_email: string }) => String(r.referee_email || ""));

    for (const fEmailRaw of refereeEmails) {
      const fEmail = String(fEmailRaw || "").toLowerCase().trim();
      if (!fEmail || fEmail === cleanEmail || recipientSet.has(`fol:${fEmail}`)) continue;
      recipientSet.add(`fol:${fEmail}`);
      notifRows.push({
        user_email: fEmail,
        title: "Agent Network Update",
        message: `Your referring user (${handle}) deactivated their account. Your direct link has been removed.`,
        type: "network",
        read: false,
      });
    }

    const mutualHolderEmails: string[] = Array.isArray(rpcRes?.mutual_holder_emails)
      ? rpcRes.mutual_holder_emails
      : (mutualRows || []).map((m: { email: string }) => String(m.email || ""));

    for (const mEmailRaw of mutualHolderEmails) {
      const mEmail = String(mEmailRaw || "").toLowerCase().trim();
      if (!mEmail || mEmail === cleanEmail || recipientSet.has(`mut:${mEmail}`)) continue;
      recipientSet.add(`mut:${mEmail}`);
      notifRows.push({
        user_email: mEmail,
        title: "Mutual Connection Removed",
        message: `${handle} deactivated their account and was removed from your mutuals.`,
        type: "network",
        read: false,
      });
    }

    if (notifRows.length > 0) {
      for (let i = 0; i < notifRows.length; i += 200) {
        await Promise.resolve(
          supabase.from("notifications").insert(notifRows.slice(i, i + 200)),
        ).catch(() => {});
      }
    }
  }

  await Promise.allSettled([
    supabase.rpc("delete_auth_user_by_email", { p_email: cleanEmail }),
    deleteAuth0IdentitiesByEmailEdge(cleanEmail),
  ]);

  // Immediately revoke active mobile & web tokens and mark deactivated in shared Upstash Redis + L1
  invalidateEdgeAuthCacheForUser(cleanEmail);
  const nowMs = Date.now();
  await upstashPipeline(
    [
      ["SET", `revoked_before:${cleanEmail}`, String(nowMs), "EX", 604800],
      ["SET", `deactivated:${cleanEmail}`, "1", "EX", 604800],
      ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, String(nowMs), "EX", 600],
      ["DEL", `auth:status:${cleanEmail}`],
    ],
    2500,
  ).catch(() => null);

  return jsonResponse({
    success: true,
    forfeitedAmount: balance,
    message: "Your account and personal data have been permanently deleted.",
  });
}
