export interface EdgePurgedStorageRef {
  bucket: string;
  path: string;
}

const AD_TABLES = new Set([
  "adds",
  "addsactive",
  "completed_ads",
  "addscompleted",
]);

function extractStoragePathsFromUrls(
  rawUrl: unknown,
  bucket: string
): EdgePurgedStorageRef[] {
  if (!rawUrl) return [];
  const parts = String(rawUrl).split(",");
  const marker = `/${bucket}/`;
  const seen = new Set<string>();
  const out: EdgePurgedStorageRef[] = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || !trimmed.includes(marker)) continue;
    const after = trimmed.split(marker).slice(1).join(marker);
    const cleanPath = decodeURIComponent(after.split("?")[0] || "").replace(/^\/+/, "");
    if (!cleanPath || seen.has(cleanPath)) continue;
    seen.add(cleanPath);
    out.push({ bucket, path: cleanPath });
  }
  return out;
}

export async function archiveRowsToRecoveryTrashEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    actionType: string;
    sourceTable: string;
    rows: Record<string, unknown>[];
    batchId?: string;
    deletedBy?: string | null;
    reason?: string | null;
    relatedRowsBySourceId?: Record<
      string,
      Array<{ table: string; rows: Record<string, unknown>[] }>
    >;
  },
): Promise<string | null> {
  try {
    if (!supabase || typeof supabase.from !== "function") return null;
    const rows = Array.isArray(params.rows) ? params.rows.filter(Boolean) : [];
    if (rows.length === 0) return null;

    const batchId = params.batchId || crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const records = rows.map((row) => {
      const sourceId = String(
        row.id ?? row.ad_id ?? row.email ?? row.user_email ?? crypto.randomUUID(),
      ).trim();
      const userEmailRaw = row.user_email ?? row.email ?? row.advertiser_email ?? null;
      const userEmail = userEmailRaw ? String(userEmailRaw).trim().toLowerCase() : null;
      const titleRaw =
        row.title ?? row.ad_content ?? row.content ?? userEmail ?? `${params.sourceTable}:${sourceId}`;
      const title = String(titleRaw || "").replace(/\s+/g, " ").trim().slice(0, 140);

      const storageObjects = AD_TABLES.has(params.sourceTable)
        ? [
            ...extractStoragePathsFromUrls(row.ad_media, "ad-media"),
            ...extractStoragePathsFromUrls(row.ad_media_url, "ad-media"),
          ]
        : params.sourceTable === "news" || params.sourceTable === "newsactive"
        ? extractStoragePathsFromUrls(row.image_url, "news")
        : [];

      return {
        batch_id: batchId,
        action_type: params.actionType,
        source_table: params.sourceTable,
        source_id: sourceId,
        user_email: userEmail,
        title,
        row_data: row,
        related_rows: params.relatedRowsBySourceId?.[sourceId] || [],
        storage_objects: storageObjects,
        restore_mode: "insert",
        deleted_by: params.deletedBy || null,
        reason: params.reason || null,
        expires_at: expiresAt,
      };
    });

    const insertRes = await supabase.from("recovery_trash").insert(records);
    if (insertRes && typeof insertRes === "object" && insertRes.error) {
      return null;
    }
    return batchId;
  } catch {
    // Non-fatal safeguard
    return null;
  }
}
