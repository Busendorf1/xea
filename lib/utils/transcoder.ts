import fs from "fs";
import path from "path";
import os from "os";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import { execFile } from "child_process";
import { promisify } from "util";
import supabaseAdmin from "./dbAdmin";
import { R2_PUBLIC_ALLOWED_BUCKETS, resolveR2PublicBaseUrl } from "./cdnUrl";

const execFileAsync = promisify(execFile);

const ALLOWED_TRANSCODE_BUCKETS = R2_PUBLIC_ALLOWED_BUCKETS;
const SAFE_MEDIA_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_SOURCE_VIDEO_BYTES = 60 * 1024 * 1024; // 60 MB hard ceiling
const MAX_SOURCE_VIDEO_DURATION_SEC = 185; // 3 minutes + 5s tolerance

function isAllowedTranscodeSourceUrl(sourceUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }

  const allowedOrigins: Array<{ origin: string; pathPrefix: string }> = [];
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  if (supabaseUrl) {
    try {
      const u = new URL(supabaseUrl);
      allowedOrigins.push({ origin: u.origin, pathPrefix: "/storage/v1/object/public/" });
    } catch {}
  }

  const r2Url = resolveR2PublicBaseUrl();
  if (r2Url) {
    try {
      const u = new URL(r2Url);
      if (u.protocol === "https:") {
        const prefix = u.pathname === "/" ? "/" : `${u.pathname.replace(/\/+$/, "")}/`;
        allowedOrigins.push({ origin: u.origin, pathPrefix: prefix });
      }
    } catch {}
  }

  return allowedOrigins.some(
    ({ origin, pathPrefix }) => parsed.origin === origin && parsed.pathname.startsWith(pathPrefix)
  );
}

