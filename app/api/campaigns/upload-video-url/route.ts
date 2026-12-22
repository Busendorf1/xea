import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { hlsQueue } from "@/lib/queue";

const ALLOWED_VIDEO_BUCKETS = new Set(["ad-media", "news"]);
const ALLOWED_VIDEO_EXTENSION_MIMES: Record<string, string[]> = {
  mp4: ["video/mp4"],
  webm: ["video/webm"],
  mov: ["video/quicktime", "video/mp4"],
  m4v: ["video/x-m4v", "video/mp4"],
};
const ALLOWED_HLS_TABLES = new Set(["adds", "addsactive", "news", "newsactive"]);
const MAX_VIDEO_DURATION_SECONDS = 180;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB direct to Storage (bypasses Vercel 4.5MB Serverless cap)
const SIGNED_UPLOAD_HLS_DELAY_MS = 15000; // Allow client to finish uploading to Storage before FFmpeg fetches source

function matchesVideoMagicBytes(bytes: Uint8Array, ext: string): boolean {
  if (bytes.length < 12) return false;
  if (ext === "webm") {
    return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }
  // MP4 / MOV / M4V ISO BMFF container ('ftyp' at offset 4)
  return bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

/**
 * POST /api/campaigns/upload-video-url
 * Issues a direct Supabase Storage presigned upload URL for verified campaign videos
 * (<= 180s, <= 50MB) so Web & Mobile upload video binaries directly to Storage without
 * hitting Vercel Serverless's 4.5MB request body ceiling.
 */
export async function POST(request: NextRequest) {
  const rateLimit = await checkRateLimit(request, {
    limit: 12,
    windowSeconds: 60,
    identifierPrefix: "upload_video_url",
  });
  if (!rateLimit.allowed && rateLimit.response) {
    return rateLimit.response;
  }

  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const bucket = String(body.bucket || "ad-media").trim();

    if (!ALLOWED_VIDEO_BUCKETS.has(bucket)) {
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
      if (!ALLOWED_VIDEO_EXTENSION_MIMES[ext]) {
        return NextResponse.json({ error: "Unsupported video format." }, { status: 400 });
      }
      const { data: blob, error: dlErr } = await supabaseAdmin.storage.from(bucket).download(targetPath);
      if (dlErr || !blob) {
        return NextResponse.json({ error: "Uploaded video could not be verified." }, { status: 404 });
      }
      if (blob.size > MAX_VIDEO_BYTES) {
        await supabaseAdmin.storage.from(bucket).remove([targetPath]).catch(() => {});
        return NextResponse.json({ error: "Video file exceeds the 50MB maximum upload size." }, { status: 400 });
      }
      const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
      if (!matchesVideoMagicBytes(head, ext)) {
        await supabaseAdmin.storage.from(bucket).remove([targetPath]).catch(() => {});
        return NextResponse.json({ error: "Uploaded file content does not match declared video type." }, { status: 400 });
      }
      return NextResponse.json({ success: true, verified: true, path: targetPath, size: blob.size });
    }

    const rawFileName = String(body.fileName || "video.mp4").trim();
    const declaredMime = String(body.contentType || body.mimeType || "").trim().toLowerCase();
    const durationSeconds = Number(body.durationSeconds);
    const fileSizeBytes = Number(body.fileSizeBytes || 0);

    if (
      !Number.isFinite(durationSeconds) ||
      durationSeconds <= 0 ||
      durationSeconds > MAX_VIDEO_DURATION_SECONDS
    ) {
      return NextResponse.json(
        { error: `Video duration must be verified and at most ${MAX_VIDEO_DURATION_SECONDS} seconds.` },
        { status: 400 }
      );
    }

    if (Number.isFinite(fileSizeBytes) && fileSizeBytes > MAX_VIDEO_BYTES) {
      return NextResponse.json(
        { error: "Video file exceeds the 50MB maximum upload size." },
        { status: 400 }
      );
    }

    const sanitizedBase = rawFileName.replace(/[^\w.-]/g, "_");
    const ext = sanitizedBase.split(".").pop()?.toLowerCase() || "";
    const allowedMimes = ALLOWED_VIDEO_EXTENSION_MIMES[ext];
    if (!allowedMimes) {
      return NextResponse.json(
        { error: "Unsupported video format. Allowed: mp4, webm, mov, m4v." },
        { status: 400 }
      );
    }
    if (declaredMime && !allowedMimes.includes(declaredMime)) {
      return NextResponse.json(
        { error: "Declared MIME type is not allowed for this video extension." },
        { status: 400 }
      );
    }

    const finalPath = `${Date.now()}_${ownerHash}_${crypto.randomUUID()}.${ext}`;

    const { data: signedData, error: signErr } = await supabaseAdmin.storage
      .from(bucket)
      .createSignedUploadUrl(finalPath);

    if (signErr || !signedData) {
      console.error("❌ Failed to generate signed video upload URL:", signErr?.message || signErr);
      return NextResponse.json(
        { error: "Failed to generate signed video upload URL." },
        { status: 500 }
      );
    }

    // Serve videos directly from R2 (if configured later) or Supabase Storage CDN — never proxied through Vercel Serverless
    const r2Base = (
      process.env.R2_PUBLIC_URL ||
      process.env.NEXT_PUBLIC_R2_PUBLIC_URL ||
      ""
    )
      .trim()
      .replace(/\/+$/, "");

    const { data: publicUrlData } = supabaseAdmin.storage.from(bucket).getPublicUrl(finalPath);
    const publicUrl = r2Base
      ? `${r2Base}/${bucket}/${finalPath.split("/").map(encodeURIComponent).join("/")}`
      : publicUrlData?.publicUrl || "";

    // Enqueue delayed non-blocking HLS adaptive bitrate transcoding after client completes direct upload
    const mediaId = finalPath.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
    const rawTableName = String(body.tableName || "").trim();
    const candidateTableName = ALLOWED_HLS_TABLES.has(rawTableName) ? rawTableName : undefined;
    const candidateRecordId = String(body.recordId || "").trim() || undefined;
    let verifiedTableName: string | undefined;
    let verifiedRecordId: string | undefined;

    // Prevent cross-user IDOR: only forward tableName/recordId when caller owns the target row
    if (candidateTableName && candidateRecordId) {
      try {
        const { data: ownerRow, error: ownerErr } = await supabaseAdmin
          .from(candidateTableName)
          .select("id, user_email")
          .eq("id", candidateRecordId)
          .maybeSingle();
        if (
          !ownerErr &&
          ownerRow &&
          typeof ownerRow.user_email === "string" &&
          ownerRow.user_email.toLowerCase().trim() === email.toLowerCase().trim()
        ) {
          verifiedTableName = candidateTableName;
          verifiedRecordId = candidateRecordId;
        }
      } catch {
        // Fail closed: omit tableName/recordId when ownership lookup fails
      }
    }

    const hlsSourceUrl = publicUrlData?.publicUrl || publicUrl;

    if (hlsSourceUrl) {
      try {
        void Promise.resolve(
          hlsQueue.add(
            "transcode-video",
            {
              sourceUrl: hlsSourceUrl,
              mediaId,
              bucketName: bucket,
              ...(verifiedTableName && verifiedRecordId
                ? { tableName: verifiedTableName, recordId: verifiedRecordId }
                : {}),
            },
            {
              delay: SIGNED_UPLOAD_HLS_DELAY_MS,
              jobId: `hls_${mediaId}`,
            }
          )
        ).catch(() => {});
      } catch {
        // Best-effort enqueue only; never fail signed upload URL issuance if Redis is offline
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
      maxBytes: MAX_VIDEO_BYTES,
      verificationRequired: true,
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/campaigns/upload-video-url:", err);
    return NextResponse.json(
      { error: "Failed to create video upload URL." },
      { status: 500 }
    );
  }
}
