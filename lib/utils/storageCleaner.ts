import crypto from "crypto";
import supabaseAdmin from "./dbAdmin";
import { parseMediaUrls } from "./parsers";

export interface PurgedStorageObjectRef {
  bucket: string;
  path: string;
}

const BUCKET_ALIAS_MAP: Record<string, string> = {
  adds: "ad-media",
};

const ALLOWED_STORAGE_BUCKETS = new Set(["ad-media", "news", "dp", "avatars"]);

const EXTERNAL_NON_STORAGE_HOSTS = new Set([
  "cdn.auth0.com",
  "auth0.com",
  "s.gravatar.com",
  "gravatar.com",
  "ui-avatars.com",
  "lh3.googleusercontent.com",
  "googleusercontent.com",
  "avatars.githubusercontent.com",
  "api.dicebear.com",
  "avatar.vercel.sh",
]);

function isExternalProviderUrl(rawUrl: string): boolean {
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (EXTERNAL_NON_STORAGE_HOSTS.has(host)) return true;
    if (host.endsWith(".googleusercontent.com") || host.endsWith(".gravatar.com")) return true;
    return false;
  } catch {
    return true;
  }
}

const STORAGE_OWNERSHIP_TABLES: ReadonlyArray<{
  table: string;
  column: string;
  emailColumn?: string;
  buckets?: readonly string[];
}> = [
  { table: "adds", column: "ad_media", buckets: ["ad-media"] },
  { table: "addsactive", column: "ad_media", buckets: ["ad-media"] },
  { table: "completed_ads", column: "ad_media", buckets: ["ad-media"] },
  { table: "addscompleted", column: "ad_media", buckets: ["ad-media"] },
  { table: "adds", column: "custom_sponsor_logo", buckets: ["ad-media"] },
  { table: "addsactive", column: "custom_sponsor_logo", buckets: ["ad-media"] },
  { table: "completed_ads", column: "custom_sponsor_logo", buckets: ["ad-media"] },
  { table: "addscompleted", column: "custom_sponsor_logo", buckets: ["ad-media"] },
  { table: "news", column: "image_url", buckets: ["news"] },
  { table: "newsactive", column: "image_url", buckets: ["news"] },
  { table: "users", column: "profileImage", emailColumn: "email", buckets: ["dp", "avatars"] },
];

export function getOwnerSha256StoragePrefix(email: string): string {
  const clean = String(email || "").toLowerCase().trim();
  if (!clean) return "";
  return crypto.createHash("sha256").update(clean).digest("hex");
}

export function getCleanEmailStoragePrefix(email: string): string {
  return String(email || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]/g, "_");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/|_)/i;

function pathMatchesOwnerPrefix(
  storagePath: string,
  sha256Prefix: string,
  ownerUserId?: string
): boolean {
  const lowerPath = storagePath.toLowerCase();
  const basename = lowerPath.split("/").pop() || lowerPath;
  if (sha256Prefix && sha256Prefix.length === 64) {
    if (
      lowerPath.startsWith(`${sha256Prefix}/`) ||
      lowerPath.startsWith(`${sha256Prefix}_`) ||
      basename.startsWith(`${sha256Prefix}_`) ||
      new RegExp(`^\\d+_${escapeRegex(sha256Prefix)}_`).test(basename)
    ) {
      return true;
    }
  }
  if (ownerUserId && UUID_PREFIX_RE.test(lowerPath)) {
    const cleanUid = ownerUserId.toLowerCase().trim();
    if (lowerPath.startsWith(`${cleanUid}/`) || lowerPath.startsWith(`${cleanUid}_`)) {
      return true;
    }
  }
  return false;
}

function buildBucketSegmentRegex(bucket: string): RegExp {
  const escaped = escapeRegex(bucket);
  return new RegExp(
    `^(?:https?:\\/\\/[^/]+(?:\\/storage\\/v1\\/(?:object|render\\/image)\\/(?:public|sign|authenticated)|\\/cdn\\/storage|\\/storage|\\/api\\/media)?|\\/(?:storage\\/v1\\/(?:object|render\\/image)\\/(?:public|sign|authenticated)|cdn\\/storage|storage|api\\/media))?\\/${escaped}\\/(.+)$`,
    "i"
  );
}

