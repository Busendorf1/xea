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
    expect(SECURITY_SIGNAL_TYPES.length).toBe(25);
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
  it("counts distinct online users within windows and prunes stale ones", async () => {
    markUserOnline("A@x.com");
    markUserOnline("a@x.com"); // same user, throttled/normalized
    markUserOnline("b@x.com");
    markUserOnline("not-an-email");
    markUserOnline(null);
    await new Promise((r) => setTimeout(r, 0));
    const now = Date.now();
    zset(PRESENCE_KEY).set("c@x.com", now - 10 * 60 * 1000); // active 15m, not online
    zset(PRESENCE_KEY).set("d@x.com", now - 60 * 60 * 1000); // stale

    const counts = await getOnlineUserCounts();
    expect(counts.available).toBe(true);
    expect(counts.onlineNow).toBe(2);
    expect(counts.activeLast15m).toBe(3);
    expect(zset(PRESENCE_KEY).has("d@x.com")).toBe(false);
  });

  it("tracks online users in memory fallback when Redis is offline and flushes once Redis connects", async () => {
    state.redisReady = false;
    markUserOnline("memuser@x.com");
    const memCounts = await getOnlineUserCounts();
    expect(memCounts).toMatchObject({ available: true, storageMode: "memory", onlineNow: 1, activeLast15m: 1 });

    state.connectOnEnsure = true;
    const redisCounts = await getOnlineUserCounts();
    expect(redisCounts).toMatchObject({ available: true, storageMode: "redis", onlineNow: 1, activeLast15m: 1 });
    expect(zset(PRESENCE_KEY).has("memuser@x.com")).toBe(true);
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
