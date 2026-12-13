import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "@/lib/services/recoveryService";
import { invalidateAllHighlights, invalidateCachedUserCampaigns } from "@/lib/utils/cache";

export const dynamic = "force-dynamic";

async function handleDeleteHighlight(req: NextRequest, explicitId?: string | null) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const { searchParams } = new URL(req.url);
    const id = explicitId || searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });
    }

    // 1. Try finding in 'news' table
    const { data: item } = await supabaseAdmin
      .from("news")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (item) {
      if (item.user_email?.toLowerCase() !== emailLower) {
        return NextResponse.json({ error: "Forbidden: You do not own this highlight" }, { status: 403 });
      }

      await archiveRowsToRecoveryTrash({
        actionType: "user_delete_highlight",
        sourceTable: "news",
        rows: [item],
        deletedBy: `user:${emailLower}`,
        reason: "Publisher deleted highlight draft",
      });

      if (item.image_url) {
        await purgeStorageMedia(item.image_url, "news", emailLower).catch(() => {});
      }

      await supabaseAdmin.from("news").delete().eq("id", id);
      await invalidateCachedUserCampaigns(emailLower);

      return NextResponse.json({ success: true, message: "Highlight deleted successfully" });
    }

    // 2. Fallback to 'newsactive' table
    const { data: activeItem } = await supabaseAdmin
      .from("newsactive")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (activeItem) {
      if (activeItem.user_email?.toLowerCase() !== emailLower) {
        return NextResponse.json({ error: "Forbidden: You do not own this highlight" }, { status: 403 });
      }

      await archiveRowsToRecoveryTrash({
        actionType: "user_delete_highlight",
        sourceTable: "newsactive",
        rows: [activeItem],
        deletedBy: `user:${emailLower}`,
        reason: "Publisher deleted active highlight",
      });

      if (activeItem.image_url) {
        await purgeStorageMedia(activeItem.image_url, "news", emailLower).catch(() => {});
      }

      await supabaseAdmin.from("newsactive").delete().eq("id", id);
      await Promise.all([
        invalidateCachedUserCampaigns(emailLower),
        invalidateAllHighlights().catch(() => {}),
      ]);

      return NextResponse.json({ success: true, message: "Highlight removed successfully" });
    }

    return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
  } catch (err: any) {
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  return handleDeleteHighlight(req);
}

export async function POST(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  let bodyId: string | null = searchParams.get("id");
  if (!bodyId) {
    try {
      const body = await req.json();
      bodyId = String(body?.id || body?.highlightId || "").trim() || null;
    } catch {}
  }
  return handleDeleteHighlight(req, bodyId);
}