async function downloadVideoToFileBounded(
  sourceUrl: string,
  destPath: string,
  maxBytes: number
): Promise<void> {
  const res = await fetch(sourceUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch source video: ${res.status} ${res.statusText}`);
  }
  const declaredLength = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {}
    throw new Error(`Source video exceeds maximum size limit (${maxBytes} bytes).`);
  }

  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`Source video exceeds maximum size limit (${maxBytes} bytes).`);
    }
    fs.writeFileSync(destPath, Buffer.from(ab));
    return;
  }

  let total = 0;
  const byteLimiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        cb(new Error(`Source video exceeds maximum size limit (${maxBytes} bytes).`));
        return;
      }
      cb(null, chunk);
    },
  });

  const nodeReadable = Readable.fromWeb(res.body as any);
  const fileStream = fs.createWriteStream(destPath);
  await pipeline(nodeReadable, byteLimiter, fileStream);
}

export interface TranscodeResult {
  success: boolean;
  masterPlaylistUrl?: string;
  error?: string;
}

/**
 * Transcodes an input video file into HLS multi-bitrate streams (.m3u8 + .ts segments)
 * and uploads the result to Supabase Storage bucket (`ad-media`).
 */
export async function transcodeVideoToHLS(
  sourceUrl: string,
  mediaId: string,
  bucketName: string = "ad-media"
): Promise<TranscodeResult> {
  if (!SAFE_MEDIA_ID_RE.test(String(mediaId || ""))) {
    return { success: false, error: "Invalid media identifier." };
  }
  if (!ALLOWED_TRANSCODE_BUCKETS.has(bucketName)) {
    return { success: false, error: "Invalid target storage bucket." };
  }
  if (!isAllowedTranscodeSourceUrl(sourceUrl)) {
    return { success: false, error: "Source URL is not from an allowed storage origin." };
  }

  let tempDir: string | null = null;

  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hls_${mediaId}_`));
    const inputFilePath = path.join(tempDir, "input.mp4");

    // 1. Stream original video directly to disk with strict size cap and timeout (avoids 60MB RAM spike)
    console.log(`📹 HLS Transcoder: Downloading source video for ${mediaId}...`);
    await downloadVideoToFileBounded(sourceUrl, inputFilePath, MAX_SOURCE_VIDEO_BYTES);

    // 2. Check if ffmpeg is available (no shell interpolation)
    let hasFfmpeg = false;
    try {
      await execFileAsync("ffmpeg", ["-version"], { timeout: 5_000 });
      hasFfmpeg = true;
    } catch {
      console.warn("⚠️ HLS Transcoder: ffmpeg binary not detected on PATH. Skipping HLS generation fallback.");
    }

    if (!hasFfmpeg) {
      return {
        success: false,
        error: "ffmpeg is not installed on this system environment.",
      };
    }

    // 2b. Probe duration with protocol_whitelist restricted to local file only
    try {
      const { stdout } = await execFileAsync(
        "ffprobe",
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-show_entries",
          "format=duration",
          "-of",
          "default=noprint_wrappers=1:nokey=1",
          inputFilePath,
        ],
        { timeout: 10_000 }
      );
      const probedDuration = Number.parseFloat(String(stdout || "").trim());
      if (Number.isFinite(probedDuration) && probedDuration > MAX_SOURCE_VIDEO_DURATION_SEC) {
        return {
          success: false,
          error: `Source video duration (${Math.round(probedDuration)}s) exceeds 180s limit.`,
        };
      }
    } catch {
      // If ffprobe is absent, ffmpeg's -t 180 flag still bounds output duration
    }

    // 3. Execute FFmpeg via execFile (zero shell parsing) with file-only protocol whitelist & hard duration/time bounds
    const ffmpegArgs = [
      "-y",
      "-protocol_whitelist",
      "file",
      "-t",
      "180",
      "-i",
      inputFilePath,
      "-filter_complex",
      "[0:v]split=2[v1][v2]; [v1]scale=w=1280:h=720:force_original_aspect_ratio=decrease[v1out]; [v2]scale=w=640:h=360:force_original_aspect_ratio=decrease[v2out]",
      "-map",
      "[v1out]",
      "-c:v:0",
      "libx264",
      "-b:v:0",
      "2500k",
      "-maxrate:v:0",
      "2675k",
      "-bufsize:v:0",
      "3750k",
      "-map",
      "0:a?",
      "-c:a:0",
      "aac",
      "-b:a:0",
      "128k",
      "-map",
      "[v2out]",
      "-c:v:1",
      "libx264",
      "-b:v:1",
      "800k",
      "-maxrate:v:1",
      "856k",
      "-bufsize:v:1",
      "1200k",
      "-map",
      "0:a?",
      "-c:a:1",
      "aac",
      "-b:a:1",
      "96k",
      "-f",
      "hls",
      "-hls_time",
      "4",
      "-hls_playlist_type",
      "vod",
      "-hls_flags",
      "independent_segments",
      "-hls_segment_filename",
      path.join(tempDir, "segment_%v_%03d.ts"),
      "-master_pl_name",
      "master.m3u8",
      path.join(tempDir, "variant_%v.m3u8"),
    ];

    console.log(`🎬 HLS Transcoder: Executing FFmpeg for ${mediaId}...`);
    await execFileAsync("ffmpeg", ffmpegArgs, {
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    });

    // 4. Upload generated HLS files to Supabase Storage
    const generatedFiles = fs.readdirSync(tempDir).filter((f) => f.endsWith(".m3u8") || f.endsWith(".ts"));
    console.log(`⬆️ HLS Transcoder: Uploading ${generatedFiles.length} HLS files to Supabase Storage...`);

    const uploadPrefix = `hls/${mediaId}`;

    for (const file of generatedFiles) {
      const filePath = path.join(tempDir, file);
      const fileBuffer = fs.readFileSync(filePath);
      const storagePath = `${uploadPrefix}/${file}`;

      const contentType = file.endsWith(".m3u8")
        ? "application/x-mpegURL"
        : "video/MP2T";

      const { error: uploadError } = await supabaseAdmin.storage
        .from(bucketName)
        .upload(storagePath, fileBuffer, {
          contentType,
          upsert: true,
        });

      if (uploadError) {
        console.error(`❌ Upload failed for ${file}:`, uploadError.message);
        return {
          success: false,
          error: `Failed uploading HLS artifact ${file}: ${uploadError.message}`,
        };
      }
    }

    // 5. Get Master Playlist Public URL
    const { data: publicUrlData } = supabaseAdmin.storage
      .from(bucketName)
      .getPublicUrl(`${uploadPrefix}/master.m3u8`);

    console.log(`✅ HLS Transcoding complete: ${publicUrlData.publicUrl}`);

    return {
      success: true,
      masterPlaylistUrl: publicUrlData.publicUrl,
    };
  } catch (err: unknown) {
    const errorMsg = (err as Error)?.message || "Transcoding failed";
    console.error("❌ HLS Transcoder Error:", errorMsg);
    return {
      success: false,
      error: errorMsg,
    };
  } finally {
    // Cleanup temporary directory
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.warn("Temporary dir cleanup failed:", cleanupErr);
      }
    }
  }
}
