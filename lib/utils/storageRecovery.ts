import { PurgedStorageObjectRef, normalizeStorageBucketName } from "./storageCleaner";

export const STORAGE_VERSIONED_BUCKETS = ["ad-media", "news", "dp"] as const;
const STORAGE_VERSIONED_BUCKET_SET = new Set<string>(STORAGE_VERSIONED_BUCKETS);
const STORAGE_FETCH_TIMEOUT_MS = 15_000;
const RESTORE_BATCH_CONCURRENCY = 5;
const MAX_STORAGE_PATH_LENGTH = 1024;
const VALID_VERSION_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Normalizes and validates a bucket name against `STORAGE_VERSIONED_BUCKETS`.
 * Returns the canonical bucket name or `null` if not allowed.
 */
export function resolveAllowedVersionedBucket(bucketName: string): string | null {
  const bucket = normalizeStorageBucketName(bucketName);
  if (!bucket || !STORAGE_VERSIONED_BUCKET_SET.has(bucket)) {
    return null;
  }
  return bucket;
}

/**
 * Validates and cleans a Storage object path. Rejects traversal segments (`.`, `..`),
 * empty segments (`//`), backslashes (`\`), leading `/`, control chars (including `\0`),
 * and URL-encoded traversal attempts.
 */
export function sanitizeStorageObjectPath(objectPath: string): string | null {
  if (typeof objectPath !== "string") return null;
  const trimmed = objectPath.trim();
  if (!trimmed || trimmed.length > MAX_STORAGE_PATH_LENGTH) return null;
  if (trimmed.startsWith("/") || trimmed.includes("\\") || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }

  const checkSegments = (value: string): boolean => {
    const segments = value.split("/");
    for (const seg of segments) {
      if (!seg || seg === "." || seg === "..") return false;
    }
    return true;
  };

  if (!checkSegments(trimmed)) return null;

  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded.startsWith("/") || decoded.includes("\\") || CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    if (!checkSegments(decoded)) return null;
  } catch {
    return null;
  }

  return trimmed;
}

/**
 * Validates an explicit Storage object version identifier.
 */
export function isValidStorageVersionId(versionId: string): boolean {
  if (typeof versionId !== "string") return false;
  const clean = versionId.trim();
  if (!clean || clean.includes("..")) return false;
  return VALID_VERSION_ID_RE.test(clean);
}

export interface StorageObjectVersionEntry {
  name: string;
  version: string;
  archived_at: string | null;
  is_delete_marker: boolean;
  is_versioned: boolean;
  created_at?: string;
  updated_at?: string;
  metadata?: Record<string, unknown> | null;
}

export interface StorageRestoreResult {
  bucket: string;
  path: string;
  restored: boolean;
  restoredVersionId?: string;
  alreadyCurrent?: boolean;
  error?: string;
}

function getStorageAdminConfig(): { supabaseUrl: string; serviceKey: string } | null {
  const supabaseUrl = (
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceKey || supabaseUrl.includes("placeholder.supabase.co")) {
    return null;
  }
  return { supabaseUrl, serviceKey };
}

/**
 * Lists all versions (including archived noncurrent versions & delete markers)
 * for an exact Storage object path using Supabase Storage list-v2.
 */
export async function listStorageObjectVersions(
  bucketName: string,
  objectPath: string
): Promise<StorageObjectVersionEntry[]> {
  const cfg = getStorageAdminConfig();
  const bucket = resolveAllowedVersionedBucket(bucketName);
  const cleanPath = sanitizeStorageObjectPath(objectPath);
  if (!cfg || !bucket || !cleanPath) return [];

  let res: Response;
  try {
    res = await fetch(`${cfg.supabaseUrl}/storage/v1/object/list-v2/${encodeURIComponent(bucket)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.serviceKey}`,
        apikey: cfg.serviceKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prefix: cleanPath,
        exactMatch: true,
        noncurrentVersions: "include",
        deleteMarkers: "include",
        limit: 50,
      }),
      signal: AbortSignal.timeout(STORAGE_FETCH_TIMEOUT_MS),
    });
  } catch (err: any) {
    console.warn(
      `[storageRecovery] listStorageObjectVersions failed for ${bucket}/${cleanPath}:`,
      err?.name === "TimeoutError" ? "request timed out" : err?.message || err
    );
    return [];
  }

  if (!res.ok) {
    return [];
  }

  const json = await res.json().catch(() => null);
  const rawObjects = Array.isArray(json)
    ? json
    : Array.isArray((json as any)?.objects)
      ? (json as any).objects
      : Array.isArray((json as any)?.data)
        ? (json as any).data
        : [];

  return rawObjects as StorageObjectVersionEntry[];
}

