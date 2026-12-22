import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { checkRateLimit } from "@/lib/edgeRateLimit";

const ALLOWED_BUCKETS = new Set(["ad-media", "news", "dp"]);
const ALLOWED_EXTENSION_MIMES: Record<string, string[]> = {
  jpg: ["image/jpeg", "image/jpg"],
  jpeg: ["image/jpeg", "image/jpg"],
  png: ["image/png"],
  webp: ["image/webp"],
  gif: ["image/gif"],
};
const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "avi", "mkv", "m4v", "3gp"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

function matchesImageMagicBytes(bytes: Uint8Array, ext: string): boolean {
  if (bytes.length < 12) return false;
  if (ext === "jpg" || ext === "jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (ext === "png") {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (ext === "gif") {
    return (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    );
  }
  if (ext === "webp") {
    return (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

export async function POST(request: NextRequest) {
  const rateLimit = await checkRateLimit(request, {
    limit: 20,
    windowSeconds: 60,
    identifierPrefix: "upload_url",
  });
  if (!rateLimit.allowed && rateLimit.response) {
    return rateLimit.response;
  }

  try {
    const email = await getAuthenticatedEmail(request);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const bucket = String(body.bucket || "ad-media").trim();

    if (!ALLOWED_BUCKETS.has(bucket)) {
      return NextResponse.json({ error: "Invalid storage bucket." }, { status: 400 });
    }

    const ownerHash = crypto
      .createHash("sha256")
      .update(email.toLowerCase().trim())
      .digest("hex")
      .slice(0, 16);

    // Post-upload verification hook (magic-byte + size verification; deletes spoofed files)
    if (body.action === "verify" && typeof body.path === "string") {
      const targetPath = body.path.trim();
      if (!targetPath.includes(`_${ownerHash}_`) || targetPath.includes("..") || targetPath.includes("\\")) {
        return NextResponse.json({ error: "Forbidden or invalid object path." }, { status: 403 });
      }
      const ext = targetPath.split(".").pop()?.toLowerCase() || "";
      if (!ALLOWED_EXTENSION_MIMES[ext]) {
        return NextResponse.json({ error: "Unsupported media file extension." }, { status: 400 });
      }
      const { data: blob, error: dlErr } = await supabaseAdmin.storage.from(bucket).download(targetPath);
      if (dlErr || !blob) {
        return NextResponse.json({ error: "Uploaded object could not be verified." }, { status: 404 });
      }
      if (blob.size > MAX_IMAGE_BYTES) {
        await supabaseAdmin.storage.from(bucket).remove([targetPath]).catch(() => {});
        return NextResponse.json({ error: "Uploaded image exceeds maximum allowed size." }, { status: 400 });
      }
      const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
      if (!matchesImageMagicBytes(head, ext)) {
        await supabaseAdmin.storage.from(bucket).remove([targetPath]).catch(() => {});
        return NextResponse.json({ error: "Uploaded file content does not match declared image type." }, { status: 400 });
      }
      return NextResponse.json({ success: true, verified: true, path: targetPath, size: blob.size });
    }

    const rawFileName = String(body.fileName || "").trim();
    const declaredMime = String(body.contentType || body.mimeType || "").trim().toLowerCase();

    const sanitizedBase = rawFileName.replace(/[^\w.-]/g, "_");
    const ext = sanitizedBase.split(".").pop()?.toLowerCase() || "jpg";
    if (VIDEO_EXTENSIONS.has(ext)) {
      return NextResponse.json(
        { error: "Video uploads must use /api/campaigns/upload-video (max 180 seconds)." },
        { status: 400 }
      );
    }
    const allowedMimes = ALLOWED_EXTENSION_MIMES[ext];
    if (!allowedMimes) {
      return NextResponse.json({ error: "Unsupported media file extension." }, { status: 400 });
    }
    if (declaredMime && !allowedMimes.includes(declaredMime)) {
      return NextResponse.json({ error: "Declared MIME type is not allowed for this extension." }, { status: 400 });
    }

    // Security: Bind object path to opaque owner hash + random UUID suffix (no email truncation collisions)
    const finalPath = `${Date.now()}_${ownerHash}_${crypto.randomUUID()}.${ext}`;

    const { data: signedData, error: signErr } = await supabaseAdmin.storage
      .from(bucket)
      .createSignedUploadUrl(finalPath);

    if (signErr || !signedData) {
      console.error("❌ Failed to create signed image upload URL:", signErr?.message || signErr);
      return NextResponse.json(
        { error: "Failed to generate signed upload URL." },
        { status: 500 }
      );
    }

    const { data: publicUrlData } = supabaseAdmin.storage.from(bucket).getPublicUrl(finalPath);
    let publicUrl = publicUrlData?.publicUrl || "";

    // Enterprise CDN rewrite (uses NEXT_STORAGE_CDN_URL or NEXT_PUBLIC_STORAGE_CDN_URL, defaults to https://paayh.com in production)
    const rawCdnBase =
      process.env.NEXT_STORAGE_CDN_URL?.trim() ||
      process.env.NEXT_PUBLIC_STORAGE_CDN_URL?.trim() ||
      (process.env.NODE_ENV === "production" ? "https://paayh.com" : "");
    const cdnBase = rawCdnBase.replace(/\/+$/, "");
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
    if (cdnBase && supabaseUrl && publicUrl.startsWith(supabaseUrl)) {
      const storagePrefix = `${supabaseUrl}/storage/v1/object/public/`;
      if (publicUrl.startsWith(storagePrefix)) {
        const relativeAssetPath = publicUrl.slice(storagePrefix.length);
        publicUrl = cdnBase.endsWith("/cdn/storage")
          ? `${cdnBase}/${relativeAssetPath}`
          : `${cdnBase}/cdn/storage/${relativeAssetPath}`;
      } else {
        publicUrl = publicUrl.replace(supabaseUrl, cdnBase);
      }
    }

    return NextResponse.json({
      success: true,
      bucket,
      path: finalPath,
      token: signedData.token,
      signedUrl: signedData.signedUrl,
      publicUrl,
      expectedContentType: allowedMimes[0],
      maxBytes: MAX_IMAGE_BYTES,
      verificationRequired: true,
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/campaigns/upload-url:", err);
    return NextResponse.json(
      { error: "Failed to create upload URL." },
      { status: 500 }
    );
  }
}
