import supabaseAdmin from "./dbAdmin";

export interface PurgedStorageObjectRef {
  bucket: string;
  path: string;
}

const BUCKET_ALIAS_MAP: Record<string, string> = {
  adds: "ad-media",
  avatars: "dp",
};

export function normalizeStorageBucketName(bucketName: string): string {
  const clean = String(bucketName || "").trim().toLowerCase();
  return BUCKET_ALIAS_MAP[clean] || bucketName.trim();
}

/**
 * Extracts storage object paths from a comma-separated or single URL string
 * matching a specific Supabase storage bucket name (or CDN proxy path).
 */
export function extractStoragePaths(
  mediaUrls: string | string[] | null | undefined,
  bucketName: string
): string[] {
  if (!mediaUrls) return [];
  const normalizedBucket = normalizeStorageBucketName(bucketName);
  const urls = Array.isArray(mediaUrls) ? mediaUrls : String(mediaUrls).split(",");
  const paths: string[] = [];

  urls.forEach((url) => {
    if (typeof url !== "string") return;
    const trimmed = url.trim();
    const marker = `/${normalizedBucket}/`;
    if (trimmed.includes(marker)) {
      const pathWithQuery = trimmed.split(marker).slice(1).join(marker);
      const cleanPath = pathWithQuery.split("?")[0];
      if (cleanPath) paths.push(decodeURIComponent(cleanPath));
    }
  });

  return Array.from(new Set(paths));
}

/**
 * Safely removes media files from a Supabase storage bucket and returns
 * the removed `{ bucket, path }` list so callers can record 30-day rollback refs.
 * Because Object Versioning is ENABLED on `ad-media`, `news`, and `dp`, `.remove()`
 * writes a delete marker while preserving prior versions for 30 days.
 */
export async function purgeStorageMedia(
  mediaUrls: string | string[] | null | undefined,
  bucketName: string
): Promise<PurgedStorageObjectRef[]> {
  try {
    const targetBucket = normalizeStorageBucketName(bucketName);
    const paths = extractStoragePaths(mediaUrls, targetBucket);
    if (paths.length === 0) return [];

    const { error } = await supabaseAdmin.storage.from(targetBucket).remove(paths);
    if (error) {
      console.warn(`⚠️ Failed to remove files from ${targetBucket}:`, error.message);
      return [];
    }

    console.log(`🗑️ Successfully purged ${paths.length} file(s) from ${targetBucket} bucket:`, paths);
    return paths.map((p) => ({ bucket: targetBucket, path: p }));
  } catch (err: any) {
    console.warn(`⚠️ Error purging storage media from ${bucketName}:`, err?.message || err);
    return [];
  }
}
