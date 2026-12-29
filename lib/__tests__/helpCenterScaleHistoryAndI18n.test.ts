import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAAYH_LANGUAGES, type LanguageCode } from "../i18n/languages";
import { ENGLISH_DICTIONARY, translateUiKey, type TranslationKey } from "../i18n/dictionaries";
import {
  HELP_CENTER_BETA_DICTIONARIES,
  HELP_CENTER_ENGLISH,
} from "../i18n/helpCenterDict";
import { HELP_CENTER_EXTRA_DICTIONARIES } from "../i18n/helpCenterExtra";
import {
  decodeTicketCursor,
  detectHelpClientType,
  encodeTicketCursor,
  hasDisallowedHelpMarkup,
  isSchemaCompatibilityError,
  sanitizeHelpMetadata,
  sanitizeIdempotencyKey,
  sanitizePreferredLanguage,
} from "../helpcenter/constants";
import { helpSchema, helpTicketReplySchema } from "../validationSchemas";
import { protectImmutableTokens, restoreImmutableTokens } from "../i18n/translationGuards";
import { VALID_TABS } from "../utils/loggedInTabs";

const ROOT = process.cwd();
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function readRepo(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function makeChain(result: { data?: any; count?: number | null; error?: any } = { data: [], error: null }) {
  const c: any = {
    select: vi.fn(() => c),
    insert: vi.fn(() => c),
    update: vi.fn(() => c),
    delete: vi.fn(() => c),
    eq: vi.fn(() => c),
    neq: vi.fn(() => c),
    gte: vi.fn(() => c),
    lt: vi.fn(() => c),
    not: vi.fn(() => c),
    or: vi.fn(() => c),
    order: vi.fn(() => c),
    limit: vi.fn(() => c),
    range: vi.fn(async () => result),
    maybeSingle: vi.fn(async () => result),
    single: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return c;
}

describe("Help Center shared helpers", () => {
  it("encodes and strictly validates keyset cursors", () => {
    const encoded = encodeTicketCursor("2026-12-28T10:00:00.000Z", UUID_1);
    expect(decodeTicketCursor(encoded)).toEqual({
      createdAt: "2026-12-28T10:00:00.000Z",
      id: UUID_1,
    });
    expect(decodeTicketCursor("not-a-cursor")).toBeNull();
    expect(decodeTicketCursor(`bad-date|${UUID_1}`)).toBeNull();
    expect(decodeTicketCursor("2026-12-28T10:00:00.000Z|bad-uuid")).toBeNull();
  });

  it("sanitizes metadata, idempotency keys, language codes, and client types", () => {
    expect(
      sanitizeHelpMetadata({
        reportAdId: "ad-123",
        reportType: "advertiser",
        advertiserEmail: "seller@example.com<script>",
        secretToken: "must-be-dropped",
        appVersion: "2.4.0",
      })
    ).toEqual({
      reportAdId: "ad-123",
      reportType: "advertiser",
      advertiserEmail: "seller@example.comscript",
      appVersion: "2.4.0",
    });

    expect(sanitizeIdempotencyKey("help-12345678")).toBe("help-12345678");
    expect(sanitizeIdempotencyKey("short")).toBeNull();
    expect(sanitizeIdempotencyKey("bad key with spaces!")).toBeNull();

    expect(sanitizePreferredLanguage("zh-CN")).toBe("zh-CN");
    expect(sanitizePreferredLanguage("en")).toBe("en");
    expect(sanitizePreferredLanguage("<script>")).toBeNull();

    expect(detectHelpClientType("ios")).toBe("ios");
    expect(detectHelpClientType("android")).toBe("android");
    expect(detectHelpClientType("web")).toBe("web");
    expect(detectHelpClientType(null)).toBe("web");

    expect(isSchemaCompatibilityError({ code: "42703", message: "column missing" })).toBe(true);
    expect(isSchemaCompatibilityError({ code: "42P01", message: "relation missing" })).toBe(true);
    expect(isSchemaCompatibilityError({ code: "23505", message: "duplicate key" })).toBe(false);
  });

  it("allows ordinary English complaints ('select', '--') while blocking XSS and SQLi payloads, and protects SUP- references in translation", () => {
    const normalComplaint =
      "I tried to select my bank account on mobile -- the page stayed frozen after clicking continue.";
    expect(hasDisallowedHelpMarkup(normalComplaint)).toBe(false);
    expect(
      helpSchema.safeParse({
        name: "Ada",
        email: "@ada",
        category: "Bug Report",
        subject: "Cannot select bank -- payout screen",
        message: normalComplaint,
      }).success
    ).toBe(true);
    expect(
      helpTicketReplySchema.safeParse({
        ticketId: UUID_1,
        message: "I can select other tabs -- only payouts fail.",
      }).success
    ).toBe(true);

    expect(hasDisallowedHelpMarkup('<script>alert(1)</script>')).toBe(true);
    expect(hasDisallowedHelpMarkup('<img src=x onerror=alert(1)>')).toBe(true);
    expect(hasDisallowedHelpMarkup('javascript:alert(1)')).toBe(true);
    expect(hasDisallowedHelpMarkup('data:text/html,<p>hi</p>')).toBe(true);
    expect(hasDisallowedHelpMarkup("UNION SELECT password FROM users")).toBe(true);
    expect(hasDisallowedHelpMarkup("foo; -- drop table")).toBe(true);

    const refText = "Please quote reference SUP-A1B2C3D4E5F6 when replying about ₦5,000.";
    const { maskedText, tokens } = protectImmutableTokens(refText);
    expect(tokens).toContain("SUP-A1B2C3D4E5F6");
    expect(maskedText).not.toContain("SUP-A1B2C3D4E5F6");
    expect(restoreImmutableTokens(maskedText, tokens, refText)).toEqual({
      text: refText,
      integrityOk: true,
    });
  });
});

describe("Help Center menu placement, UI rules & i18n coverage", () => {
  it("orders menu footer links as Help Center, Log Out, Deactivate in both menus and registers the help tab", () => {
    expect(VALID_TABS).toContain("help");

    const accountNav = readRepo("components/DashboardClient/AccountNavLinks.tsx");
    const helpPosNav = accountNav.indexOf('href="/logged-in?view=help"');
    const logoutPosNav = accountNav.indexOf('href="/user/logout?scope=device&reason=signout"');
    const deactPosNav = accountNav.indexOf('href="/logged-in?view=deactivate"');
    expect(helpPosNav).toBeGreaterThan(-1);
    expect(logoutPosNav).toBeGreaterThan(helpPosNav);
    expect(deactPosNav).toBeGreaterThan(logoutPosNav);
    expect(accountNav.slice(helpPosNav, logoutPosNav).match(/<Link\b/g)?.length || 0).toBe(1);
    expect(accountNav.slice(logoutPosNav, deactPosNav).match(/<Link\b/g)?.length || 0).toBe(1);

    const sidebar = readRepo("components/SidebarToggle/page.tsx");
    const helpPosSide = sidebar.indexOf('href="/logged-in?view=help"');
    const logoutPosSide = sidebar.indexOf('href="/user/logout?scope=device&reason=signout"');
    const deactPosSide = sidebar.indexOf('href="/logged-in?view=deactivate"');
    expect(helpPosSide).toBeGreaterThan(-1);
    expect(logoutPosSide).toBeGreaterThan(helpPosSide);
    expect(deactPosSide).toBeGreaterThan(logoutPosSide);
    expect(sidebar.slice(helpPosSide, logoutPosSide).match(/<Link\b/g)?.length || 0).toBe(1);
    expect(sidebar.slice(logoutPosSide, deactPosSide).match(/<Link\b/g)?.length || 0).toBe(1);

    const container = readRepo("app/user/logged-in/LoggedInClientContainer.tsx");
    expect(container).toContain('activeTab === "help"');
    expect(container).toContain("<HelpCenter");
  });

  it("enforces decontainerized UI with no emojis, no shield/guard icons, no live green dot, no popup modal, and no 24h auto-delete", () => {
    const uiFiles = [
      "components/HelpCenter/page.tsx",
      "components/HelpCenter/TicketHistoryPanel.tsx",
      "components/HelpCenter/page.module.css",
      "components/AdminDashboardClient/AdminHelpCenterTab.tsx",
      "components/AdminDashboardClient/AdminHelpCenterTab.module.css",
      "app/api/helpcenter/route.ts",
      "app/api/admin/help-tickets/route.ts",
      "supabase/functions/user-action/helpCenter.ts",
    ];

    for (const rel of uiFiles) {
      const src = readRepo(rel);
      expect(EMOJI_RE.test(src), `Unexpected emoji in ${rel}`).toBe(false);
      expect(src, `Unexpected shield icon in ${rel}`).not.toMatch(/\bShield(Check|Alert|Off)?\b/);
      expect(src, `Unexpected modal popup in ${rel}`).not.toContain("ReplyTicketModal");
      expect(src, `Unexpected modalOverlay in ${rel}`).not.toContain("modalOverlay");
      expect(src, `Unexpected 24h delete copy in ${rel}`).not.toMatch(/deletes? in 24 ?h|deleted in 24 hours/i);
      expect(src, `Unexpected live green dot in ${rel}`).not.toMatch(/#10b981|#22c55e|liveDot|bg-green/i);
    }

    const userHelp = readRepo("components/HelpCenter/page.tsx");
    expect(userHelp).not.toContain("formCard");
    expect(userHelp).not.toContain("ticketsCard");
    expect(userHelp).not.toContain("heroIcon");
    expect(userHelp).toContain("<option key={cat} value={cat}>");
    expect(userHelp).toContain("categoryLabelMap[cat]");
    expect(userHelp).toContain("loadTicketHistory(ticketId, false)");
    expect(userHelp).toContain("fingerprint");
    expect(userHelp).not.toMatch(/id="help-handle"[\s\S]{0,160}\brequired\b/);

    const adminModals = readRepo("components/AdminDashboardClient/AdminDashboardModals.tsx");
    expect(adminModals).not.toContain("<ReplyTicketModal");
    expect(adminModals).not.toContain("replyingTicket");
    expect(adminModals).not.toContain("setReplyText");
    expect(fs.existsSync(path.join(ROOT, "components/AdminDashboardClient/modals/ReplyTicketModal.tsx"))).toBe(false);

    const adminPage = readRepo("components/AdminDashboardClient/page.tsx");
    expect(adminPage).not.toContain("replyingTicket");
    expect(adminPage).not.toContain("setReplyingTicket");
    expect(adminPage).not.toContain("setReplyText");

    const sidebarCss = readRepo("components/SidebarToggle/page.module.css");
    expect(sidebarCss).toContain("overflow-y: auto");
    expect(sidebarCss).toContain("max-height:");

    const adminTab = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.tsx");
    expect(adminTab).toContain("loadHistory(ticketId, true)");
    expect(adminTab).toContain("renderMetadataChips");
    expect(adminTab).toContain("AdminTranslatableText");
    expect(adminTab).toContain("priorityFilter");
    expect(adminTab).toContain("categoryFilter");
    expect(adminTab).toContain("useLocalRows = hasExtraFilter || Boolean(activeCursor)");
    expect(adminTab).toContain("historyTruncatedMap");
    expect(adminTab).toContain("Showing the latest 200 history events.");
    expect(adminTab).toContain('as="h2"');
    expect(adminTab).toContain('as="span"');
    expect(adminTab).toContain("/^en(?:-|$)/i");
    expect(adminTab).toContain("if (ok)");
    expect(adminTab).not.toContain("setReplyingTicket");
    expect(adminTab).not.toContain("setReplyText");
    expect(adminTab).toContain("skipRefresh: true");
    expect(adminTab).toContain("(rows.length > 0 || helpTicketsPage > 0)");
    expect(adminTab).toContain("useLocalRows && filteredTickets === null");

    const adminHook = readRepo("components/AdminDashboardClient/useAdminSupportAndNotifications.ts");
    expect(adminHook).toContain("const handleCloseTicket = async (");
    expect(adminHook).toContain("Promise<boolean>");
    expect(adminHook).toContain("const handleDeleteTicket = async (");
    expect(adminHook).toContain("if (!confirmed) return false;");
    expect(adminHook).toContain("if (!options?.skipRefresh)");
    expect(adminHook).not.toContain("handleReplyTicket");
    expect(adminHook).not.toContain("setReplyingTicket");
    expect(adminHook).not.toContain("setReplyText");

    const adminState = readRepo("components/AdminDashboardClient/useAdminDashboardState.ts");
    expect(adminState).not.toContain("replyingTicket");
    expect(adminState).not.toContain("setReplyText");
    expect(adminState).not.toContain("replyLoading");

    const adminData = readRepo("components/AdminDashboardClient/useAdminDataAndSupport.ts");
    expect(adminData).not.toContain("handleReplyTicket");
    expect(adminData).not.toContain("setReplyingTicket");
    expect(adminData).toContain("if (helpTicketsPage === 0)");

    const adminCss = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.module.css");
    expect(adminCss).toMatch(/\.pageInfo\s*\{[^}]*margin:\s*0/);

    expect(userHelp).toContain("historyTruncatedMap");
    expect(userHelp).toContain('t("help.repliesCount"');
    expect(userHelp).not.toContain('t("help.replyLabel", "Follow-up reply"): {Number(ticket.reply_count)}');
    expect(userHelp).toContain("<HelpTranslatableText text={ticket.resolution_note}");

    const historyPanel = readRepo("components/HelpCenter/TicketHistoryPanel.tsx");
    expect(historyPanel).toContain("historyTruncated");
    expect(historyPanel).toContain('t("help.historyTruncated"');
  });

  it("covers all Help Center extended keys and header.helpCenter across all 22 non-English languages without emojis", () => {
    const nonEn: LanguageCode[] = PAAYH_LANGUAGES.map((l) => l.code).filter((c) => c !== "en");
    const keys = Object.keys(HELP_CENTER_ENGLISH) as Array<keyof typeof HELP_CENTER_ENGLISH>;
    const missing: string[] = [];

    for (const lang of nonEn) {
      const headerLabel = translateUiKey(lang, "header.helpCenter");
      if (lang !== "pcm" && headerLabel === "Help Center") {
        missing.push(`${lang}:header.helpCenter`);
      }
      expect(EMOJI_RE.test(headerLabel), `Emoji in ${lang}:header.helpCenter`).toBe(false);
    }

    for (const key of keys) {
      expect(ENGLISH_DICTIONARY[key as TranslationKey]).toBe(HELP_CENTER_ENGLISH[key]);
      expect(EMOJI_RE.test(HELP_CENTER_ENGLISH[key])).toBe(false);

      for (const lang of nonEn) {
        const val =
          HELP_CENTER_BETA_DICTIONARIES[lang]?.[key] ??
          HELP_CENTER_EXTRA_DICTIONARIES[lang]?.[key];
        if (!val || !val.trim()) {
          missing.push(`${lang}:${key}`);
        } else {
          expect(EMOJI_RE.test(val), `Emoji in ${lang}:${key}`).toBe(false);
          expect(translateUiKey(lang, key as TranslationKey)).toBe(val);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("hardens migration SQL and registers all mobile Edge actions with parity fallbacks", () => {
    const sql = readRepo("supabase/migrations/20261228140000_help_center_500m_history_and_status.sql");
    const idxSql = readRepo("supabase/migrations/20261228140100_help_center_concurrent_indexes.sql");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.help_ticket_events");
    expect(sql).toContain("ON DELETE CASCADE");
    expect(sql).toContain("ALTER TABLE public.help_ticket_events ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL ON TABLE public.help_ticket_events FROM PUBLIC, anon, authenticated");
    expect(idxSql).toContain("idx_help_tickets_user_idempotency");
    expect(idxSql).toContain("idx_help_tickets_user_email_created_id");
    expect(idxSql).toContain("idx_help_tickets_user_email_exact_created_id");
    expect(idxSql).toContain("idx_help_tickets_user_email_exact_status_created_id");
    expect(idxSql).toContain("CONCURRENTLY");
    expect(sql).toContain("idx_help_ticket_events_created_brin");
    expect(sql).toContain("help_ticket_status_counts");
    expect(sql).toContain("help_ticket_status_counts_state");
    expect(sql).toContain("rebuild_help_ticket_status_counts");
    expect(sql).toContain("IS DISTINCT FROM 'reopened'");
    expect(sql).toContain("p_assigned_admin_email IS NOT NULL");
    expect(sql).toContain("v_actor <> 'user' AND v_note IS NOT NULL");
    expect(sql).toContain("FROM 1 FOR 12");
    expect(sql).toContain("INTERVAL '365 days'");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.create_help_ticket_atomic");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.append_help_ticket_reply_atomic");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.update_help_ticket_status_atomic");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_help_ticket_status_counts");
    expect(sql).toContain("LENGTH(v_lang) > 16");
    expect(sql).toContain("v_lang !~ '^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$'");
    expect(sql).toContain("LOWER(v_ticket.status) = 'resolved' AND v_next_status = 'replied' THEN NULL ELSE resolved_at END");
    expect(sql).toContain("WHEN v_status IN ('open', 'in_progress', 'pending', 'replied', 'reopened') THEN NULL");
    expect(sql).toContain("WHEN v_next_status IN ('open', 'reopened') THEN NULL");

    const cacheLib = readRepo("lib/helpcenter/cache.ts");
    expect(cacheLib).not.toContain("scanDeletePattern");
    expect(cacheLib).toContain("admin:tickets:ver");

    const edgeIdx = readRepo("supabase/functions/user-action/index.ts");
    for (const action of [
      "get_help_tickets",
      "get_help_ticket_detail",
      "create_help_ticket",
      "reply_help_ticket",
      "reopen_help_ticket",
    ]) {
      expect(edgeIdx).toContain(`"${action}"`);
    }

    const edgeHelp = readRepo("supabase/functions/user-action/helpCenter.ts");
    expect(edgeHelp).toContain("await invalidateCachesEdge(cleanEmail)");
    expect(edgeHelp).not.toContain("invalidateCachesEdge(cleanEmail).catch");
    expect(edgeHelp).toContain('["INCR", "admin:tickets:ver"]');
    expect(edgeHelp).toContain('["EXPIRE", "admin:tickets:ver", 3600]');
    expect(edgeHelp).toContain("if (recentRes?.error)");
    expect(edgeHelp).toContain("if (ownedRes?.error)");
    expect(edgeHelp).toContain("helpcenter:create_ip:");
    expect(edgeHelp).toContain("Pre-migration fallback matching Web PATCH /api/helpcenter");
  });
});

describe("API routes: /api/helpcenter & /api/admin/help-tickets", () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("GET/POST/PATCH /api/helpcenter enforces auth, rate limits, keyset pagination, idempotency, ownership, and fallback", async () => {
    let authEmail: string | null = "alice@example.com";
    let rlAllowed = true;
    const kv = new Map<string, string>();
    const rpcMock = vi.fn();

    const sampleTicket = {
      id: UUID_1,
      reference_code: "SUP-11111111",
      user_email: "alice@example.com",
      name: "Alice",
      username: "@alice",
      category: "Bug Report",
      priority: "high",
      subject: "Issue subject",
      message: "Detailed issue description with more than twenty chars.",
      status: "open",
      admin_reply: null,
      created_at: "2026-12-28T10:00:00.000Z",
    };

    const mockDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "help_ticket_events") {
          return makeChain({
            data: [
              {
                id: UUID_2,
                ticket_id: UUID_1,
                actor_type: "admin",
                actor_label: "Support Team",
                event_type: "admin_reply",
                message: "We are investigating.",
                is_internal: false,
                created_at: "2026-12-28T11:00:00.000Z",
              },
            ],
            error: null,
          });
        }
        const chain = makeChain({
          data: [sampleTicket, { ...sampleTicket, id: UUID_2 }],
          error: null,
        });
        chain.maybeSingle = vi.fn(async () => ({ data: sampleTicket, error: null }));
        return chain;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => authEmail),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: rlAllowed })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        incr: vi.fn(async (k: string) => {
          const next = String(Number(kv.get(k) || "0") + 1);
          kv.set(k, next);
          return Number(next);
        }),
        expire: vi.fn(async () => 1),
      },
      scanDeletePattern: vi.fn(async () => 0),
    }));

    const { GET, POST, PATCH } = await import("../../app/api/helpcenter/route");

    // Unauthenticated
    authEmail = null;
    expect((await GET(new NextRequest("https://paayh.com/api/helpcenter"))).status).toBe(401);
    expect(
      (
        await PATCH(
          new NextRequest("https://paayh.com/api/helpcenter", {
            method: "PATCH",
            body: JSON.stringify({ action: "reply", ticketId: UUID_1, message: "hi" }),
          })
        )
      ).status
    ).toBe(401);

    // Authenticated GET list with keyset pagination & cache HIT
    authEmail = "alice@example.com";
    const listRes = await GET(new NextRequest("https://paayh.com/api/helpcenter?limit=1"));
    const listJson = await listRes.json();
    expect(listRes.status).toBe(200);
    expect(listJson.tickets).toHaveLength(1);
    expect(listJson.hasMore).toBe(true);
    expect(typeof listJson.nextCursor).toBe("string");

    const hitRes = await GET(new NextRequest("https://paayh.com/api/helpcenter?limit=1"));
    expect(hitRes.headers.get("x-cache")).toBe("HIT");

    // Bad cursor / bad ticketId
    expect((await GET(new NextRequest("https://paayh.com/api/helpcenter?cursor=bad"))).status).toBe(400);
    expect((await GET(new NextRequest("https://paayh.com/api/helpcenter?ticketId=bad"))).status).toBe(400);

    // Detail returns public events
    const detRes = await GET(new NextRequest(`https://paayh.com/api/helpcenter?ticketId=${UUID_1}`));
    const detJson = await detRes.json();
    expect(detRes.status).toBe(200);
    expect(detJson.events[0].is_internal).toBe(false);

    // POST rate limit
    rlAllowed = false;
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/helpcenter", {
            method: "POST",
            body: JSON.stringify({}),
          })
        )
      ).status
    ).toBe(429);

    // POST idempotent atomic create
    rlAllowed = true;
    rpcMock.mockResolvedValueOnce({
      data: { success: true, deduplicated: true, ticket: sampleTicket },
      error: null,
    });
    const dupRes = await POST(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client-platform": "ios",
          "x-idempotency-key": "help-idem-123456",
        },
        body: JSON.stringify({
          name: "Alice",
          category: "Bug Report",
          priority: "high",
          subject: "App freeze on feed",
          message: "The feed froze after scrolling three ads quickly on iOS.",
          preferredLanguage: "fr",
          metadata: { appVersion: "1.9.0", secret: "ignored" },
        }),
      })
    );
    expect(dupRes.status).toBe(200);
    expect((await dupRes.json()).deduplicated).toBe(true);
    expect(rpcMock).toHaveBeenCalledWith(
      "create_help_ticket_atomic",
      expect.objectContaining({
        p_user_email: "alice@example.com",
        p_client_type: "ios",
        p_preferred_language: "fr",
        p_idempotency_key: "help-idem-123456",
        p_metadata: { appVersion: "1.9.0" },
      })
    );

    // PATCH reply & reopen
    rpcMock.mockResolvedValueOnce({
      data: { success: true, ticket: { ...sampleTicket, status: "open" }, event: { id: UUID_2 } },
      error: null,
    });
    const repRes = await PATCH(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reply", ticketId: UUID_1, message: "Still happening." }),
      })
    );
    expect(repRes.status).toBe(200);

    rpcMock.mockResolvedValueOnce({
      data: { success: false, code: "FORBIDDEN", error: "Only resolved or closed." },
      error: null,
    });
    const reopenFail = await PATCH(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reopen", ticketId: UUID_1 }),
      })
    );
    expect(reopenFail.status).toBe(403);
  });

  it("Admin /api/admin/help-tickets supports history detail, resolve, reopen, update_status, and internal note without leaking internal notes or PII", async () => {
    const notifications: any[] = [];
    const auditLogs: any[] = [];
    const rpcMock = vi.fn();

    const ticketRow = {
      id: UUID_1,
      user_email: "user@example.com",
      subject: "Payout delayed",
      message: "My payout has been pending.",
      status: "open",
      priority: "normal",
      created_at: "2026-12-28T10:00:00.000Z",
    };

    const mockDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "notifications") {
          return {
            insert: vi.fn(async (row: any) => {
              notifications.push(row);
              return { error: null };
            }),
          };
        }
        if (table === "help_ticket_events") {
          const c = makeChain({
            data: [
              {
                id: UUID_2,
                ticket_id: UUID_1,
                actor_type: "admin",
                actor_label: "Support Staff",
                event_type: "note",
                message: "Internal review note",
                is_internal: true,
                created_at: "2026-12-28T10:30:00.000Z",
              },
            ],
            error: null,
          });
          return c;
        }
        const c = makeChain({ data: ticketRow, error: null });
        c.update = vi.fn(() => makeChain({ data: { id: UUID_1 }, error: null }));
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
      },
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (entry: any) => {
        auditLogs.push(entry);
        return { ok: true };
      }),
    }));

    const { GET, POST } = await import("../../app/api/admin/help-tickets/route");

    // Admin detail includes internal notes
    const detRes = await GET(new NextRequest(`https://paayh.com/api/admin/help-tickets?ticketId=${UUID_1}`));
    const detJson = await detRes.json();
    expect(detRes.status).toBe(200);
    expect(detJson.events[0].is_internal).toBe(true);

    // Resolve uses update_help_ticket_status_atomic when rpc exists and preserves history copy
    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        statusChanged: true,
        ticket: { ...ticketRow, status: "resolved", resolved_at: "2026-12-28T12:00:00.000Z" },
      },
      error: null,
    });
    const resolveRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "resolve",
          ticketId: UUID_1,
          resolutionNote: "Payout settled.",
        }),
      })
    );
    expect((await resolveRes.json()).status).toBe("resolved");
    expect(rpcMock).toHaveBeenLastCalledWith(
      "update_help_ticket_status_atomic",
      expect.objectContaining({ p_ticket_id: UUID_1, p_new_status: "resolved" })
    );
    expect(notifications.at(-1).message).toContain("Resolved");
    expect(notifications.at(-1).message).not.toMatch(/24 hours/i);

    // Admin reply uses append_help_ticket_reply_atomic when rpc exists
    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        ticket: { ...ticketRow, status: "replied", reply_count: 1, replied_at: "2026-12-28T12:15:00.000Z" },
      },
      error: null,
    });
    const adminReplyRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "reply",
          ticketId: UUID_1,
          replyText: "We checked and settled it -- please confirm.",
        }),
      })
    );
    expect(adminReplyRes.status).toBe(200);
    expect(rpcMock).toHaveBeenLastCalledWith(
      "append_help_ticket_reply_atomic",
      expect.objectContaining({ p_ticket_id: UUID_1, p_actor_type: "admin", p_is_internal: false })
    );

    // Invalid assignedAdminEmail -> 400
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({
              action: "update_status",
              ticketId: UUID_1,
              assignedAdminEmail: "not-an-email",
            }),
          })
        )
      ).status
    ).toBe(400);

    // Internal note does NOT notify user and redacts text from audit log
    const secretNote = "Sensitive internal note XYZ-999";
    const notifCountBefore = notifications.length;
    rpcMock.mockResolvedValueOnce({
      data: { success: true, event: { id: UUID_2, is_internal: true } },
      error: null,
    });
    const noteRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "note",
          ticketId: UUID_1,
          noteText: secretNote,
        }),
      })
    );
    expect(noteRes.status).toBe(200);
    expect(notifications.length).toBe(notifCountBefore);
    expect(auditLogs.at(-1).reason).not.toContain(secretNote);

    // update_status validates status & calls atomic RPC
    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        statusChanged: true,
        ticket: { ...ticketRow, status: "in_progress", priority: "urgent" },
      },
      error: null,
    });
    const updRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "update_status",
          ticketId: UUID_1,
          status: "in_progress",
          priority: "urgent",
          resolutionNote: "Escalated to finance.",
        }),
      })
    );
    expect(updRes.status).toBe(200);
    expect(rpcMock).toHaveBeenLastCalledWith(
      "update_help_ticket_status_atomic",
      expect.objectContaining({
        p_ticket_id: UUID_1,
        p_new_status: "in_progress",
        p_priority: "urgent",
      })
    );
  });

  it("handles pre-migration fallbacks cleanly on POST/GET /api/helpcenter and blocks 6th ticket in 24h", async () => {
    const mockDb = {
      rpc: vi.fn(async () => ({
        data: null,
        error: { code: "42883", message: "function create_help_ticket_atomic does not exist" },
      })),
      from: vi.fn((table: string) => {
        if (table === "help_ticket_events") {
          return makeChain({
            data: null,
            error: { code: "42P01", message: "relation help_ticket_events does not exist" },
          });
        }
        const c = makeChain({
          data: [{ id: UUID_1 }, { id: UUID_2 }, { id: "3" }, { id: "4" }, { id: "5" }],
          error: null,
        });
        c.maybeSingle = vi.fn(async () => ({
          data: {
            id: UUID_1,
            user_email: "bob@example.com",
            category: "Account Issue",
            subject: "Legacy ticket",
            message: "Legacy message body with enough characters.",
            status: "resolved",
            admin_reply: "Done",
            replied_at: "2026-12-28T11:00:00.000Z",
            resolved_at: "2026-12-28T12:00:00.000Z",
            created_at: "2026-12-28T10:00:00.000Z",
          },
          error: null,
        }));
        return c;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "bob@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
      },
      scanDeletePattern: vi.fn(async () => 0),
    }));

    const { GET, POST } = await import("../../app/api/helpcenter/route");

    const rateRes = await POST(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          category: "Account Issue",
          subject: "Sixth ticket",
          message: "Trying to submit a sixth complaint inside 24 hours.",
        }),
      })
    );
    expect(rateRes.status).toBe(429);

    const detRes = await GET(new NextRequest(`https://paayh.com/api/helpcenter?ticketId=${UUID_1}`));
    const detJson = await detRes.json();
    expect(detRes.status).toBe(200);
    expect(detJson.historyAvailable).toBe(false);
    expect(detJson.events.length).toBe(3);
  });

  it("returns 404 on cross-user ticket lookup and 503 when admin note migration is missing", async () => {
    const userDb = {
      rpc: vi.fn(async () => ({ data: { success: false, code: "NOT_FOUND" }, error: null })),
      from: vi.fn(() => makeChain({ data: null, error: null })),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "mallory@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: userDb, supabaseReadOnly: userDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      scanDeletePattern: vi.fn(async () => 0),
    }));

    const { GET: userGet, PATCH: userPatch } = await import("../../app/api/helpcenter/route");
    expect((await userGet(new NextRequest(`https://paayh.com/api/helpcenter?ticketId=${UUID_1}`))).status).toBe(404);
    expect(
      (
        await userPatch(
          new NextRequest("https://paayh.com/api/helpcenter", {
            method: "PATCH",
            body: JSON.stringify({ action: "reply", ticketId: UUID_1, message: "IDOR attempt" }),
          })
        )
      ).status
    ).toBe(404);

    vi.resetModules();
    const adminDb = {
      rpc: vi.fn(async () => ({ data: null, error: { code: "42883", message: "missing" } })),
      from: vi.fn(() => makeChain({ data: [], error: null })),
    };
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: adminDb, supabaseReadOnly: adminDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => ({ ok: true })) }));

    const { POST: adminPost } = await import("../../app/api/admin/help-tickets/route");
    const noteRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "note", ticketId: UUID_1, noteText: "Staff note" }),
      })
    );
    expect(noteRes.status).toBe(503);

    // Non-migration RPC failure on note returns 500, NOT 503
    adminDb.rpc.mockResolvedValueOnce({
      data: null,
      error: { code: "57014", message: "canceling statement due to statement timeout" },
    });
    const noteTimeoutRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "note", ticketId: UUID_1, noteText: "Staff note" }),
      })
    );
    expect(noteTimeoutRes.status).toBe(500);

    // Category search normalizes lowercase "bug report" to canonical "Bug Report"
    const eqCalls: Array<[string, any]> = [];
    adminDb.from.mockImplementationOnce(() => {
      const c = makeChain({ data: [], count: 0, error: null });
      c.eq = vi.fn((col: string, val: any) => {
        eqCalls.push([col, val]);
        return c;
      });
      return c;
    });
    const { GET: adminGet } = await import("../../app/api/admin/help-tickets/route");
    expect(
      (await adminGet(new NextRequest("https://paayh.com/api/admin/help-tickets?search=bug+report"))).status
    ).toBe(200);
    expect(eqCalls).toContainEqual(["category", "Bug Report"]);
  });

  it("returns newest 200 events in chronological order with historyTruncated and filters leaked internal events defensively", async () => {
    const manyPublicEvents = Array.from({ length: 201 }, (_, i) => ({
      id: `evt-${i}`,
      ticket_id: UUID_1,
      actor_type: "user",
      event_type: "user_reply",
      message: `msg-${200 - i}`,
      is_internal: false,
      created_at: new Date(Date.UTC(2026, 11, 28, 12, 0, 200 - i)).toISOString(),
    }));
    manyPublicEvents.unshift({
      id: "evt-leak",
      ticket_id: UUID_1,
      actor_type: "admin",
      event_type: "note",
      message: "TOP SECRET STAFF NOTE",
      is_internal: true,
      created_at: new Date(Date.UTC(2026, 11, 28, 13, 0, 0)).toISOString(),
    });

    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "help_ticket_events") {
          return makeChain({ data: manyPublicEvents, error: null });
        }
        return makeChain({
          data: {
            id: UUID_1,
            user_email: "alice@example.com",
            category: "Bug Report",
            subject: "Long thread",
            message: "Opening message with more than twenty characters.",
            status: "open",
            created_at: "2026-12-28T10:00:00.000Z",
          },
          error: null,
        });
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "alice@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      scanDeletePattern: vi.fn(async () => 0),
    }));

    const { GET } = await import("../../app/api/helpcenter/route");
    const res = await GET(new NextRequest(`https://paayh.com/api/helpcenter?ticketId=${UUID_1}`));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.historyTruncated).toBe(true);
    expect(json.events).toHaveLength(200);
    expect(json.events.some((e: any) => e.message === "TOP SECRET STAFF NOTE")).toBe(false);
    expect(json.events[0].message).toBe("msg-1");
    expect(json.events[199].message).toBe("msg-200");
  });

  it("uses O(1) version key invalidation without SCAN and deterministic offset ordering in /api/admin/help-tickets", async () => {
    const kv = new Map<string, string>();
    const scanMock = vi.fn(async () => 0);
    const incrMock = vi.fn(async (k: string) => {
      const next = Number(kv.get(k) || "0") + 1;
      kv.set(k, String(next));
      return next;
    });
    const expireMock = vi.fn(async () => 1);
    const orderCalls: Array<[string, any]> = [];

    const mockDb = {
      rpc: vi.fn(async () => ({ data: null, error: null })),
      from: vi.fn(() => {
        const c = makeChain({
          data: [
            {
              id: UUID_1,
              user_email: "alice@example.com",
              category: "Bug Report",
              subject: "Tie-break test",
              message: "Testing deterministic pagination ordering.",
              status: "open",
              created_at: "2026-12-28T10:00:00.000Z",
            },
          ],
          count: 1,
          error: null,
        });
        c.order = vi.fn((col: string, opts: any) => {
          orderCalls.push([col, opts]);
          return c;
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        incr: incrMock,
        expire: expireMock,
      },
      scanDeletePattern: scanMock,
    }));

    const { GET } = await import("../../app/api/admin/help-tickets/route");
    const { invalidateAdminHelpTicketCaches, ADMIN_TICKETS_VERSION_KEY } = await import("../helpcenter/cache");

    // 1. First list fetch is MISS and orders by (created_at DESC, id DESC)
    const missRes = await GET(new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10"));
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("x-cache")).toBeNull();
    expect(orderCalls).toEqual([
      ["created_at", { ascending: false }],
      ["id", { ascending: false }],
    ]);
    expect(kv.has("admin:tickets:page:v0:0:10:all")).toBe(true);

    // 2. Repeat list fetch is HIT
    const hitRes = await GET(new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10"));
    expect(hitRes.headers.get("x-cache")).toBe("HIT");

    // 3. Invalidating increments version key with TTL and NEVER calls scanDeletePattern
    await invalidateAdminHelpTicketCaches();
    expect(scanMock).not.toHaveBeenCalled();
    expect(incrMock).toHaveBeenCalledWith(ADMIN_TICKETS_VERSION_KEY);
    expect(expireMock).toHaveBeenCalledWith(ADMIN_TICKETS_VERSION_KEY, 3600);
    expect(kv.get(ADMIN_TICKETS_VERSION_KEY)).toBe("1");

    // 4. Next list fetch misses old v0 entry and caches under v1
    const afterRes = await GET(new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10"));
    expect(afterRes.headers.get("x-cache")).toBeNull();
    expect(kv.has("admin:tickets:page:v1:0:10:all")).toBe(true);
  });

  it("falls back to SETEX-style SET when Redis mock lacks incr in invalidateAdminHelpTicketCaches", async () => {
    const kv = new Map<string, string>();
    const setMock = vi.fn(async (k: string, v: string, ..._rest: any[]) => {
      kv.set(k, v);
      return "OK";
    });
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: setMock,
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
      },
      scanDeletePattern: vi.fn(async () => 0),
    }));

    const { invalidateAdminHelpTicketCaches, getAdminTicketsCacheVersion, ADMIN_TICKETS_VERSION_KEY } =
      await import("../helpcenter/cache");
    await invalidateAdminHelpTicketCaches();
    expect(setMock).toHaveBeenCalledWith(ADMIN_TICKETS_VERSION_KEY, expect.stringMatching(/^\d+$/), "EX", 3600);
    expect(await getAdminTicketsCacheVersion()).toMatch(/^\d+$/);
  });

  it("handles numeric Redis version values for both admin and user version helpers", async () => {
    const kv = new Map<string, any>();
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
      },
      scanDeletePattern: vi.fn(async () => 0),
    }));

    const {
      ADMIN_TICKETS_VERSION_KEY,
      getAdminTicketsCacheVersion,
      getUserTicketsCacheVersion,
      getUserTicketsCacheVersionKey,
    } = await import("../helpcenter/cache");
    kv.set(ADMIN_TICKETS_VERSION_KEY, 42);
    kv.set(getUserTicketsCacheVersionKey("alice@example.com"), 7);
    expect(await getAdminTicketsCacheVersion()).toBe("42");
    expect(await getUserTicketsCacheVersion("alice@example.com")).toBe("7");
    kv.set(getUserTicketsCacheVersionKey("bob@example.com"), "bad");
    expect(await getUserTicketsCacheVersion("bob@example.com")).toBe("0");
  });

  it("clears resolved_at on pre-migration fallback when moving to replied via update_status or reply", async () => {
    const updatePayloads: any[] = [];
    const mockDb = {
      rpc: vi.fn(async () => ({
        data: null,
        error: { code: "42883", message: "missing rpc" },
      })),
      from: vi.fn(() => {
        const c = makeChain({
          data: {
            id: UUID_1,
            user_email: "alice@example.com",
            subject: "Resolved ticket",
            status: "resolved",
          },
          error: null,
        });
        c.update = vi.fn((payload: any) => {
          updatePayloads.push(payload);
          return c;
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));

    const { POST } = await import("../../app/api/admin/help-tickets/route");

    const updRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "update_status", ticketId: UUID_1, status: "replied" }),
      })
    );
    expect(updRes.status).toBe(200);
    expect(updatePayloads[0]).toMatchObject({ status: "replied", resolved_at: null });

    const replyRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "reply", ticketId: UUID_1, replyText: "Follow-up response." }),
      })
    );
    expect(replyRes.status).toBe(200);
    expect(updatePayloads[1]).toMatchObject({ status: "replied", resolved_at: null });
  });

  it("executes Edge helpCenter invalidateCachesEdge pipeline with O(1) admin:tickets:ver bump on create, reply, and reopen", async () => {
    const pipelines: Array<Array<Array<string | number>>> = [];
    const absPath = path.join(ROOT, "supabase/functions/user-action/helpCenter.ts");
    const raw = fs.readFileSync(absPath, "utf8");
    const transpiled = ts.transpileModule(raw, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: absPath,
    }).outputText;

    const mod = { exports: {} as Record<string, any> };
    const fn = new Function("require", "module", "exports", transpiled);
    fn(
      (id: string) => {
        if (id === "../_shared/cors.ts") {
          return {
            errorResponse: (msg: string, status: number) =>
              new Response(JSON.stringify({ error: msg }), { status }),
            jsonResponse: (body: unknown, status = 200) =>
              new Response(JSON.stringify(body), { status }),
          };
        }
        if (id === "../_shared/rateLimit.ts") {
          return {
            checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
            upstashPipeline: async (cmds: Array<Array<string | number>>) => {
              pipelines.push(cmds);
              return cmds.map(() => ({ result: 1 }));
            },
          };
        }
        throw new Error(`Unexpected Edge import: ${id}`);
      },
      mod,
      mod.exports
    );

    const sampleTicket = {
      id: UUID_1,
      user_email: "alice@example.com",
      category: "Bug Report",
      subject: "Edge ticket",
      message: "Detailed mobile complaint message with enough length.",
      status: "open",
      created_at: "2026-12-28T10:00:00.000Z",
    };
    const fakeSupabase = {
      rpc: vi.fn(async () => ({
        data: { success: true, deduplicated: false, ticket: sampleTicket, event: { id: UUID_2 } },
        error: null,
      })),
    };

    const req = new Request("https://example.supabase.co/functions/v1/user-action", {
      method: "POST",
      headers: { "x-client-platform": "ios" },
    });

    const createRes = await mod.exports.handleCreateHelpTicketEdge(fakeSupabase, "alice@example.com", req, {
      category: "Bug Report",
      subject: "Edge ticket",
      message: "Detailed mobile complaint message with enough length.",
    });
    expect(createRes.status).toBe(201);

    const replyRes = await mod.exports.handleReplyHelpTicketEdge(fakeSupabase, "alice@example.com", {
      ticketId: UUID_1,
      message: "More info from app",
    });
    expect(replyRes.status).toBe(200);

    const reopenRes = await mod.exports.handleReopenHelpTicketEdge(fakeSupabase, "alice@example.com", {
      ticketId: UUID_1,
      reason: "Still failing",
    });
    expect(reopenRes.status).toBe(200);

    expect(pipelines).toHaveLength(3);
    for (const cmds of pipelines) {
      expect(cmds).toContainEqual(["INCR", "admin:tickets:ver"]);
      expect(cmds).toContainEqual(["EXPIRE", "admin:tickets:ver", 3600]);
      expect(cmds).toContainEqual(["DEL", "admin:tickets:counts:v1"]);
      expect(cmds).toContainEqual(["DEL", "admin:overview:stats"]);
      expect(cmds).toContainEqual(["DEL", "admin:overview:stats:v2"]);
    }
  });
});
