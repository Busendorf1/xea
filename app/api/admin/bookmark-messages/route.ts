import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  NO_STORE_HEADERS,
  getBookmarkMessageDetailResult,
  listBookmarkMessagesLeanResult,
  normalizeEmail,
  parseSafeInt,
} from "@/lib/admin/bookmarkMessagesQueries";
import {
  handleDeleteBookmarkMessageAction,
  handleLiftBookmarkRestrictionAction,
  handlePermBanBookmarkUserAction,
  handleSuspendBookmarkUserAction,
} from "@/lib/admin/bookmarkMessagesMutations";

export type {
  AdminBookmarkMessageItem,
  AdminBookmarkMessageLeanItem,
  BookmarkModerationNotice,
} from "@/lib/admin/bookmarkMessagesQueries";

export const dynamic = "force-dynamic";

async function archiveDeletedBookmarkRows(
  rows: Record<string, any>[],
  adminEmail?: string
): Promise<void> {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
  const batchId = await archiveRowsToRecoveryTrash({
    actionType: "admin_delete_bookmark_msg",
    sourceTable: "ad_bookmark_messages",
    rows,
    deletedBy: adminEmail ? `admin:${adminEmail}` : "admin",
    reason: "Bookmark sales message deleted by moderation",
  });
  if (!batchId) {
    throw new Error("Failed to archive deleted bookmark message rows to recovery trash");
  }
}

import { requireAdminAccess } from "@/lib/security/adminRbac";

// GET /api/admin/bookmark-messages?page=0&search=&filter=all&fresh=false
// or  /api/admin/bookmark-messages?mode=detail&id=<msgId>&adId=<adId>&fresh=false
export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const mode = searchParams.get("mode");
    const fresh = searchParams.get("fresh") === "true";
    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    if (mode === "detail") {
      const messageId = String(searchParams.get("id") || searchParams.get("messageId") || "").trim();
      const adId = String(searchParams.get("adId") || searchParams.get("ad_id") || "").trim();
      const result = await getBookmarkMessageDetailResult({ dbClient, messageId, adId, fresh });
      return NextResponse.json(result.body, { status: result.status, headers: result.headers });
    }

    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const search = (searchParams.get("search") || "").trim();
    const filter = searchParams.get("filter") === "restricted" ? "restricted" : "all";
    const result = await listBookmarkMessagesLeanResult({ dbClient, page, search, filter, fresh });
    return NextResponse.json(result.body, { status: result.status, headers: result.headers });
  } catch (e) {
    console.error("❌ Exception in GET /api/admin/bookmark-messages:", e);
    return NextResponse.json(
      { error: "Failed to fetch bookmark messages" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

// POST /api/admin/bookmark-messages
export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "reports:manage");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "").trim();
    const adminEmail = normalizeEmail(admin.email);
    const nowIso = new Date().toISOString();

    const archiveForAdmin = (rows: Record<string, any>[]) =>
      archiveDeletedBookmarkRows(rows, adminEmail);

    if (action === "delete_message") {
      const result = await handleDeleteBookmarkMessageAction({
        body,
        adminEmail,
        nowIso,
        req,
        archiveRows: archiveForAdmin,
      });
      return NextResponse.json(result.body, { status: result.status, headers: result.headers });
    }

    if (action === "suspend_bookmark_user") {
      const result = await handleSuspendBookmarkUserAction({
        body,
        adminEmail,
        nowIso,
        req,
        archiveRows: archiveForAdmin,
      });
      return NextResponse.json(result.body, { status: result.status, headers: result.headers });
    }

    if (action === "perm_ban_bookmark_user") {
      const result = await handlePermBanBookmarkUserAction({
        body,
        adminEmail,
        nowIso,
        req,
        archiveRows: archiveForAdmin,
      });
      return NextResponse.json(result.body, { status: result.status, headers: result.headers });
    }

    if (action === "lift_bookmark_restriction") {
      const result = await handleLiftBookmarkRestrictionAction({
        body,
        adminEmail,
        req,
      });
      return NextResponse.json(result.body, { status: result.status, headers: result.headers });
    }

    return NextResponse.json(
      { error: "Invalid action" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (e) {
    console.error("❌ Exception in POST /api/admin/bookmark-messages:", e);
    return NextResponse.json(
      { error: "Failed to process bookmark moderation action" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
