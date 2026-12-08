import { PurgedStorageObjectRef, normalizeStorageBucketName } from "./storageCleaner";

export const STORAGE_VERSIONED_BUCKETS = ["ad-media", "news", "dp"] as const;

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
  const bucket = normalizeStorageBucketName(bucketName);
  const cleanPath = String(objectPath || "").trim().replace(/^\/+/, "");
  if (!cfg || !bucket || !cleanPath) return [];

  const res = await fetch(`${cfg.supabaseUrl}/storage/v1/object/list-v2/${encodeURIComponent(bucket)}`, {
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
  });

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
  const bucket = normalizeStorageBucketName(bucketName);
  const cleanPath = String(objectPath || "").trim().replace(/^\/+/, "");
  if (!bucket || !cleanPath) {
    return { bucket, path: cleanPath, restored: false, error: "Invalid bucket or object path" };
  }

  const cfg = getStorageAdminConfig();
  if (!cfg) {
    return { bucket, path: cleanPath, restored: false, error: "Missing Supabase Storage credentials" };
  }

  try {
    let targetVersionId = explicitVersionId ? String(explicitVersionId).trim() : "";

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
        .sort((a, b) => Date.parse(b.updated_at || b.created_at || "") - Date.parse(a.updated_at || a.created_at || ""))[0];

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
    const bucket = normalizeStorageBucketName(String(r?.bucket || ""));
    const path = String(r?.path || "").trim().replace(/^\/+/, "");
    if (!bucket || !path) continue;
    const key = `${bucket}:${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ bucket, path });
  }

  return Promise.all(deduped.map((r) => restoreStorageObjectVersion(r.bucket, r.path)));
}

/**
 * Ensures versioning (`ENABLED`) and a 30-day noncurrent expiration lifecycle policy
 * are enabled on all configured buckets.
 */
export async function ensureStorageBucketVersioningAndLifecycle(
  buckets: readonly string[] = STORAGE_VERSIONED_BUCKETS,
  retentionDays: number = 30
): Promise<Array<{ bucket: string; ok: boolean; error?: string }>> {
  const cfg = getStorageAdminConfig();
  if (!cfg) {
    return buckets.map((bucket) => ({ bucket, ok: false, error: "Missing Supabase credentials" }));
  }

  const safeDays = Math.max(1, Math.min(365, Math.floor(retentionDays)));
  return Promise.all(
    buckets.map(async (bucket) => {
      try {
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
            public: true,
            versioning_status: "ENABLED",
          }),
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
