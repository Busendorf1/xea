import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * Helper to construct a minimal valid ISO-BMFF MP4 buffer with an `mvhd` box
 * encoding the exact requested duration (seconds) so `extractVideoDurationSeconds` succeeds.
 */
function buildMinimalMp4Buffer(durationSeconds: number, timescale = 1000): Buffer {
  const makeBox = (type: string, payload: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write(type, 4, 4, "ascii");
    return Buffer.concat([header, payload]);
  };

  const ftyp = makeBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "binary"));
  // mvhd v0: version(1) + flags(3) + creation(4) + modification(4) + timescale(4) + duration(4) + rest(80)
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt8(0, 0);
  mvhdPayload.writeUInt32BE(timescale, 12);
  mvhdPayload.writeUInt32BE(Math.round(durationSeconds * timescale), 16);
  const mvhd = makeBox("mvhd", mvhdPayload);
  const moov = makeBox("moov", mvhd);
  const mdat = makeBox("mdat", Buffer.alloc(32));
  return Buffer.concat([ftyp, moov, mdat]);
}

describe("XEA Video/HLS Pipeline Wiring & Worker Role Isolation", () => {
  const originalWorkerRole = process.env.WORKER_ROLE;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.WORKER_ROLE;
  });

  afterEach(() => {
    if (originalWorkerRole === undefined) {
      delete process.env.WORKER_ROLE;
    } else {
      process.env.WORKER_ROLE = originalWorkerRole;
    }
  });

  describe("1. POST /api/campaigns/upload-video HLS enqueueing", () => {
    it("enqueues a non-blocking HlsJobData job after successful upload and forwards verified owner tableName/recordId", async () => {
      const hlsAdd = vi.fn().mockResolvedValue({ id: "job_1" });
      const fromSpy = vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({
          data: { id: "ad_12345", user_email: "CREATOR@paayh.com" },
          error: null,
        }),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("creator@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/faststart", async () => await import("../utils/faststart"));
      vi.doMock("@/lib/utils/cdnUrl", async () => await import("../utils/cdnUrl"));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: fromSpy,
          storage: {
            from: vi.fn((bucket: string) => ({
              upload: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((fileName: string) => ({
                data: {
                  publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${fileName}`,
                },
              })),
            })),
          },
        },
      }));

      const { POST } = await import("../../app/api/campaigns/upload-video/route");
      const validMp4 = buildMinimalMp4Buffer(45);
      const formData = new FormData();
      formData.append(
        "file",
        new File([new Uint8Array(validMp4)], "campaign-spot.mp4", { type: "video/mp4" })
      );
      formData.append("bucket", "ad-media");
      formData.append("tableName", "adds");
      formData.append("recordId", "ad_12345");

      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video", {
          method: "POST",
          body: formData,
        })
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(fromSpy).toHaveBeenCalledWith("adds");
      expect(hlsAdd).toHaveBeenCalledTimes(1);

      const [jobName, jobData, jobOpts] = hlsAdd.mock.calls[0];
      expect(jobName).toBe("transcode-video");
      expect(jobData).toEqual({
        sourceUrl: json.rawUrl,
        mediaId: expect.stringMatching(/^[a-zA-Z0-9_-]+$/),
        bucketName: "ad-media",
        tableName: "adds",
        recordId: "ad_12345",
      });
      expect(jobOpts).toEqual({ jobId: `hls_${jobData.mediaId}` });
    });

    it("blocks cross-user IDOR on upload-video by omitting tableName/recordId when caller does not own row or DB errors", async () => {
      const hlsAdd = vi.fn().mockResolvedValue({ id: "job_idor" });
      let lookupMode: "other_user" | "db_error" = "other_user";
      const fromSpy = vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => {
          if (lookupMode === "db_error") {
            return { data: null, error: { message: "db timeout" } };
          }
          return { data: { id: "victim_ad_1", user_email: "victim@paayh.com" }, error: null };
        }),
      }));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("attacker@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/faststart", async () => await import("../utils/faststart"));
      vi.doMock("@/lib/utils/cdnUrl", async () => await import("../utils/cdnUrl"));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: fromSpy,
          storage: {
            from: vi.fn((bucket: string) => ({
              upload: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((fileName: string) => ({
                data: {
                  publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${fileName}`,
                },
              })),
            })),
          },
        },
      }));

      const { POST } = await import("../../app/api/campaigns/upload-video/route");

      // 1. Another user's ad row -> fail closed (omit tableName and recordId)
      const idorForm = new FormData();
      idorForm.append(
        "file",
        new File([new Uint8Array(buildMinimalMp4Buffer(20))], "hijack.mp4", { type: "video/mp4" })
      );
      idorForm.append("bucket", "ad-media");
      idorForm.append("tableName", "addsactive");
      idorForm.append("recordId", "victim_ad_1");

      const idorRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video", {
          method: "POST",
          body: idorForm,
        })
      );
      expect(idorRes.status).toBe(200);
      expect(hlsAdd).toHaveBeenCalledTimes(1);
      expect(hlsAdd.mock.calls[0][1].tableName).toBeUndefined();
      expect(hlsAdd.mock.calls[0][1].recordId).toBeUndefined();

      // 2. DB error during ownership check -> fail closed (omit tableName and recordId)
      lookupMode = "db_error";
      const errForm = new FormData();
      errForm.append(
        "file",
        new File([new Uint8Array(buildMinimalMp4Buffer(20))], "err.mp4", { type: "video/mp4" })
      );
      errForm.append("bucket", "ad-media");
      errForm.append("tableName", "adds");
      errForm.append("recordId", "ad_999");

      const errRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video", {
          method: "POST",
          body: errForm,
        })
      );
      expect(errRes.status).toBe(200);
      expect(hlsAdd).toHaveBeenCalledTimes(2);
      expect(hlsAdd.mock.calls[1][1].tableName).toBeUndefined();
      expect(hlsAdd.mock.calls[1][1].recordId).toBeUndefined();

      // 3. No tableName/recordId supplied -> skips DB ownership lookup completely
      const callsBefore = fromSpy.mock.calls.length;
      const plainForm = new FormData();
      plainForm.append(
        "file",
        new File([new Uint8Array(buildMinimalMp4Buffer(20))], "plain.mp4", { type: "video/mp4" })
      );
      plainForm.append("bucket", "ad-media");
      const plainRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video", {
          method: "POST",
          body: plainForm,
        })
      );
      expect(plainRes.status).toBe(200);
      expect(fromSpy.mock.calls.length).toBe(callsBefore);
    });

    it("never fails upload when Redis/hlsQueue rejects and skips enqueueing on rejected videos", async () => {
      const hlsAdd = vi.fn().mockRejectedValue(new Error("Redis connection refused"));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("creator@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/faststart", async () => await import("../utils/faststart"));
      vi.doMock("@/lib/utils/cdnUrl", async () => await import("../utils/cdnUrl"));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          storage: {
            from: vi.fn((bucket: string) => ({
              upload: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((fileName: string) => ({
                data: {
                  publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${fileName}`,
                },
              })),
            })),
          },
        },
      }));

      const { POST } = await import("../../app/api/campaigns/upload-video/route");

      // 1. Over-duration video must NOT enqueue HLS job
      const tooLongForm = new FormData();
      tooLongForm.append(
        "file",
        new File([new Uint8Array(buildMinimalMp4Buffer(200))], "too-long.mp4", { type: "video/mp4" })
      );
      tooLongForm.append("bucket", "ad-media");
      const badRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video", {
          method: "POST",
          body: tooLongForm,
        })
      );
      expect(badRes.status).toBe(400);
      expect(hlsAdd).not.toHaveBeenCalled();

      // 2. Valid video succeeds even when hlsQueue.add rejects, and strips disallowed tableName
      const okForm = new FormData();
      okForm.append(
        "file",
        new File([new Uint8Array(buildMinimalMp4Buffer(30))], "ok.mp4", { type: "video/mp4" })
      );
      okForm.append("bucket", "news");
      okForm.append("tableName", "users"); // Disallowed table must be stripped
      const okRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video", {
          method: "POST",
          body: okForm,
        })
      );
      const okJson = await okRes.json();
      expect(okRes.status).toBe(200);
      expect(okJson.success).toBe(true);
      expect(hlsAdd).toHaveBeenCalledTimes(1);
      expect(hlsAdd.mock.calls[0][1].tableName).toBeUndefined();
      expect(hlsAdd.mock.calls[0][1].bucketName).toBe("news");
    });
  });

  describe("2. POST /api/campaigns/upload-video-url post-verify HLS enqueueing", () => {
    function buildTinyMp4Buffer(durationSeconds = 30): Buffer {
      const ftyp = Buffer.alloc(16);
      ftyp.writeUInt32BE(16, 0);
      ftyp.write("ftyp", 4, "ascii");
      ftyp.write("isom", 8, "ascii");
      ftyp.writeUInt32BE(512, 12);

      const mdat = Buffer.alloc(24);
      mdat.writeUInt32BE(24, 0);
      mdat.write("mdat", 4, "ascii");

      const mvhd = Buffer.alloc(108);
      mvhd.writeUInt32BE(108, 0);
      mvhd.write("mvhd", 4, "ascii");
      mvhd.writeUInt8(0, 8); // version 0
      mvhd.writeUInt32BE(1000, 20); // timescale = 1000 Hz
      mvhd.writeUInt32BE(durationSeconds * 1000, 24); // duration in ms

      const moov = Buffer.alloc(8 + mvhd.length);
      moov.writeUInt32BE(moov.length, 0);
      moov.write("moov", 4, "ascii");
      mvhd.copy(moov, 8);

      return Buffer.concat([ftyp, mdat, moov]);
    }

    let origSupabaseUrl: string | undefined;
    beforeEach(() => {
      origSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    });
    afterEach(() => {
      if (origSupabaseUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = origSupabaseUrl;
    });

    function stubRangeFetch(buf: Buffer, contentType = "video/mp4") {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          const range = new Headers(init?.headers).get("range") || "";
          const m = /bytes=(\d+)-(\d+)/i.exec(range);
          const start = m ? Number(m[1]) : 0;
          const end = m ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
          const slice = buf.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Type": contentType,
              "Content-Range": `bytes ${start}-${end}/${buf.length}`,
            },
          });
        })
      );
    }

    it("does NOT enqueue HLS on signed URL issuance, and enqueues only after action:'verify' succeeds for verified owner row", async () => {
      const hlsAdd = vi.fn().mockResolvedValue({ id: "hls_verified_1" });
      const checkRl = vi.fn().mockResolvedValue({ allowed: true });
      const downloadSpy = vi.fn();
      const fromSpy = vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({
          data: { id: "ad_99", user_email: "brand@paayh.com" },
          error: null,
        }),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("brand@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: checkRl,
      }));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: fromSpy,
          storage: {
            from: vi.fn((bucket: string) => ({
              createSignedUploadUrl: vi.fn(async (filePath: string) => ({
                data: {
                  signedUrl: `https://proj.supabase.co/storage/v1/upload/sign/${bucket}/${filePath}?token=tok123`,
                  token: "tok123",
                },
                error: null,
              })),
              createSignedUrl: vi.fn(async (filePath: string) => ({
                data: {
                  signedUrl: `https://proj.supabase.co/storage/v1/object/sign/${bucket}/${filePath}?token=read123`,
                },
                error: null,
              })),
              download: downloadSpy,
              remove: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((filePath: string) => ({
                data: {
                  publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${filePath}`,
                },
              })),
            })),
          },
        },
      }));

      stubRangeFetch(buildTinyMp4Buffer(75));
      const { POST } = await import("../../app/api/campaigns/upload-video-url/route");

      const signRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bucket: "ad-media",
            fileName: "launch-hero.mp4",
            durationSeconds: 75,
            fileSizeBytes: 18_000_000,
            tableName: "addsactive",
            recordId: "ad_99",
          }),
        })
      );
      const signJson = await signRes.json();

      expect(signRes.status).toBe(200);
      expect(signJson.success).toBe(true);
      expect(hlsAdd).not.toHaveBeenCalled();
      expect(checkRl).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          identifierPrefix: "upload_video_url",
          identifier: "brand@paayh.com",
        })
      );

      const verifyRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify",
            bucket: "ad-media",
            path: signJson.path,
            tableName: "addsactive",
            recordId: "ad_99",
          }),
        })
      );
      const verifyJson = await verifyRes.json();

      expect(verifyRes.status).toBe(200);
      expect(verifyJson.verified).toBe(true);
      expect(verifyJson.durationSeconds).toBe(75);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(fromSpy).toHaveBeenCalledWith("addsactive");
      expect(hlsAdd).toHaveBeenCalledTimes(1);

      const [jobName, jobData, jobOpts] = hlsAdd.mock.calls[0];
      expect(jobName).toBe("transcode-video");
      expect(jobData).toEqual({
        sourceUrl: `https://proj.supabase.co/storage/v1/object/public/ad-media/${signJson.path}`,
        mediaId: expect.stringMatching(/^[a-zA-Z0-9_-]+$/),
        bucketName: "ad-media",
        tableName: "addsactive",
        recordId: "ad_99",
      });
      expect(jobOpts).toEqual({
        jobId: `hls_${jobData.mediaId}`,
      });
    });

    it("blocks cross-user IDOR on upload-video-url verify by omitting tableName/recordId when unowned or lookup throws", async () => {
      const hlsAdd = vi.fn().mockResolvedValue({ id: "hls_idor" });
      let shouldThrow = false;
      const fromSpy = vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => {
          if (shouldThrow) throw new Error("connection lost");
          return { data: { id: "other_hl_1", user_email: "other-creator@paayh.com" }, error: null };
        }),
      }));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("attacker@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: fromSpy,
          storage: {
            from: vi.fn((bucket: string) => ({
              createSignedUploadUrl: vi.fn(async (filePath: string) => ({
                data: {
                  signedUrl: `https://proj.supabase.co/storage/v1/upload/sign/${bucket}/${filePath}?token=tok789`,
                  token: "tok789",
                },
                error: null,
              })),
              createSignedUrl: vi.fn(async (filePath: string) => ({
                data: {
                  signedUrl: `https://proj.supabase.co/storage/v1/object/sign/${bucket}/${filePath}?token=read789`,
                },
                error: null,
              })),
              remove: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((filePath: string) => ({
                data: {
                  publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${filePath}`,
                },
              })),
            })),
          },
        },
      }));

      stubRangeFetch(buildTinyMp4Buffer(30));
      const { POST } = await import("../../app/api/campaigns/upload-video-url/route");

      const sign1 = await (
        await POST(
          new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              bucket: "news",
              fileName: "hijack.mp4",
              durationSeconds: 30,
              fileSizeBytes: 5_000_000,
            }),
          })
        )
      ).json();
      expect(hlsAdd).not.toHaveBeenCalled();

      // 1. Unowned target row -> fail closed (omit tableName/recordId)
      const res1 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify",
            bucket: "news",
            path: sign1.path,
            tableName: "newsactive",
            recordId: "other_hl_1",
          }),
        })
      );
      expect(res1.status).toBe(200);
      expect(hlsAdd).toHaveBeenCalledTimes(1);
      expect(hlsAdd.mock.calls[0][1].tableName).toBeUndefined();
      expect(hlsAdd.mock.calls[0][1].recordId).toBeUndefined();

      // 2. Ownership lookup throws -> fail closed (omit tableName/recordId)
      shouldThrow = true;
      const res2 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify",
            bucket: "news",
            path: sign1.path,
            tableName: "news",
            recordId: "hl_err",
          }),
        })
      );
      expect(res2.status).toBe(200);
      expect(hlsAdd).toHaveBeenCalledTimes(2);
      expect(hlsAdd.mock.calls[1][1].tableName).toBeUndefined();
      expect(hlsAdd.mock.calls[1][1].recordId).toBeUndefined();

      // 3. No tableName/recordId -> skips DB ownership query completely
      const callsBefore = fromSpy.mock.calls.length;
      const res3 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify",
            bucket: "ad-media",
            path: sign1.path,
          }),
        })
      );
      expect(res3.status).toBe(200);
      expect(fromSpy.mock.calls.length).toBe(callsBefore);
    });

    it("never fails verify if hlsQueue.add fails and does not enqueue on invalid requests", async () => {
      const hlsAdd = vi.fn().mockRejectedValue(new Error("Upstash offline"));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("brand@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          storage: {
            from: vi.fn((bucket: string) => ({
              createSignedUploadUrl: vi.fn(async (filePath: string) => ({
                data: {
                  signedUrl: `https://proj.supabase.co/storage/v1/upload/sign/${bucket}/${filePath}?token=tok456`,
                  token: "tok456",
                },
                error: null,
              })),
              createSignedUrl: vi.fn(async (filePath: string) => ({
                data: {
                  signedUrl: `https://proj.supabase.co/storage/v1/object/sign/${bucket}/${filePath}?token=read456`,
                },
                error: null,
              })),
              remove: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((filePath: string) => ({
                data: {
                  publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${filePath}`,
                },
              })),
            })),
          },
        },
      }));

      stubRangeFetch(buildTinyMp4Buffer(40));
      const { POST } = await import("../../app/api/campaigns/upload-video-url/route");

      // Invalid duration (>180s) must not enqueue
      const badRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bucket: "ad-media",
            fileName: "too-long.mp4",
            durationSeconds: 181,
            fileSizeBytes: 5_000_000,
          }),
        })
      );
      expect(badRes.status).toBe(400);
      expect(hlsAdd).not.toHaveBeenCalled();

      // Valid signed URL issuance does not enqueue yet
      const okRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bucket: "ad-media",
            fileName: "promo.mp4",
            durationSeconds: 40,
            fileSizeBytes: 10_000_000,
          }),
        })
      );
      const okJson = await okRes.json();
      expect(okRes.status).toBe(200);
      expect(hlsAdd).not.toHaveBeenCalled();

      // Verify still returns HTTP 200 despite hlsQueue failure
      const verifyRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify",
            bucket: "ad-media",
            path: okJson.path,
          }),
        })
      );
      expect(verifyRes.status).toBe(200);
      expect(hlsAdd).toHaveBeenCalledTimes(1);
    });
  });

  describe("3. WORKER_ROLE isolation in lib/workers/lifecycle.ts", () => {
    function setupLifecycleMocks() {
      const feedClose = vi.fn().mockResolvedValue(undefined);
      const feedPause = vi.fn().mockResolvedValue(undefined);
      const flushBatch = vi.fn().mockResolvedValue(undefined);
      const paymentClose = vi.fn().mockResolvedValue(undefined);
      const paymentPause = vi.fn().mockResolvedValue(undefined);
      const adRatingClose = vi.fn().mockResolvedValue(undefined);
      const adRatingPause = vi.fn().mockResolvedValue(undefined);
      const campaignsClose = vi.fn().mockResolvedValue(undefined);
      const campaignsPause = vi.fn().mockResolvedValue(undefined);
      const hlsClose = vi.fn().mockResolvedValue(undefined);
      const hlsPause = vi.fn().mockResolvedValue(undefined);

      const flushAtw = vi.fn().mockResolvedValue(undefined);
      const flushImpressions = vi.fn().mockResolvedValue(undefined);
      const flushBmMsg = vi.fn().mockResolvedValue(undefined);
      const flushBmState = vi.fn().mockResolvedValue(undefined);
      const rpcMock = vi.fn().mockResolvedValue({ data: null, error: null });

      const feedModuleLoaded = vi.fn();
      const paymentModuleLoaded = vi.fn();

      vi.doMock("@/lib/workers/feedWorker", () => {
        feedModuleLoaded();
        return {
          feedWorker: { close: feedClose, pause: feedPause },
          flushBatch,
        };
      });
      vi.doMock("@/lib/workers/paymentRatingWorkers", () => {
        paymentModuleLoaded();
        return {
          paymentWorker: { close: paymentClose, pause: paymentPause },
          adRatingWorker: { close: adRatingClose, pause: adRatingPause },
        };
      });
      vi.doMock("@/lib/workers/campaignHlsWorkers", () => ({
        campaignsWorker: { close: campaignsClose, pause: campaignsPause },
        hlsWorker: { close: hlsClose, pause: hlsPause },
      }));
      vi.doMock("@/lib/atwBuffer", () => ({
        flushAtwScoreBufferToDB: flushAtw,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        flushImpressionBuffersToDB: flushImpressions,
      }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
        BOOKMARK_MSG_SHARD_COUNT: 4,
        flushBookmarkMessageQueueToDB: flushBmMsg,
        flushBookmarkMessageShardToDB: vi.fn().mockResolvedValue(undefined),
        flushBookmarkStateBuffersToDB: flushBmState,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(), del: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcMock },
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getClickHouseClient: () => null,
        flushClickHouseQueue: vi.fn(async () => true),
        flushAllClickHouseQueues: vi.fn(async () => true),
      }));
      vi.doMock("@/lib/queue", () => ({
        closeAllQueues: vi.fn(async () => {}),
      }));

      return {
        feedClose,
        flushBatch,
        paymentClose,
        adRatingClose,
        campaignsClose,
        campaignsPause,
        hlsClose,
        hlsPause,
        flushAtw,
        flushImpressions,
        flushBmMsg,
        flushBmState,
        rpcMock,
        feedModuleLoaded,
        paymentModuleLoaded,
      };
    }

    it("resolves WORKER_ROLE defaults and valid values cleanly", async () => {
      setupLifecycleMocks();
      const { resolveWorkerRole } = await import("../workers/lifecycle");

      expect(resolveWorkerRole(undefined)).toBe("all");
      expect(resolveWorkerRole("")).toBe("all");
      expect(resolveWorkerRole("core")).toBe("core");
      expect(resolveWorkerRole("  HLS  ")).toBe("hls");
      expect(resolveWorkerRole("all")).toBe("all");
      expect(resolveWorkerRole("unknown-role")).toBe("all");
    });

    it("isolates WORKER_ROLE=core: runs core workers and disables hlsWorker immediately", async () => {
      const mocks = setupLifecycleMocks();
      process.env.WORKER_ROLE = "core";
      const { startWorkers, shutdownWorkers, getActiveWorkerRole } = await import("../workers/lifecycle");

      const started = await startWorkers();
      expect(started.role).toBe("core");
      expect(getActiveWorkerRole()).toBe("core");
      expect(started.enabledWorkers).toEqual(["feed", "payment", "adRating", "campaigns"]);
      expect(started.enabledWorkers).not.toContain("hls");

      // Excluded HLS worker must be paused and closed immediately so FFmpeg never runs on core nodes
      expect(mocks.hlsPause).toHaveBeenCalledWith(true);
      expect(mocks.hlsClose).toHaveBeenCalledTimes(1);

      await shutdownWorkers();
      expect(mocks.flushAtw).toHaveBeenCalledTimes(1);
      expect(mocks.flushImpressions).toHaveBeenCalledTimes(1);
      expect(mocks.flushBatch).toHaveBeenCalledTimes(1);
      expect(mocks.feedClose).toHaveBeenCalledTimes(1);
      expect(mocks.paymentClose).toHaveBeenCalledTimes(1);
      expect(mocks.adRatingClose).toHaveBeenCalledTimes(1);
      expect(mocks.campaignsClose).toHaveBeenCalledTimes(1);
      // hlsWorker was already closed during startup isolation; not closed again on shutdown
      expect(mocks.hlsClose).toHaveBeenCalledTimes(1);
    });

    it("isolates WORKER_ROLE=hls: runs ONLY hlsWorker, skips loading core worker modules and flush buffers", async () => {
      const mocks = setupLifecycleMocks();
      process.env.WORKER_ROLE = "hls";
      const { startWorkers, shutdownWorkers, getActiveWorkerRole } = await import("../workers/lifecycle");

      const started = await startWorkers();
      expect(started.role).toBe("hls");
      expect(getActiveWorkerRole()).toBe("hls");
      expect(started.enabledWorkers).toEqual(["hls"]);
      expect(started.timersActive).toBe(false);

      // Core worker modules must never even be loaded in HLS-only processes
      expect(mocks.feedModuleLoaded).not.toHaveBeenCalled();
      expect(mocks.paymentModuleLoaded).not.toHaveBeenCalled();

      // Excluded campaignsWorker from shared file must be paused and closed immediately
      expect(mocks.campaignsPause).toHaveBeenCalledWith(true);
      expect(mocks.campaignsClose).toHaveBeenCalledTimes(1);

      await shutdownWorkers();
      // HLS shutdown must NOT run core DB buffer flushes or feed batch flush
      expect(mocks.flushAtw).not.toHaveBeenCalled();
      expect(mocks.flushImpressions).not.toHaveBeenCalled();
      expect(mocks.flushBmMsg).not.toHaveBeenCalled();
      expect(mocks.flushBmState).not.toHaveBeenCalled();
      expect(mocks.flushBatch).not.toHaveBeenCalled();
      expect(mocks.hlsClose).toHaveBeenCalledTimes(1);
    });

    it("runs all 5 workers when WORKER_ROLE=all (default)", async () => {
      const mocks = setupLifecycleMocks();
      const { startWorkers, shutdownWorkers } = await import("../workers/lifecycle");

      const started = await startWorkers();
      expect(started.role).toBe("all");
      expect(started.enabledWorkers).toEqual(["feed", "payment", "adRating", "campaigns", "hls"]);
      expect(mocks.hlsClose).not.toHaveBeenCalled();
      expect(mocks.campaignsClose).not.toHaveBeenCalled();

      await shutdownWorkers();
      expect(mocks.flushBatch).toHaveBeenCalledTimes(1);
      expect(mocks.feedClose).toHaveBeenCalledTimes(1);
      expect(mocks.paymentClose).toHaveBeenCalledTimes(1);
      expect(mocks.adRatingClose).toHaveBeenCalledTimes(1);
      expect(mocks.campaignsClose).toHaveBeenCalledTimes(1);
      expect(mocks.hlsClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("4. scripts/run-worker.ts and render.yaml deployment isolation", () => {
    it("wires scripts/run-worker.ts to startWorkers(process.env.WORKER_ROLE) and monitors hlsQueue", () => {
      const runWorkerSrc = fs.readFileSync(path.join(process.cwd(), "scripts", "run-worker.ts"), "utf8");
      expect(runWorkerSrc).toContain('import("../lib/workers/lifecycle")');
      expect(runWorkerSrc).toContain("startWorkers(process.env.WORKER_ROLE)");
      expect(runWorkerSrc).toContain("hlsQueue");
      expect(runWorkerSrc).toContain("role: activeRole");
    });

    it("configures render.yaml with WORKER_ROLE=core on xea-background-worker and dedicated xea-hls-worker with ffmpeg", () => {
      const renderYaml = fs.readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");

      // Preserve existing xea-background-worker configuration and env vars
      expect(renderYaml).toContain("name: xea-background-worker");
      expect(renderYaml).toContain("SUPABASE_READONLY_SERVICE_ROLE_KEY");
      expect(renderYaml).toContain("UV_THREADPOOL_SIZE");
      expect(renderYaml).toContain('"32"');
      expect(renderYaml).toMatch(/name:\s*xea-background-worker[\s\S]*?key:\s*WORKER_ROLE[\s\S]*?value:\s*core/);

      // Dedicated HLS worker service with WORKER_ROLE=hls and ffmpeg/startCommand setup
      expect(renderYaml).toContain("name: xea-hls-worker");
      expect(renderYaml).toMatch(/name:\s*xea-hls-worker[\s\S]*?ffmpeg/);
      expect(renderYaml).toMatch(/name:\s*xea-hls-worker[\s\S]*?startCommand:\s*WORKER_ROLE=hls (?:npm run|yarn) worker/);
      expect(renderYaml).toMatch(/name:\s*xea-hls-worker[\s\S]*?key:\s*WORKER_ROLE[\s\S]*?value:\s*hls/);
    });
  });
});