async function isStoragePathReferencedByAnotherUser(
  storagePath: string,
  targetBucket: string,
  ownerEmailLower: string
): Promise<boolean> {
  const escapedPath = escapeLikePattern(storagePath);
  const pattern = `%/${escapedPath}%`;
  const boundaryRe = new RegExp(`/${escapeRegex(storagePath)}(?:$|[?#,'"\\]\\s])`);

  const relevantTables = STORAGE_OWNERSHIP_TABLES.filter(
    (entry) => !entry.buckets || entry.buckets.includes(targetBucket)
  );

  const checks = await Promise.all(
    relevantTables.map(async ({ table, column, emailColumn = "user_email" }) => {
      const selectCol = column === "profileImage" ? '"profileImage"' : column;
      try {
        const { data, error } = await supabaseAdmin
          .from(table)
          .select(`id, ${emailColumn}, ${selectCol}`)
          .like(column, pattern)
          .neq(emailColumn, ownerEmailLower)
          .limit(5);

        if (error) {
          console.warn(
            `⚠️ Storage ownership check failed on ${table}.${column} for ${storagePath} (failing closed):`,
            error.message
          );
          return true;
        }

        if (!Array.isArray(data) || data.length === 0) {
          return false;
        }

        return data.some((row: Record<string, any>) => {
          const rowOwner = String(row?.[emailColumn] || "").toLowerCase().trim();
          if (rowOwner === ownerEmailLower) return false;
          const rawMedia = row?.[column];
          if (rawMedia === undefined || rawMedia === null) {
            return true;
          }
          const extracted = extractStoragePaths(rawMedia, targetBucket);
          if (extracted.includes(storagePath)) return true;
          const rawStr = Array.isArray(rawMedia) ? rawMedia.join(",") : String(rawMedia || "");
          return boundaryRe.test(rawStr);
        });
      } catch (err: any) {
        console.warn(
          `⚠️ Storage ownership check exception on ${table}.${column} for ${storagePath} (failing closed):`,
          err?.message || err
        );
        return true;
      }
    })
  );

  return checks.some(Boolean);
}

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
  const bucketRe = buildBucketSegmentRegex(normalizedBucket);
  const urls = parseMediaUrls(mediaUrls);
  const paths: string[] = [];

  urls.forEach((url) => {
    if (typeof url !== "string") return;
    const trimmed = url.trim();
    if (!trimmed || isExternalProviderUrl(trimmed)) return;
    const withoutQuery = trimmed.split("?")[0].split("#")[0];
    const match = bucketRe.exec(withoutQuery);
    if (!match || !match[1]) return;
    let cleanPath = "";
    try {
      cleanPath = decodeURIComponent(match[1]).trim();
    } catch {
      return;
    }
    if (
      !cleanPath ||
      cleanPath.startsWith("/") ||
      cleanPath.includes("\\") ||
      cleanPath.includes("\0") ||
      cleanPath.split("/").some((seg) => seg === ".." || seg === ".")
    ) {
      return;
    }
    paths.push(cleanPath);
  });

  return Array.from(new Set(paths));
}

/**
 * Safely removes media files from a Supabase storage bucket and returns
 * the removed `{ bucket, path }` list so callers can record 30-day rollback refs.
 * Because Object Versioning is ENABLED on `ad-media`, `news`, and `dp`, `.remove()`
 * writes a delete marker while preserving prior versions for 30 days.
 * `"avatars"` is also supported for Mobile profile images (distinct from `"dp"`).
 *
 * When `ownerEmail` is provided (user-facing delete/cancel endpoints), each path is
 * verified before deletion: allowed if it matches the caller's sanitized email prefix
 * (`cleanEmailPrefix`) OR if no other user's row in `adds`/`addsactive`/`completed_ads`/
 * `news`/`newsactive` references that path (fail-closed on conflict or DB error).
 */
export async function purgeStorageMedia(
  mediaUrls: string | string[] | null | undefined,
  bucketName: string,
  ownerEmail?: string,
  ownerUserId?: string
): Promise<PurgedStorageObjectRef[]> {
  try {
    const targetBucket = normalizeStorageBucketName(bucketName);
    if (!ALLOWED_STORAGE_BUCKETS.has(targetBucket)) {
      console.warn(`🛡️ Blocked storage deletion for disallowed bucket: ${targetBucket}`);
      return [];
    }
    const paths = extractStoragePaths(mediaUrls, targetBucket);
    if (paths.length === 0) return [];

    let authorizedPaths = paths;
    if (ownerEmail !== undefined) {
      const ownerEmailLower = String(ownerEmail || "").toLowerCase().trim();
      if (!ownerEmailLower) {
        return [];
      }
      const ownerSha256Prefix = getOwnerSha256StoragePrefix(ownerEmailLower);
      const checked = await Promise.all(
        paths.map(async (storagePath) => {
          // Only bypass DB cross-user check on full 64-char SHA-256 hash or exact UUID prefix (never truncated email)
          if (pathMatchesOwnerPrefix(storagePath, ownerSha256Prefix, ownerUserId)) {
            return storagePath;
          }
          const referencedByOther = await isStoragePathReferencedByAnotherUser(
            storagePath,
            targetBucket,
            ownerEmailLower
          );
          if (referencedByOther) {
            console.warn(
              `🛡️ Blocked cross-user storage deletion of ${targetBucket}/${storagePath} requested by ${ownerEmailLower}`
            );
            return null;
          }
          return storagePath;
        })
      );
      authorizedPaths = checked.filter((p): p is string => Boolean(p));
      if (authorizedPaths.length === 0) return [];
    }

    const { error } = await supabaseAdmin.storage.from(targetBucket).remove(authorizedPaths);
    if (error) {
      console.warn(`⚠️ Failed to remove files from ${targetBucket}:`, error.message);
      return [];
    }

    console.log(
      `🗑️ Successfully purged ${authorizedPaths.length} file(s) from ${targetBucket} bucket:`,
      authorizedPaths
    );
    return authorizedPaths.map((p) => ({ bucket: targetBucket, path: p }));
  } catch (err: any) {
    console.warn(`⚠️ Error purging storage media from ${bucketName}:`, err?.message || err);
    return [];
  }
}
