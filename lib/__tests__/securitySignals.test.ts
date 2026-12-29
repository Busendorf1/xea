import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Minimal in-memory Redis fake covering the commands used by securitySignals
// ---------------------------------------------------------------------------
const { store, zset, fake, state } = vi.hoisted(() => {
const store = {
  str: new Map<string, number>(),
  zsets: new Map<string, Map<string, number>>(),
  lists: new Map<string, string[]>(),
  sets: new Map<string, Set<string>>(),
};

function zset(key: string) {
  let z = store.zsets.get(key);
  if (!z) {
    z = new Map();
    store.zsets.set(key, z);
  }
  return z;
}
function toNum(v: number | string) {
  if (v === "-inf") return -Infinity;
  if (v === "+inf") return Infinity;
  return Number(v);
}

const fake: any = {
  incr: async (k: string) => {
    const n = (store.str.get(k) || 0) + 1;
    store.str.set(k, n);
    return n;
  },
  expire: async () => 1,
  zincrby: async (k: string, by: number, m: string) => {
    const z = zset(k);
    z.set(m, (z.get(m) || 0) + by);
    return z.get(m);
  },
  zremrangebyrank: async () => 0,
  lpush: async (k: string, v: string) => {
    const l = store.lists.get(k) || [];
    l.unshift(v);
    store.lists.set(k, l);
    return l.length;
  },
  ltrim: async (k: string, start: number, stop: number) => {
    const l = store.lists.get(k) || [];
    store.lists.set(k, l.slice(start, stop + 1));
    return "OK";
  },
  lrange: async (k: string, start: number, stop: number) => (store.lists.get(k) || []).slice(start, stop + 1),
  mget: async (...keys: string[]) => keys.map((k) => (store.str.has(k) ? String(store.str.get(k)) : null)),
  zrevrange: async (k: string, start: number, stop: number) => {
    const entries = Array.from(zset(k).entries()).sort((a, b) => b[1] - a[1]).slice(start, stop + 1);
    return entries.flatMap(([m, s]) => [m, String(s)]);
  },
  zadd: async (k: string, score: number, m: string) => {
    zset(k).set(m, score);
    return 1;
  },
  zcount: async (k: string, min: number | string, max: number | string) =>
    Array.from(zset(k).values()).filter((s) => s >= toNum(min) && s <= toNum(max)).length,
  zremrangebyscore: async (k: string, min: number | string, max: number | string) => {
    const z = zset(k);
    let removed = 0;
    for (const [m, s] of z) {
      if (s >= toNum(min) && s <= toNum(max)) {
        z.delete(m);
        removed++;
      }
    }
    return removed;
  },
  scard: async (k: string) => store.sets.get(k)?.size || 0,
  sadd: async (k: string, m: string) => {
    const s = store.sets.get(k) || new Set<string>();
    store.sets.set(k, s);
    if (s.has(m)) return 0;
    s.add(m);
    return 1;
  },
  pipeline: () => {
    const ops: Array<() => Promise<unknown>> = [];
    const p: any = new Proxy(
      {},
      {
        get(_t, prop: string) {
          if (prop === "exec") return async () => Promise.all(ops.map(async (op) => [null, await op()]));
          return (...args: unknown[]) => {
            ops.push(() => fake[prop](...args));
            return p;
          };
        },
      }
    );
    return p;
  },
};

const state = { redisReady: true, connectOnEnsure: false };
return { store, zset, fake, state };
});

vi.mock("../redis", () => ({
  default: fake,
  redisConnection: fake,
  isRedisReady: () => state.redisReady,
  ensureRedisConnected: async () => {
    if (state.connectOnEnsure) state.redisReady = true;
    return state.redisReady;
  },
}));

vi.mock("../edgeRateLimit", () => ({
  getTrustedClientIp: (req: any) => req.headers.get("x-test-ip") || "",
}));

function makeReq(ip: string, ua = "UA-1", path = "/api/admin/x"): any {
  const headers = new Map<string, string>([
    ["x-test-ip", ip],
    ["user-agent", ua],
  ]);
  return { headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null }, nextUrl: { pathname: path } };
}

