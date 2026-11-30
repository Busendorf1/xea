"use client";

import supabase from "@/lib/utils/db";
import { resizeImageToMax1080p } from "@/lib/utils/mediaOptimizer";

/**
 * Uploads an admin image/logo/cover file via the signed CDN upload endpoint
 * (`/api/campaigns/upload-url`), falling back cleanly to direct Supabase Storage
 * upload if the signed endpoint is unavailable in local/test environments.
 */
export async function uploadAdminMediaAsset(
  rawFile: File,
  bucket: "ad-media" | "news",
  prefixId: string
): Promise<string> {
  const isImage = rawFile.type.startsWith("image/");
  const file = isImage ? await resizeImageToMax1080p(rawFile) : rawFile;
  const sanitizedFileName = rawFile.name.replace(/[^\w.-]/g, "_");
  const uniqueFileName = `${prefixId}_${sanitizedFileName}`;

  if (isImage) {
    try {
      const signRes = await fetch("/api/campaigns/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bucket,
          fileName: uniqueFileName,
        }),
      });
      if (signRes.ok) {
        const signJson = await signRes.json();
        if (signJson?.path && signJson?.token && signJson?.publicUrl) {
          const { error: signedUploadErr } = await supabase.storage
            .from(bucket)
            .uploadToSignedUrl(signJson.path, signJson.token, file);
          if (!signedUploadErr) {
            return String(signJson.publicUrl);
          }
        }
      }
    } catch {
      // Fall back to direct storage upload below
    }
  }

  const { error: uploadError } = await supabase.storage
    .from(bucket)
    .upload(uniqueFileName, file, {
      cacheControl: "3600",
      upsert: false,
    });

  if (uploadError) throw uploadError;

  const { data: publicUrlData } = supabase.storage
    .from(bucket)
    .getPublicUrl(uniqueFileName);

  return publicUrlData?.publicUrl || "";
}
