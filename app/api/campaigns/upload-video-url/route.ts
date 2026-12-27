import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { hlsQueue } from "@/lib/queue";
import { resolveR2PublicBaseUrl, isSafeStorageObjectPath } from "@/lib/utils/cdnUrl";
import {
  extractMp4DurationSeconds,
  extractWebmDurationSeconds,
} from "@/lib/utils/faststart";
import {
  getTrustedMediaHostConfig,
  isPrivateOrIpLiteralHostname,
} from "@/lib/security/mediaUrlValidation";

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
const MAX_MOOV_PROBE_BYTES = 4 * 1024 * 1024; // 4 MB cap for ISO-BMFF moov range probe (prevents OOM)
const MAX_WEBM_HEADER_PROBE_BYTES = 64 * 1024; // 64 KB cap for EBML header probe
const MAX_MP4_BOX_HOPS = 32;
const RANGE_PROBE_TIMEOUT_MS = 8000;

function matchesVideoMagicBytes(bytes: Uint8Array, ext: string): boolean {
  if (bytes.length < 12) return false;
  if (ext === "webm") {
    return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }
  // MP4 / MOV / M4V ISO BMFF container ('ftyp' at offset 4)
  return bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

function isAllowedProbeSignedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.port && parsed.port !== "443") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().trim().replace(/^\[+|\]+$/g, "").replace(/\.+$/, "");
    if (!host || isPrivateOrIpLiteralHostname(host)) return false;
    const { supabaseHosts, cdnHosts } = getTrustedMediaHostConfig();
    if (supabaseHosts.has(host)) {
      if (!parsed.pathname.startsWith("/storage/v1/")) return false;
      return isSafeStorageObjectPath(parsed.pathname.slice("/storage/v1/".length));
    }
    if (cdnHosts.has(host)) return true;
    // When SUPABASE_URL is unset in non-production unit tests, still restrict to *.supabase.co/storage/v1/...
    if (
      supabaseHosts.size === 0 &&
      (process.env.NODE_ENV !== "production" || Boolean(process.env.VITEST)) &&
      host.endsWith(".supabase.co") &&
      parsed.pathname.startsWith("/storage/v1/")
    ) {
      return isSafeStorageObjectPath(parsed.pathname.slice("/storage/v1/".length));
    }
    return false;
  } catch {
    return false;
  }
}

function parseTotalSizeFromHeaders(headers: Headers, status: number): number | null {
  const contentRange = headers.get("content-range");
  if (contentRange) {
    const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
    if (match) {
      const total = Number(match[1]);
      if (Number.isFinite(total) && total >= 0) return total;
    }
    const starMatch = /bytes\s+\*\/(\d+)/i.exec(contentRange);
    if (starMatch) {
      const total = Number(starMatch[1]);
      if (Number.isFinite(total) && total >= 0) return total;
    }
  }
  if (status === 200) {
    const cl = headers.get("content-length");
    if (cl !== null && /^\d+$/.test(cl.trim())) {
      const total = Number(cl.trim());
      if (Number.isFinite(total) && total >= 0) return total;
    }
  }
  return null;
}

interface BoundedRangeResult {
  status: number;
  bytes: Uint8Array;
  totalSize: number | null;
  contentType: string;
}

async function fetchBoundedRange(
  url: string,
  start: number,
  end: number,
  maxBytes: number
): Promise<BoundedRangeResult | null> {
  const res = await fetch(url, {
    method: "GET",
    headers: { Range: `bytes=${start}-${end}` },
    redirect: "manual",
    signal: AbortSignal.timeout(RANGE_PROBE_TIMEOUT_MS),
  });
  if (res.status === 404) {
    return { status: 404, bytes: new Uint8Array(0), totalSize: null, contentType: "" };
  }
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (res.status === 200 && start > 0) {
    // Origin ignored Range header; do not misinterpret offset 0 as requested offset
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const totalSize = parseTotalSizeFromHeaders(res.headers, res.status);
  const contentType = String(res.headers.get("content-type") || "")
    .toLowerCase()
    .split(";")[0]
    .trim();

  if (totalSize !== null && totalSize > MAX_VIDEO_BYTES) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, bytes: new Uint8Array(0), totalSize, contentType };
  }

  const reader = res.body?.getReader();
  if (!reader) {
    return { status: res.status, bytes: new Uint8Array(0), totalSize, contentType };
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const needed = maxBytes - received;
      const slice = value.byteLength > needed ? value.subarray(0, needed) : value;
      chunks.push(slice);
      received += slice.byteLength;
      if (value.byteLength >= needed) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: res.status, bytes: merged, totalSize, contentType };
}