/**
 * Restores a deleted or overwritten Storage object back to current using
 * Supabase Object Versioning (`POST /storage/v1/object/move` with `sourceVersionId`).
 * If `explicitVersionId` is omitted, restores the newest non-delete-marker version.
 */
export async function restoreStorageObjectVersion(
  bucketName: string,
  objectPath: string,
  explicitVersionId?: string | null
): Promise<StorageRestoreResult> {
  const rawBucket = String(bucketName || "").trim();
  const rawPath = String(objectPath || "").trim();
  const bucket = resolveAllowedVersionedBucket(bucketName);
  if (!bucket) {
    return { bucket: rawBucket, path: rawPath, restored: false, error: "Bucket is not in the allowed versioned buckets list" };
  }
  const cleanPath = sanitizeStorageObjectPath(objectPath);
  if (!cleanPath) {
    return { bucket, path: rawPath, restored: false, error: "Invalid or unsafe object path" };
  }

  let targetVersionId = "";
  if (explicitVersionId !== undefined && explicitVersionId !== null && String(explicitVersionId).trim() !== "") {
    const cleanVer = String(explicitVersionId).trim();
    if (!isValidStorageVersionId(cleanVer)) {
      return { bucket, path: cleanPath, restored: false, error: "Invalid versionId format" };
    }
    targetVersionId = cleanVer;
  }

  const cfg = getStorageAdminConfig();
  if (!cfg) {
    return { bucket, path: cleanPath, restored: false, error: "Missing Supabase Storage credentials" };
  }

  try {
    if (!targetVersionId) {
      const versions = await listStorageObjectVersions(bucket, cleanPath);
      if (versions.length === 0) {
        return { bucket, path: cleanPath, restored: false, error: "No object versions found" };
      }

      const currentNonDeleted = versions.find(
        (v) => v.archived_at === null && v.is_delete_marker === false
      );
      if (currentNonDeleted) {
        return {
          bucket,
          path: cleanPath,
          restored: true,
          alreadyCurrent: true,
          restoredVersionId: currentNonDeleted.version,
        };
      }

      const latestArchivedContent = versions
        .filter((v) => !v.is_delete_marker && Boolean(v.version))
        .sort(
          (a, b) =>
            (Date.parse(b.updated_at || b.created_at || "") || 0) -
            (Date.parse(a.updated_at || a.created_at || "") || 0)
        )[0];

      if (!latestArchivedContent?.version) {
        return { bucket, path: cleanPath, restored: false, error: "No recoverable noncurrent version found" };
      }
      targetVersionId = latestArchivedContent.version;
    }

    const moveRes = await fetch(`${cfg.supabaseUrl}/storage/v1/object/move`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.serviceKey}`,
        apikey: cfg.serviceKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        bucketId: bucket,
        sourceKey: cleanPath,
        destinationKey: cleanPath,
        sourceVersionId: targetVersionId,
      }),
      signal: AbortSignal.timeout(STORAGE_FETCH_TIMEOUT_MS),
    });

    const moveJson = await moveRes.json().catch(() => ({}));
    if (!moveRes.ok) {
      return {
        bucket,
        path: cleanPath,
        restored: false,
        error: String(moveJson?.message || moveJson?.error || `HTTP ${moveRes.status}`),
      };
    }

    return {
      bucket,
      path: cleanPath,
      restored: true,
      restoredVersionId: String(moveJson?.version || targetVersionId),
    };
  } catch (err: any) {
    return {
      bucket,
      path: cleanPath,
      restored: false,
      error: err?.message || "Failed to restore storage object",
    };
  }
}

export async function restoreStorageObjectsBatch(
  refs: PurgedStorageObjectRef[]
): Promise<StorageRestoreResult[]> {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const deduped: PurgedStorageObjectRef[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const bucket = resolveAllowedVersionedBucket(String(r?.bucket || ""));
    const path = sanitizeStorageObjectPath(String(r?.path || ""));
    if (!bucket || !path) continue;
    const key = `${bucket}:${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ bucket, path });
  }

  const results: StorageRestoreResult[] = [];
  for (let i = 0; i < deduped.length; i += RESTORE_BATCH_CONCURRENCY) {
    const chunk = deduped.slice(i, i + RESTORE_BATCH_CONCURRENCY);
    const chunkResults = await Promise.all(
      chunk.map((r) => restoreStorageObjectVersion(r.bucket, r.path))
    );
    results.push(...chunkResults);
  }
  return results;
}

