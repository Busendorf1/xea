import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpcMock = vi.fn();
const redisSetMock = vi.fn();
const redisDelMock = vi.fn();
const redisEvalMock = vi.fn();
let redisReadyFlag = true;

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: {
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

vi.mock("@/lib/redis", () => ({
  isRedisReady: () => redisReadyFlag,
  default: {
    set: (...args: unknown[]) => redisSetMock(...args),
    del: (...args: unknown[]) => redisDelMock(...args),
    eval: (...args: unknown[]) => redisEvalMock(...args),
  },
}));

vi.mock("@/lib/security/securitySignals", () => ({
  recordSecuritySignal: vi.fn(async () => undefined),
}));

import { POST } from "@/app/api/cron/refresh-admin-rollups/route";

describe("POST /api/cron/refresh-admin-rollups", () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    process.env.CRON_SECRET = "test-cron-secret-123";
    redisReadyFlag = true;
    rpcMock.mockReset().mockResolvedValue({ data: { ok: true }, error: null });
    redisSetMock.mockReset().mockResolvedValue("OK");
    redisDelMock.mockReset().mockResolvedValue(1);
    redisEvalMock.mockReset().mockResolvedValue(1);
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
    vi.restoreAllMocks();
  });

  it("rejects unauthorized calls with 401 and does not call RPCs", async () => {
    const req = new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
      method: "POST",
      headers: { authorization: "Bearer wrong-secret" },
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("skips cleanly when another cron run already holds the Redis lock", async () => {
    redisSetMock.mockResolvedValueOnce(null);
    const req = new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
      method: "POST",
      headers: { authorization: "Bearer test-cron-secret-123" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ success: true, skipped: true, reason: "already_running" });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(redisEvalMock).not.toHaveBeenCalled();
  });

  it("runs all 3 rollup RPCs, invalidates admin summary caches, and releases lock safely", async () => {
    const req = new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
      method: "POST",
      headers: { authorization: "Bearer test-cron-secret-123" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.succeeded).toEqual([
      "refresh_platform_stats_rollup",
      "refresh_admin_master_statement_rollup",
      "refresh_admin_platform_fee_rollup",
    ]);
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual([
      "refresh_platform_stats_rollup",
      "refresh_admin_master_statement_rollup",
      "refresh_admin_platform_fee_rollup",
    ]);
    expect(redisDelMock).toHaveBeenCalledWith("admin:overview:stats:v2");
    expect(redisDelMock).toHaveBeenCalledWith("admin:overview:stats");
    expect(redisDelMock).toHaveBeenCalledWith("admin:master_statement:metrics");
    expect(redisEvalMock).toHaveBeenCalledTimes(1);
    const [lua, keyCount, lockKey, lockOwner] = redisEvalMock.mock.calls[0];
    expect(String(lua)).toContain('redis.call("GET", KEYS[1]) == ARGV[1]');
    expect(keyCount).toBe(1);
    expect(lockKey).toBe("REDIS_LOCK:cron:refresh_admin_rollups");
    expect(typeof lockOwner).toBe("string");
    expect(lockOwner.length).toBeGreaterThan(10);
  });

  it("returns 500 when any rollup RPC fails while still invalidating succeeded caches and releasing lock", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "refresh_admin_platform_fee_rollup") {
        return { data: null, error: { message: "statement timeout" } };
      }
      return { data: { ok: true }, error: null };
    });

    const req = new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
      method: "POST",
      headers: { authorization: "Bearer test-cron-secret-123" },
    });
    const res = await POST(req);
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.succeeded).toEqual([
      "refresh_platform_stats_rollup",
      "refresh_admin_master_statement_rollup",
    ]);
    expect(json.failed).toHaveLength(1);
    expect(json.failed[0].name).toBe("refresh_admin_platform_fee_rollup");
    expect(redisEvalMock).toHaveBeenCalledTimes(1);
  });

  it("proceeds safely when Redis is offline because rollup RPCs are idempotent", async () => {
    redisReadyFlag = false;
    const req = new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
      method: "POST",
      headers: { authorization: "Bearer test-cron-secret-123" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledTimes(3);
    expect(redisSetMock).not.toHaveBeenCalled();
    expect(redisEvalMock).not.toHaveBeenCalled();
  });

  it("is scheduled in render.yaml on Oregon cron staggered away from :00 and :15", () => {
    const yaml = fs.readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");
    expect(yaml).toContain("name: xea-cron-refresh-admin-rollups");
    expect(yaml).toContain('schedule: "5,20,35,50 * * * *"');
    expect(yaml).toContain("/api/cron/refresh-admin-rollups");
  });
});