async function probeRemoteVideoDurationSeconds(
  signedUrl: string,
  totalSize: number,
  ext: string
): Promise<number | null> {
  if (ext === "webm") {
    const end = Math.min(totalSize - 1, MAX_WEBM_HEADER_PROBE_BYTES - 1);
    if (end < 15) return null;
    const headerRes = await fetchBoundedRange(signedUrl, 0, end, MAX_WEBM_HEADER_PROBE_BYTES);
    if (!headerRes || headerRes.bytes.byteLength < 16) return null;
    return extractWebmDurationSeconds(Buffer.from(headerRes.bytes));
  }

  // ISO-BMFF (MP4 / MOV / M4V): walk top-level box headers via tiny 16-byte Range reads,
  // skipping mdat video payload completely and reading only the moov atom (<= 4MB).
  let offset = 0;
  for (let hop = 0; hop < MAX_MP4_BOX_HOPS && offset + 8 <= totalSize; hop++) {
    const end = Math.min(totalSize - 1, offset + 15);
    const boxHead = await fetchBoundedRange(signedUrl, offset, end, 16);
    if (!boxHead || boxHead.bytes.byteLength < 8) return null;

    const headBuf = Buffer.from(boxHead.bytes);
    let boxSize = headBuf.readUInt32BE(0);
    const boxType = headBuf.toString("ascii", 4, 8);
    let headerSize = 8;

    if (boxSize === 1) {
      if (headBuf.length < 16) return null;
      const bigSize = headBuf.readBigUInt64BE(8);
      if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      boxSize = Number(bigSize);
      headerSize = 16;
    } else if (boxSize === 0) {
      boxSize = totalSize - offset;
    }

    if (boxSize < headerSize || offset + boxSize > totalSize) {
      return null;
    }

    if (boxType === "moov") {
      if (boxSize > MAX_MOOV_PROBE_BYTES) return null;
      const moovRes = await fetchBoundedRange(
        signedUrl,
        offset,
        offset + boxSize - 1,
        boxSize
      );
      if (!moovRes || moovRes.bytes.byteLength < boxSize) return null;
      return extractMp4DurationSeconds(Buffer.from(moovRes.bytes));
    }

    offset += boxSize;
  }

  return null;
}

function isAllowedVideoResponseContentType(contentType: string, allowedMimes: string[]): boolean {
  if (!contentType) return true;
  if (contentType === "application/octet-stream" || contentType === "binary/octet-stream") {
    return true;
  }
  return allowedMimes.includes(contentType);
}

/**
 * POST /api/campaigns/upload-video-url
 * Issues a direct Supabase Storage presigned upload URL for verified campaign videos
 * (<= 180s, <= 50MB) so Web & Mobile upload video binaries directly to Storage without
 * hitting Vercel Serverless's 4.5MB request body ceiling.
 *
 * HLS transcoding is only enqueued after upload completes and `action: "verify"` succeeds.
 */