import {
  recordSecuritySignal,
  recordAuthBurstAndMaybeStuffing,
  checkAndRecordSessionGeoJump,
  getSecuritySignalsSnapshot,
  markUserOnline,
  getOnlineUserCounts,
  trackAdminFingerprint,
  evaluateSignalStatus,
  networkPrefixForIp,
  resetInMemorySecurityTelemetryForTests,
  SECURITY_SIGNAL_DEFINITIONS,
  SECURITY_SIGNAL_TYPES,
  PRESENCE_KEY,
  PRESENCE_KEY_PREFIX,
  PRESENCE_SHARD_COUNT,
  presenceMemberForEmail,
  getPresenceShardKey,
  getAllPresenceShardKeys,
} from "../security/securitySignals";

beforeEach(() => {
  store.str.clear();
  store.zsets.clear();
  store.lists.clear();
  store.sets.clear();
  resetInMemorySecurityTelemetryForTests();
  state.redisReady = true;
  state.connectOnEnsure = false;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("securitySignals definitions", () => {
  it("every signal has accurate codebase playbooks and sane thresholds", () => {
    expect(SECURITY_SIGNAL_TYPES.length).toBe(26);
    for (const type of SECURITY_SIGNAL_TYPES) {
      const def = SECURITY_SIGNAL_DEFINITIONS[type];
      expect(def.action.length).toBeGreaterThan(20);
      expect(def.action).not.toContain("ADMIN_EMAILS");
      expect(def.action).not.toContain("Accounts > Security");
      expect(def.warnPerHour).toBeGreaterThan(0);
      expect(def.criticalPerHour).toBeGreaterThanOrEqual(def.warnPerHour);
    }
  });

  it("evaluateSignalStatus boundaries", () => {
    const def = { warnPerHour: 3, criticalPerHour: 10 };
    expect(evaluateSignalStatus(def, 0)).toBe("ok");
    expect(evaluateSignalStatus(def, 2)).toBe("ok");
    expect(evaluateSignalStatus(def, 3)).toBe("warning");
    expect(evaluateSignalStatus(def, 9)).toBe("warning");
    expect(evaluateSignalStatus(def, 10)).toBe("critical");
  });

  it("networkPrefixForIp", () => {
    expect(networkPrefixForIp("102.89.4.17")).toBe("102.89.4.0/24");
    expect(networkPrefixForIp("::ffff:10.0.0.9")).toBe("10.0.0.0/24");
    expect(networkPrefixForIp("2001:db8:aa:bb:1:2:3:4")).toBe("2001:db8:aa:bb::/64");
    expect(networkPrefixForIp("127.0.0.1")).toBe("loopback");
    expect(networkPrefixForIp("::1")).toBe("loopback");
    expect(networkPrefixForIp("::ffff:127.0.0.1")).toBe("loopback");
    expect(networkPrefixForIp("")).toBe("unknown");
  });
});

describe("recordSecuritySignal + snapshot", () => {
  it("counts events, ranks top IPs, and lists recent events", async () => {
    await recordSecuritySignal("webhook_signature_invalid", { req: makeReq("1.1.1.1"), detail: "a" });
    await recordSecuritySignal("webhook_signature_invalid", { req: makeReq("1.1.1.1"), detail: "b" });
    await recordSecuritySignal("webhook_signature_invalid", { req: makeReq("2.2.2.2"), detail: "c" });
    await recordSecuritySignal("invalid_bearer_token", { req: makeReq("3.3.3.3") });

    const snap = await getSecuritySignalsSnapshot();
    expect(snap.available).toBe(true);
    const webhook = snap.signals.find((s) => s.type === "webhook_signature_invalid")!;
    expect(webhook.lastHour).toBe(3);
    expect(webhook.last24h).toBe(3);
    expect(webhook.status).toBe("critical"); // critical at 3/h
    expect(webhook.topIps[0]).toEqual({ ip: "1.1.1.1", count: 2 });
    const bearer = snap.signals.find((s) => s.type === "invalid_bearer_token")!;
    expect(bearer.lastHour).toBe(1);
    expect(bearer.status).toBe("ok");
    expect(snap.overallStatus).toBe("critical");
    // Critical signals sorted first
    expect(snap.signals[0].status).toBe("critical");
    expect(snap.recentEvents.length).toBe(4);
    expect(snap.recentEvents[0].type).toBe("invalid_bearer_token");
    expect(snap.recentEvents[0].path).toBe("/api/admin/x");
  });

  it("dedups identical recent events but still counts them", async () => {
    for (let i = 0; i < 5; i++) {
      await recordSecuritySignal("rate_limit_exceeded", { req: makeReq("9.9.9.9"), detail: "limiter=x" });
    }
    const snap = await getSecuritySignalsSnapshot();
    expect(snap.signals.find((s) => s.type === "rate_limit_exceeded")!.lastHour).toBe(5);
    expect(snap.recentEvents.filter((e) => e.ip === "9.9.9.9").length).toBe(1);
  });

  it("falls back to in-memory telemetry (and never throws) when Redis is offline", async () => {
    state.redisReady = false;
    await expect(recordSecuritySignal("admin_access_denied", { email: "x@y.com", req: makeReq("4.4.4.4") })).resolves.toBeUndefined();
    const snap = await getSecuritySignalsSnapshot();
    expect(snap.available).toBe(true);
    expect(snap.storageMode).toBe("memory");
    expect(snap.overallStatus).toBe("warning");
    expect(snap.signals.length).toBe(SECURITY_SIGNAL_TYPES.length);
    const denied = snap.signals.find((s) => s.type === "admin_access_denied")!;
    expect(denied.lastHour).toBe(1);
    expect(denied.topIps[0]).toEqual({ ip: "4.4.4.4", count: 1 });
    expect(snap.recentEvents[0].email).toBe("x@y.com");
  });

  it("wakes lazy Redis on snapshot read and merges any pre-connect memory signals", async () => {
    state.redisReady = false;
    await recordSecuritySignal("invalid_bearer_token", { req: makeReq("5.5.5.5") });
    state.connectOnEnsure = true;
    const snap = await getSecuritySignalsSnapshot();
    expect(snap.available).toBe(true);
    expect(snap.storageMode).toBe("redis");
    expect(snap.signals.find((s) => s.type === "invalid_bearer_token")!.lastHour).toBe(1);
    expect(snap.recentEvents[0].ip).toBe("5.5.5.5");
  });

  it("ignores unknown signal types", async () => {
    await recordSecuritySignal("bogus" as any, {});
    expect(store.str.size).toBe(0);
  });
});

describe("presence", () => {
  it("counts distinct online users across sharded v2 keys, prunes stale entries, and stores zero raw emails", async () => {
    expect(PRESENCE_KEY).toBe(PRESENCE_KEY_PREFIX);
    expect(PRESENCE_KEY_PREFIX).toBe("presence:online:v2");
    expect(PRESENCE_SHARD_COUNT).toBe(16);
    expect(getAllPresenceShardKeys()).toHaveLength(16);

    const emailA = "a@x.com";
    const emailB = "b@x.com";
    const emailC = "c@x.com";
    const emailD = "d@x.com";

    markUserOnline("A@x.com");
    markUserOnline(emailA); // same user, throttled/normalized
    markUserOnline(emailB);
    markUserOnline("not-an-email");
    markUserOnline(null);
    await new Promise((r) => setTimeout(r, 0));

    const now = Date.now();
    const memberC = presenceMemberForEmail(emailC);
    const memberD = presenceMemberForEmail(emailD);
    const shardC = getPresenceShardKey(memberC);
    const shardD = getPresenceShardKey(memberD);
    zset(shardC).set(memberC, now - 10 * 60 * 1000); // active 15m, not online
    zset(shardD).set(memberD, now - 60 * 60 * 1000); // stale

    expect(presenceMemberForEmail("A@x.com")).toBe(presenceMemberForEmail(emailA));
    expect(presenceMemberForEmail("not-an-email")).toBe("");
    expect(presenceMemberForEmail(null)).toBe("");
    expect(shardC).toMatch(/^presence:online:v2:\{s(?:[0-9]|1[0-5])\}$/);
    expect(shardD).toMatch(/^presence:online:v2:\{s(?:[0-9]|1[0-5])\}$/);

    // Assert zero raw emails or legacy v1 keys exist anywhere in Redis presence storage
    for (const [k, z] of store.zsets.entries()) {
      expect(k).not.toContain("presence:online:v1");
      expect(k).toMatch(/^presence:online:v2:\{s(?:[0-9]|1[0-5])\}$/);
      for (const member of z.keys()) {
        expect(member).not.toContain("@");
        for (const raw of [emailA, emailB, emailC, emailD]) {
          expect(member).not.toContain(raw);
        }
      }
    }

    const counts = await getOnlineUserCounts();
    expect(counts.available).toBe(true);
    expect(counts.onlineNow).toBe(2);
    expect(counts.activeLast15m).toBe(3);
    expect(zset(shardD).has(memberD)).toBe(false);
    expect(zset(shardC).has(memberC)).toBe(true);
  });

  it("tracks online users in memory fallback when Redis is offline and flushes to sharded v2 pseudonym keys once Redis connects", async () => {
    const email = "memuser@x.com";
    const member = presenceMemberForEmail(email);
    const shardKey = getPresenceShardKey(member);

    state.redisReady = false;
    markUserOnline(email);
    const memCounts = await getOnlineUserCounts();
    expect(memCounts).toMatchObject({ available: true, storageMode: "memory", onlineNow: 1, activeLast15m: 1 });

    // Heap store also holds zero raw emails
    const memStore = (globalThis as any).__xeaSecuritySignalsMemStore;
    expect(memStore.presence.has(email)).toBe(false);
    expect(memStore.presence.has(member)).toBe(true);

    state.connectOnEnsure = true;
    const redisCounts = await getOnlineUserCounts();
    expect(redisCounts).toMatchObject({ available: true, storageMode: "redis", onlineNow: 1, activeLast15m: 1 });
    expect(zset(shardKey).has(member)).toBe(true);
    expect(zset(shardKey).has(email)).toBe(false);
    for (const [k, z] of store.zsets.entries()) {
      expect(k).not.toContain("presence:online:v1");
      expect(k).toMatch(/^presence:online:v2:\{s(?:[0-9]|1[0-5])\}$/);
      for (const m of z.keys()) {
        expect(m).not.toContain("@");
      }
    }
  });

  it("rejects malformed email strings and distributes many users across multiple v2 shards", async () => {
    for (const bad of ["", "   ", "not-an-email", "@", "foo@", "@bar", "a b@c.com", "a@b@c.com", null, undefined]) {
      expect(presenceMemberForEmail(bad as any)).toBe("");
      markUserOnline(bad as any);
    }

    const users = Array.from({ length: 64 }, (_, i) => `user${i}@example.com`);
    for (const u of users) markUserOnline(u);
    await new Promise((r) => setTimeout(r, 0));

    expect(store.zsets.size).toBeGreaterThan(1);
    for (const [k, z] of store.zsets.entries()) {
      expect(k).toMatch(/^presence:online:v2:\{s(?:[0-9]|1[0-5])\}$/);
      for (const m of z.keys()) {
        expect(m).toMatch(/^[0-9a-f]{32}$/);
        expect(m).not.toContain("@");
      }
    }

    const counts = await getOnlineUserCounts({ fresh: true });
    expect(counts).toMatchObject({ available: true, storageMode: "redis", onlineNow: 64, activeLast15m: 64 });
  });

  it("supports non-pipeline Redis clients for flush, prune, and 16-shard zcount aggregation", async () => {
    const origPipeline = fake.pipeline;
    try {
      state.redisReady = false;
      markUserOnline("nopipe1@example.com");
      markUserOnline("nopipe2@example.com");

      delete fake.pipeline;
      state.redisReady = true;

      const staleMember = presenceMemberForEmail("stale-nopipe@example.com");
      const staleShard = getPresenceShardKey(staleMember);
      zset(staleShard).set(staleMember, Date.now() - 60 * 60 * 1000);

      const counts = await getOnlineUserCounts({ fresh: true });
      expect(counts).toMatchObject({ available: true, storageMode: "redis", onlineNow: 2, activeLast15m: 2 });
      expect(zset(staleShard).has(staleMember)).toBe(false);
    } finally {
      fake.pipeline = origPipeline;
    }
  });

  it("falls back to memory on partial/malformed zcount pipeline response and does not falsely mark short flush entries synced", async () => {
    const origPipeline = fake.pipeline;
    try {
      state.redisReady = false;
      const email1 = "flush1@example.com";
      const email2 = "flush2@example.com";
      markUserOnline(email1);
      markUserOnline(email2);

      // Simulate Redis online with a short flush response (only first item succeeded)
      // and a failing zcount pipeline entry on shard 0.
      state.redisReady = true;
      let callNum = 0;
      fake.pipeline = () => {
        const myCall = ++callNum;
        const ops: Array<() => Promise<unknown>> = [];
        const p: any = new Proxy(
          {},
          {
            get(_t, prop: string) {
              if (prop === "exec") {
                return async () => {
                  if (myCall === 1) {
                    // flushPipe: only return result for index 0
                    return [await ops[0]().then((v) => [null, v])];
                  }
                  if (myCall === 2) {
                    // prunePipe
                    return Promise.all(ops.map(async (op) => [null, await op()]));
                  }
                  // countPipe: inject error on shard 0
                  const out = await Promise.all(ops.map(async (op) => [null, await op()]));
                  out[0] = [new Error("shard 0 unavailable"), null];
                  return out;
                };
              }
              return (...args: unknown[]) => {
                ops.push(() => fake[prop](...args));
                return p;
              };
            },
          }
        );
        return p;
      };

      const counts = await getOnlineUserCounts({ fresh: true });
      expect(counts).toMatchObject({ available: true, storageMode: "memory", onlineNow: 2, activeLast15m: 2 });

      const memStore = (globalThis as any).__xeaSecuritySignalsMemStore;
      expect(memStore.presence.get(presenceMemberForEmail(email1))?.syncedToRedis).toBe(true);
      expect(memStore.presence.get(presenceMemberForEmail(email2))?.syncedToRedis).toBe(false);
    } finally {
      fake.pipeline = origPipeline;
    }
  });
});

describe("admin fingerprinting", () => {
  it("seeds on first sight, flags new device and new network afterwards", async () => {
    await trackAdminFingerprint("admin@x.com", makeReq("10.0.0.1", "UA-home"));
    let snap = await getSecuritySignalsSnapshot();
    expect(snap.signals.find((s) => s.type === "admin_new_device")!.lastHour).toBe(0);
    expect(snap.signals.find((s) => s.type === "admin_new_network")!.lastHour).toBe(0);

    // Same network, same device: nothing
    await trackAdminFingerprint("admin@x.com", makeReq("10.0.0.99", "UA-home"));
    // New device + new network
    await trackAdminFingerprint("admin@x.com", makeReq("41.58.1.2", "UA-attacker"));
    snap = await getSecuritySignalsSnapshot();
    expect(snap.signals.find((s) => s.type === "admin_new_device")!.lastHour).toBe(1);
    expect(snap.signals.find((s) => s.type === "admin_new_network")!.lastHour).toBe(1);
    const ev = snap.recentEvents.find((e) => e.type === "admin_new_device")!;
    expect(ev.email).toBe("admin@x.com");
    expect(ev.ip).toBe("41.58.1.2");
  });
});

describe("hardening & 500M+ optimizations", () => {
  it("fires credential_stuffing_burst at 5 auth bursts from one IP and throttles repeats", async () => {
    for (let i = 0; i < 6; i++) {
      recordAuthBurstAndMaybeStuffing({
        ip: "198.51.100.25",
        path: "/api/wallet/pin",
        detail: "limiter=wallet_pin_action",
      });
    }
    await new Promise((r) => setTimeout(r, 10));
    const snap = await getSecuritySignalsSnapshot({ fresh: true });
    const sig = snap.signals.find((s) => s.type === "credential_stuffing_burst")!;
    expect(sig.lastHour).toBe(1);
    expect(sig.topIps[0]).toEqual({ ip: "198.51.100.25", count: 1 });
  });

  it("detects session_geo_jump via checkAndRecordSessionGeoJump and throttles repeat checks in L1", async () => {
    const kv = new Map<string, string>();
    fake.get = async (k: string) => kv.get(k) ?? null;
    fake.set = async (k: string, v: string) => {
      kv.set(k, v);
      return "OK";
    };
    try {
      const email = "traveler@example.com";
      kv.set(`secsig:v1:last_geo:${email}`, JSON.stringify({ c: "NG", ts: Date.now() - 5 * 60_000 }));
      const jumped = await checkAndRecordSessionGeoJump({
        email,
        country: "GB",
        ip: "203.0.113.55",
        path: "/api/feed",
      });
      expect(jumped).toBe(true);
      // Repeat call within 5m is suppressed by L1 throttle
      const repeat = await checkAndRecordSessionGeoJump({
        email,
        country: "US",
        ip: "203.0.113.56",
        path: "/api/feed",
      });
      expect(repeat).toBe(false);
      await new Promise((r) => setTimeout(r, 10));
      const snap = await getSecuritySignalsSnapshot({ fresh: true });
      const sig = snap.signals.find((s) => s.type === "session_geo_jump")!;
      expect(sig.lastHour).toBe(1);
    } finally {
      delete fake.get;
      delete fake.set;
    }
  });

  it("deduplicates merged memRecent vs Redis recentEvents and throttles shard EXPIRE writes", async () => {
    const expireSpy = vi.spyOn(fake, "expire");
    const users = ["s1@x.com", "s2@x.com", "s3@x.com", "s4@x.com", "s5@x.com", "s6@x.com", "s7@x.com", "s8@x.com", "s9@x.com", "s10@x.com"];
    const firstShard = getPresenceShardKey(presenceMemberForEmail(users[0]));
    // Pick two distinct users that map to the same shard
    let pair: [string, string] | null = null;
    for (let i = 0; i < 64 && !pair; i++) {
      const a = `p${i}@example.com`;
      const sA = getPresenceShardKey(presenceMemberForEmail(a));
      for (let j = i + 1; j < 64; j++) {
        const b = `p${j}@example.com`;
        if (getPresenceShardKey(presenceMemberForEmail(b)) === sA) {
          pair = [a, b];
          break;
        }
      }
    }
    expect(pair).not.toBeNull();
    expect(firstShard).toBeTruthy();
    expireSpy.mockClear();
    markUserOnline(pair![0]);
    markUserOnline(pair![1]);
    await new Promise((r) => setTimeout(r, 10));
    expect(expireSpy).toHaveBeenCalledTimes(1);

    // Duplicate recent event in Redis + memory must appear only once in snapshot
    const dupIso = new Date().toISOString();
    const dupEntry = { type: "rate_limit_exceeded" as const, at: dupIso, ip: "198.51.100.88", detail: "dup" };
    store.lists.set("secsig:v1:recent", [JSON.stringify(dupEntry)]);
    (globalThis as any).__xeaSecuritySignalsMemStore.recent.unshift({ ...dupEntry, ts: Date.now() });
    const snap = await getSecuritySignalsSnapshot({ fresh: true });
    expect(snap.recentEvents.filter((e) => e.ip === "198.51.100.88").length).toBe(1);
    expireSpy.mockRestore();
  });
});