/**
 * Ensures versioning (`ENABLED`) and a 30-day noncurrent expiration lifecycle policy
 * are enabled on all configured buckets.
 */
export async function ensureStorageBucketVersioningAndLifecycle(
  buckets: readonly string[] = STORAGE_VERSIONED_BUCKETS,
  retentionDays: number = 30,
  options?: { isPublic?: boolean }
): Promise<Array<{ bucket: string; ok: boolean; error?: string }>> {
  const cfg = getStorageAdminConfig();
  if (!cfg) {
    return buckets.map((bucket) => ({ bucket, ok: false, error: "Missing Supabase credentials" }));
  }

  const safeDays = Math.max(1, Math.min(365, Math.floor(retentionDays)));
  return Promise.all(
    buckets.map(async (rawBucket) => {
      const bucket = resolveAllowedVersionedBucket(rawBucket);
      if (!bucket) {
        return { bucket: String(rawBucket || ""), ok: false, error: "Bucket is not in the allowed versioned buckets list" };
      }
      try {
        let bucketPublic: boolean;
        if (typeof options?.isPublic === "boolean") {
          bucketPublic = options.isPublic;
        } else {
          const getRes = await fetch(`${cfg.supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${cfg.serviceKey}`,
              apikey: cfg.serviceKey,
            },
            signal: AbortSignal.timeout(STORAGE_FETCH_TIMEOUT_MS),
          });
          if (!getRes.ok) {
            return { bucket, ok: false, error: `Failed to inspect existing bucket visibility (HTTP ${getRes.status})` };
          }
          const existing = await getRes.json().catch(() => null);
          if (!existing || typeof existing.public !== "boolean") {
            return { bucket, ok: false, error: "Existing bucket visibility could not be determined" };
          }
          bucketPublic = existing.public;
        }

        const updateRes = await fetch(`${cfg.supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${cfg.serviceKey}`,
            apikey: cfg.serviceKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            id: bucket,
            name: bucket,
            public: bucketPublic,
            versioning_status: "ENABLED",
          }),
          signal: AbortSignal.timeout(STORAGE_FETCH_TIMEOUT_MS),
        });
        if (!updateRes.ok) {
          return { bucket, ok: false, error: `Bucket update HTTP ${updateRes.status}` };
        }

        const lifecycleRes = await fetch(
          `${cfg.supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}/lifecycle`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${cfg.serviceKey}`,
              apikey: cfg.serviceKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              rules: [
                {
                  id: `expire-noncurrent-after-${safeDays}-days`,
                  status: "Enabled",
                  filter: {},
                  noncurrentVersionExpiration: {
                    noncurrentDays: safeDays,
                  },
                },
              ],
            }),
            signal: AbortSignal.timeout(STORAGE_FETCH_TIMEOUT_MS),
          }
        );
        if (!lifecycleRes.ok) {
          return { bucket, ok: false, error: `Lifecycle HTTP ${lifecycleRes.status}` };
        }
        return { bucket, ok: true };
      } catch (err: any) {
        return { bucket, ok: false, error: err?.message || "Unexpected error" };
      }
    })
  );
}
