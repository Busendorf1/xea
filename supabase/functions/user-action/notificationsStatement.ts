import { jsonResponse } from "../_shared/cors.ts";
import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";

function maskAccountNumberEdge(rawAcct: string, explicitLast4?: unknown): string {
  const last4FromMeta =
    typeof explicitLast4 === "string" || typeof explicitLast4 === "number"
      ? String(explicitLast4).replace(/\D/g, "").slice(-4)
      : "";
  const digits = String(rawAcct || "").replace(/\D/g, "");
  const last4 = last4FromMeta || digits.slice(-4);
  if (!last4) return "****";
  return `******${last4}`;
}

export async function fetchUnreadNotificationsCount(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<number> {
  try {
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const [{ count: unreadNotifCount }, { data: announcements }, { data: readAnn }, { data: viewer }] =
      await Promise.all([
        supabase
          .from("notifications")
          .select("id", { count: "exact", head: true })
          .eq("user_email", cleanEmail)
          .eq("read", false)
          .gte("created_at", fifteenDaysAgo),
        supabase
          .from("global_announcements")
          .select("id, target, created_at")
          .gte("created_at", fifteenDaysAgo)
          .order("created_at", { ascending: false })
          .limit(30),
        supabase
          .from("read_announcements")
          .select("announcement_id")
          .eq("user_email", cleanEmail)
          .limit(200),
        supabase
          .from("users")
          .select("created_at, monetized")
          .eq("email", cleanEmail)
          .maybeSingle(),
      ]);

    const userSignupTime = viewer?.created_at ? new Date(String(viewer.created_at)).getTime() : 0;
    const isMonetized =
      viewer?.monetized === true ||
      ["true", "yes", "1", "t"].includes(String(viewer?.monetized || "").toLowerCase().trim());

    const readSet = new Set(
      (readAnn || []).map((r: { announcement_id: string }) => String(r.announcement_id)),
    );
    const unreadAnnouncements = (announcements || []).filter((a: Record<string, unknown>) => {
      const aTime = a?.created_at ? new Date(String(a.created_at)).getTime() : 0;
      if (userSignupTime > 0 && aTime < userSignupTime - 60_000) return false;
      const target = String(a?.target || "all").toLowerCase().trim();
      const targetOk = isMonetized ? target === "all" || target === "monetized" : target === "all";
      return targetOk && !readSet.has(String(a.id));
    }).length;

    return Number(unreadNotifCount || 0) + unreadAnnouncements;
  } catch {
    return 0;
  }
}

export async function handleGetNotifications(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const [{ data: userNotifs }, { data: announcements }, { data: readAnn }, { data: viewer }] =
    await Promise.all([
      supabase
        .from("notifications")
        .select("id, user_email, title, message, read, created_at")
        .eq("user_email", cleanEmail)
        .gte("created_at", fifteenDaysAgo)
        .order("created_at", { ascending: false })
        .limit(60),
      supabase
        .from("global_announcements")
        .select("id, title, message, target, created_at")
        .gte("created_at", fifteenDaysAgo)
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("read_announcements")
        .select("announcement_id")
        .eq("user_email", cleanEmail)
        .limit(200),
      supabase
        .from("users")
        .select("created_at, monetized")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);

  const userSignupTime = viewer?.created_at ? new Date(String(viewer.created_at)).getTime() : 0;
  const isMonetized =
    viewer?.monetized === true ||
    ["true", "yes", "1", "t"].includes(String(viewer?.monetized || "").toLowerCase().trim());

  const readSet = new Set(
    (readAnn || []).map((r: { announcement_id: string }) => String(r.announcement_id)),
  );

  const formattedPrivate = (userNotifs || []).map((n: Record<string, unknown>) => ({
    id: n.id,
    user_email: n.user_email,
    title: n.title,
    message: n.message,
    read: Boolean(n.read),
    created_at: n.created_at,
    is_global: false,
  }));

  const formattedAnnouncements = (announcements || [])
    .filter((a: Record<string, unknown>) => {
      const aTime = a?.created_at ? new Date(String(a.created_at)).getTime() : 0;
      if (userSignupTime > 0 && aTime < userSignupTime - 60_000) return false;
      const target = String(a?.target || "all").toLowerCase().trim();
      return isMonetized ? target === "all" || target === "monetized" : target === "all";
    })
    .map((a: Record<string, unknown>) => ({
      id: a.id,
      user_email: cleanEmail,
      title: a.title || "Platform Announcement",
      message: a.message || "",
      read: readSet.has(String(a.id)),
      created_at: a.created_at,
      is_global: true,
    }));

  const combined = [...formattedPrivate, ...formattedAnnouncements].sort(
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime(),
  );

  const seenIds = new Set<string>();
  const seenContentKeys = new Set<string>();
  const deduplicated: Record<string, unknown>[] = [];

  const emojiRe =
    /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu;

  for (const item of combined) {
    if (!item || !item.id) continue;
    const strId = String(item.id);
    if (seenIds.has(strId)) continue;
    seenIds.add(strId);

    const normTitle = String(item.title || "").replace(emojiRe, "").trim().toLowerCase();
    const normMsg = String(item.message || "").replace(emojiRe, "").trim().toLowerCase();
    const notifTime = item.created_at ? new Date(String(item.created_at)).getTime() : 0;
    const timeWindow = notifTime > 0 ? Math.floor(notifTime / (30 * 60 * 1000)) : 0;
    const contentKey = `${normTitle}:::${normMsg}:::${timeWindow}`;

    if (seenContentKeys.has(contentKey)) continue;
    seenContentKeys.add(contentKey);
    deduplicated.push(item);
  }

  return jsonResponse(deduplicated);
}

export async function handleMarkNotificationsRead(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const notificationId = body?.notificationId;
  const all = Boolean(body?.all);

  if (all) {
    const [, { data: viewer }] = await Promise.all([
      supabase
        .from("notifications")
        .update({ read: true })
        .eq("user_email", cleanEmail),
      supabase
        .from("users")
        .select("created_at, monetized")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);

    if (viewer?.created_at) {
      const graceIso = new Date(new Date(String(viewer.created_at)).getTime() - 60_000).toISOString();
      const isMonetized =
        viewer.monetized === true ||
        ["true", "yes", "1", "t"].includes(String(viewer.monetized || "").toLowerCase().trim());
      let annQ = supabase.from("global_announcements").select("id").gte("created_at", graceIso);
      annQ = isMonetized ? annQ.in("target", ["all", "monetized"]) : annQ.eq("target", "all");
      const { data: activeAnns } = await annQ.limit(100);
      if (Array.isArray(activeAnns) && activeAnns.length > 0) {
        await supabase
          .from("read_announcements")
          .upsert(
            activeAnns.map((a: { id: string | number }) => ({
              user_email: cleanEmail,
              announcement_id: a.id,
            })),
            { onConflict: "user_email,announcement_id" },
          );
      }
    }
  } else if (notificationId) {
    const rawId = String(notificationId).replace(/^ann_/, "").trim();
    const { data: globalRow } = await supabase
      .from("global_announcements")
      .select("id")
      .eq("id", rawId)
      .maybeSingle();

    if (globalRow?.id || String(notificationId).startsWith("ann_")) {
      await supabase
        .from("read_announcements")
        .upsert(
          [{ user_email: cleanEmail, announcement_id: rawId }],
          { onConflict: "user_email,announcement_id" },
        );
    } else {
      await supabase
        .from("notifications")
        .update({ read: true })
        .eq("id", notificationId)
        .eq("user_email", cleanEmail);
    }
  }

  return jsonResponse({ success: true });
}

export async function handleDeleteNotifications(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const notificationIds = body?.notificationIds;
  const all = Boolean(body?.all);

  if (all) {
    await supabase.from("notifications").delete().eq("user_email", cleanEmail);
    const { data: activeAnns } = await supabase
      .from("global_announcements")
      .select("id")
      .limit(50);
    if (Array.isArray(activeAnns) && activeAnns.length > 0) {
      await supabase
        .from("read_announcements")
        .upsert(
          activeAnns.map((a: { id: string | number }) => ({
            user_email: cleanEmail,
            announcement_id: a.id,
          })),
          { onConflict: "user_email,announcement_id" },
        );
    }
  } else if (Array.isArray(notificationIds) && notificationIds.length > 0) {
    const normalizedIds = notificationIds
      .map((id: unknown) => String(id || "").replace(/^ann_/, "").trim())
      .filter(Boolean);
    if (normalizedIds.length > 0) {
      await supabase
        .from("notifications")
        .delete()
        .in("id", normalizedIds)
        .eq("user_email", cleanEmail);

      const { data: matchingGlobals } = await supabase
        .from("global_announcements")
        .select("id")
        .in("id", normalizedIds.slice(0, 100))
        .limit(100);
      if (Array.isArray(matchingGlobals) && matchingGlobals.length > 0) {
        await supabase
          .from("read_announcements")
          .upsert(
            matchingGlobals.map((g: { id: string | number }) => ({
              user_email: cleanEmail,
              announcement_id: g.id,
            })),
            { onConflict: "user_email,announcement_id" },
          );
      }
    }
  }

  return jsonResponse({ success: true });
}

export async function handleGetStatement(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const [{ data: paymentsRows }, { data: withdrawalRows }] = await Promise.all([
    supabase
      .from("payments")
      .select("id, reference, amount, status, type, description, metadata, created_at")
      .eq("user_email", cleanEmail)
      .order("created_at", { ascending: false })
      .limit(200),
    supabase
      .from("withdrawals")
      .select("id, reference, amount, fee, bank_name, account_number, account_name, status, created_at")
      .eq("user_email", cleanEmail)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);

  const safePayments = (paymentsRows || []).filter(
    (r: Record<string, unknown>) => r.type !== "withdrawal",
  );

  const paymentWithdrawals = await Promise.all(
    (paymentsRows || [])
      .filter((r: Record<string, unknown>) => r.type === "withdrawal")
      .map(async (r: Record<string, unknown>) => {
        const meta = (r.metadata && typeof r.metadata === "object"
          ? { ...(r.metadata as Record<string, unknown>) }
          : {}) as Record<string, unknown>;
        const rawMetaAcct = String(
          meta.accountNumber || meta.account_number_enc || meta.account_number || "",
        ).trim();
        let plainMetaAcct = rawMetaAcct;
        if (rawMetaAcct && /^enc:v[12]:/i.test(rawMetaAcct)) {
          plainMetaAcct = (await decryptSensitiveFieldEdge(rawMetaAcct).catch(() => "")) || "";
        }
        const maskedMetaAcct = maskAccountNumberEdge(plainMetaAcct, meta.account_last4);
        const last4 = maskedMetaAcct.slice(-4);
        delete meta.accountNumber;
        delete meta.account_number;
        delete meta.account_number_enc;
        meta.account_last4 = last4;
        meta.account_number_masked = maskedMetaAcct;
        const bankLabel = String(meta.bank_name || meta.bankName || "Bank");
        return {
          ...r,
          type: "withdrawal",
          account_number: maskedMetaAcct,
          account_last4: last4,
          description: r.description || `Withdrawal to ${bankLabel} (${maskedMetaAcct})`,
          metadata: meta,
        };
      }),
  );

  const legacyWithdrawals = await Promise.all(
    (withdrawalRows || []).map(async (w: Record<string, unknown>) => {
      const rawAcct = String(w.account_number || "").trim();
      let plainAcct = rawAcct;
      if (rawAcct && /^enc:v[12]:/i.test(rawAcct)) {
        plainAcct = (await decryptSensitiveFieldEdge(rawAcct).catch(() => "")) || "";
      }
      const maskedAcct = maskAccountNumberEdge(plainAcct);
      return {
        ...w,
        type: "withdrawal",
        account_number: maskedAcct,
        account_last4: maskedAcct.slice(-4),
        description:
          w.description ||
          `Withdrawal to ${w.bank_name || "Bank"} (${maskedAcct})`,
      };
    }),
  );

  // Merge payments withdrawals AND legacy withdrawals without dropping newer rows
  const seenWdRefs = new Set<string>();
  const safeWithdrawals: Record<string, unknown>[] = [];
  for (const row of [...paymentWithdrawals, ...legacyWithdrawals]) {
    const ref = String((row as Record<string, unknown>).reference || "").trim();
    const dedupKey = ref || `id:${String((row as Record<string, unknown>).id || "")}`;
    if (seenWdRefs.has(dedupKey)) continue;
    seenWdRefs.add(dedupKey);
    safeWithdrawals.push(row as Record<string, unknown>);
  }
  safeWithdrawals.sort(
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime(),
  );

  const all = [...safePayments, ...safeWithdrawals].sort(
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime(),
  );

  return jsonResponse({
    payments: safePayments,
    withdrawals: safeWithdrawals,
    all,
  });
}