export async function POST(request: NextRequest) {
  // Generous pre-auth IP DDoS shield (CGNAT-safe; per-user 12/min limit enforced after auth below)
  const ipGuard = await checkRateLimit(request, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "upload_video_url_ip_guard",
  });
  if (!ipGuard.allowed && ipGuard.response) {
    return ipGuard.response;
  }

  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const cleanEmail = email.toLowerCase().trim();
    if (!cleanEmail) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = await checkRateLimit(request, {
      limit: 12,
      windowSeconds: 60,
      identifierPrefix: "upload_video_url",
      identifier: cleanEmail,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json().catch(() => ({}));
    const bucket = String(body.bucket || "ad-media").trim();

    if (!ALLOWED_VIDEO_BUCKETS.has(bucket)) {
      return NextResponse.json({ error: "Invalid storage bucket." }, { status: 400 });
    }

    const ownerHash = crypto
      .createHash("sha256")
      .update(cleanEmail)
      .digest("hex")
      .slice(0, 16);

    // Post-upload verification hook (bounded Range magic-byte + size + duration probe; NEVER buffers 50MB in RAM)
    if (body.action === "verify" && typeof body.path === "string") {
      const targetPath = body.path.trim();
      if (
        !targetPath.includes(`_${ownerHash}_`) ||
        targetPath.includes("..") ||
        targetPath.includes("\\") ||
        targetPath.includes("/")
      ) {
        return NextResponse.json({ error: "Forbidden or invalid object path." }, { status: 403 });
      }
      const ext = targetPath.split(".").pop()?.toLowerCase() || "";
      const allowedMimes = ALLOWED_VIDEO_EXTENSION_MIMES[ext];
      if (!allowedMimes) {
        return NextResponse.json({ error: "Unsupported video format." }, { status: 400 });
      }

      const bucketRef = supabaseAdmin.storage.from(bucket);
      if (typeof bucketRef.createSignedUrl !== "function") {
        return NextResponse.json(
          { error: "Video verification service temporarily unavailable." },
          { status: 500 }
        );
      }

      const { data: readSign, error: readSignErr } = await bucketRef.createSignedUrl(targetPath, 60);
      if (readSignErr || !readSign?.signedUrl) {
        return NextResponse.json({ error: "Uploaded video could not be verified." }, { status: 404 });
      }
      if (!isAllowedProbeSignedUrl(readSign.signedUrl)) {
        return NextResponse.json({ error: "Verification URL rejected." }, { status: 500 });
      }

      const headRes = await fetchBoundedRange(readSign.signedUrl, 0, 63, 64).catch(() => null);
      if (!headRes || headRes.status === 404) {
        return NextResponse.json({ error: "Uploaded video could not be verified." }, { status: 404 });
      }
      if (headRes.totalSize === null || headRes.totalSize <= 0) {
        return NextResponse.json({ error: "Uploaded video size could not be verified." }, { status: 400 });
      }
      if (headRes.totalSize > MAX_VIDEO_BYTES) {
        await bucketRef.remove([targetPath]).catch(() => {});
        return NextResponse.json(
          { error: "Video file exceeds the 50MB maximum upload size." },
          { status: 400 }
        );
      }
      if (!isAllowedVideoResponseContentType(headRes.contentType, allowedMimes)) {
        await bucketRef.remove([targetPath]).catch(() => {});
        return NextResponse.json(
          { error: "Uploaded file content type does not match declared video type." },
          { status: 400 }
        );
      }
      if (!matchesVideoMagicBytes(headRes.bytes, ext)) {
        await bucketRef.remove([targetPath]).catch(() => {});
        return NextResponse.json(
          { error: "Uploaded file content does not match declared video type." },
          { status: 400 }
        );
      }

      const durationSec = await probeRemoteVideoDurationSeconds(
        readSign.signedUrl,
        headRes.totalSize,
        ext
      ).catch(() => null);
      if (durationSec === null || !Number.isFinite(durationSec) || durationSec <= 0) {
        await bucketRef.remove([targetPath]).catch(() => {});
        return NextResponse.json(
          {
            error: `Uploaded video duration could not be verified against the ${MAX_VIDEO_DURATION_SECONDS} seconds maximum.`,
          },
          { status: 400 }
        );
      }
      if (durationSec > MAX_VIDEO_DURATION_SECONDS) {
        await bucketRef.remove([targetPath]).catch(() => {});
        return NextResponse.json(
          {
            error: `Video rejected: duration (${Math.ceil(durationSec)}s) exceeds the maximum allowed ${MAX_VIDEO_DURATION_SECONDS} seconds.`,
          },
          { status: 400 }
        );
      }

      const r2Base = resolveR2PublicBaseUrl();
      const { data: publicUrlData } = bucketRef.getPublicUrl(targetPath);
      const publicUrl = r2Base
        ? `${r2Base}/${bucket}/${targetPath.split("/").map(encodeURIComponent).join("/")}`
        : publicUrlData?.publicUrl || "";

      // Enqueue HLS transcoding ONLY after upload + server verification succeeds
      const mediaId = targetPath.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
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
            ownerRow.user_email.toLowerCase().trim() === cleanEmail
          ) {
            verifiedTableName = candidateTableName;
            verifiedRecordId = candidateRecordId;
          }
        } catch {
          // Fail closed: omit tableName/recordId when ownership lookup fails
        }
      }

      const hlsSourceUrl = publicUrlData?.publicUrl || publicUrl;
      let hlsQueued = false;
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
                jobId: `hls_${mediaId}`,
              }
            )
          ).catch(() => {});
          hlsQueued = true;
        } catch {
          // Best-effort enqueue only; never fail verification if Redis is offline
        }
      }

      return NextResponse.json({
        success: true,
        verified: true,
        path: targetPath,
        size: headRes.totalSize,
        durationSeconds: Number(durationSec.toFixed(2)),
        publicUrl,
        hlsQueued,
      });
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

    // Serve videos directly from validated R2 CDN (when configured & dual-write/migration is active) or Supabase Storage CDN — never proxied through Vercel Serverless
    const r2Base = resolveR2PublicBaseUrl();

    const { data: publicUrlData } = supabaseAdmin.storage.from(bucket).getPublicUrl(finalPath);
    const publicUrl = r2Base
      ? `${r2Base}/${bucket}/${finalPath.split("/").map(encodeURIComponent).join("/")}`
      : publicUrlData?.publicUrl || "";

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
