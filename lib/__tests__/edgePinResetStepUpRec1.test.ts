import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";

type EdgePinModule = {
  handleWalletPinAction: (
    supabase: unknown,
    cleanEmail: string,
    action: string,
    body: Record<string, unknown>,
    req?: Request,
  ) => Promise<Response>;
};

const TEST_MASTER_KEY = "test-master-secret-key-for-pin-reset-step-up-tests";
const TEST_OTP_SECRET = "test-pin-reset-otp-hmac-secret-key-32chars!";
const REAUTH_URL = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

function mintStepUpOtpToken(
  email: string,
  expMs: number,
  secret: string = TEST_OTP_SECRET,
): string {
  const expStr = String(expMs);
  const sigHex = crypto
    .createHmac("sha256", secret)
    .update(`pin_reset:${email.toLowerCase().trim()}:${expStr}`)
    .digest("hex");
  return `${expStr}:${sigHex}`;
}

function createMockSupabase(email: string) {
  let updatedPinHash: string | null = null;
  let securityHoldUntil: string | null = null;

  const userRow = {
    id: "00000000-0000-0000-0000-000000000001",
    email,
    phone: null,
    phone_hash: null,
    username: "tester",
    passphrase: null,
    wallet_pin_hash: "pin:v2:00112233445566778899aabbccddeeff:aa",
    wallet_pin_failed_attempts: 0,
    wallet_pin_locked_until: null,
  };

  const supabase = {
    from: vi.fn((table: string) => {
      if (table === "users") {
        return {
          select: vi.fn(() => {
            const chain: Record<string, unknown> = {
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => ({ data: { ...userRow }, error: null })),
            };
            return chain;
          }),
          update: vi.fn((payload: Record<string, unknown>) => {
            if (typeof payload.wallet_pin_hash === "string") {
              updatedPinHash = payload.wallet_pin_hash;
            }
            if (typeof payload.security_hold_until === "string") {
              securityHoldUntil = payload.security_hold_until;
            }
            const chain: Record<string, unknown> = {
              eq: vi.fn(() => chain),
              then: (resolve: (val: unknown) => unknown) =>
                Promise.resolve({ data: null, error: null }).then(resolve),
            };
            return chain;
          }),
        };
      }
      return {
        insert: vi.fn(async () => ({ error: null })),
      };
    }),
    rpc: vi.fn(async (fnName: string, args?: Record<string, unknown>) => {
      if (fnName === "reset_wallet_pin_atomic") {
        updatedPinHash = typeof args?.p_pin_hash === "string" ? args.p_pin_hash : null;
        securityHoldUntil = typeof args?.p_hold_until === "string" ? args.p_hold_until : null;
        return { data: { success: true }, error: null };
      }
      return { data: null, error: null };
    }),
  };

  return {
    supabase,
    getUpdatedPinHash: () => updatedPinHash,
    getSecurityHoldUntil: () => securityHoldUntil,
  };
}

let testEmailSeq = 0;
function nextTestEmail(): string {
  testEmailSeq += 1;
  return `stepup-rec1-${testEmailSeq}@paayh.com`;
}

describe("Recommendation #1 — Edge PIN reset strict step-up auth (Web parity)", () => {
  let edgePin: EdgePinModule;
  let envMap: Record<string, string | undefined>;
  const fixedNowMs = Date.parse("2026-12-26T03:00:00.000Z");
  const fixedNowSec = Math.floor(fixedNowMs / 1000);

  beforeEach(async () => {
    envMap = {
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      PIN_RESET_OTP_SECRET: TEST_OTP_SECRET,
      UPSTASH_REDIS_REST_URL: "https://upstash.test",
      UPSTASH_REDIS_REST_TOKEN: "test-upstash-token",
    };
    const redisKv = new Map<string, string>();
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("upstash.test/pipeline")) {
        const cmds = JSON.parse(String(init?.body || "[]")) as unknown[][];
        const results = cmds.map((cmd) => {
          const op = String(cmd?.[0] || "").toUpperCase();
          const key = String(cmd?.[1] || "");
          if (op === "SET") {
            const hasNx = cmd.some((a) => String(a).toUpperCase() === "NX");
            if (hasNx && redisKv.has(key)) return { result: null };
            redisKv.set(key, String(cmd?.[2] ?? "1"));
            return { result: "OK" };
          }
          if (op === "GET") return { result: redisKv.get(key) ?? null };
          if (op === "DEL") {
            const existed = redisKv.delete(key);
            return { result: existed ? 1 : 0 };
          }
          if (op === "EVAL") {
            // Release lock only if token matches
            const lockKey = String(cmd?.[3] || "");
            const lockToken = String(cmd?.[4] || "");
            if (redisKv.get(lockKey) === lockToken) {
              redisKv.delete(lockKey);
              return { result: 1 };
            }
            return { result: 0 };
          }
          if (op === "INCR") {
            const next = Number(redisKv.get(key) || "0") + 1;
            redisKv.set(key, String(next));
            return { result: next };
          }
          if (op === "EXPIRE" || op === "TTL") return { result: 60 };
          return { result: null };
        });
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return origFetch(input, init);
    });
    (globalThis as unknown as { Deno: { env: { get: (k: string) => string | undefined } } }).Deno = {
      env: {
        get: (k: string) => envMap[k],
      },
    };
    vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);
    const edgePinPath = "../../supabase/functions/user-action/pin.ts";
    edgePin = (await import(/* @vite-ignore */ edgePinPath)) as EdgePinModule;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
  });

  async function callReset(params: {
    email: string;
    body?: Record<string, unknown>;
    req?: Request;
  }) {
    const mock = createMockSupabase(params.email);
    const res = await edgePin.handleWalletPinAction(
      mock.supabase,
      params.email,
      "reset",
      {
        pinAction: "reset",
        confirmEmail: params.email,
        newPin: "8392",
        confirmPin: "8392",
        ...params.body,
      },
      params.req,
    );
    const json = await res.json();
    return { status: res.status, json, mock };
  }

  it("rejects spoofed body.stepUpOtp (6+ chars) with no JWT", async () => {
    const email = nextTestEmail();
    const { status, json, mock } = await callReset({
      email,
      body: { stepUpOtp: "123456" },
      req: new Request("https://edge.test/user-action"),
    });

    expect(status).toBe(403);
    expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
    expect(json.reauthUrl).toBe(REAUTH_URL);
    expect(mock.getUpdatedPinHash()).toBeNull();
  });

  it("rejects spoofed body.stepUpOtp even with stale JWT (6m and 20m old)", async () => {
    for (const ageSec of [360, 1200]) {
      const email = nextTestEmail();
      const staleJwt = makeJwt({ auth_time: fixedNowSec - ageSec, iat: fixedNowSec - ageSec });
      const { status, json, mock } = await callReset({
        email,
        body: { stepUpOtp: "99999999" },
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${staleJwt}` },
        }),
      });

      expect(status).toBe(403);
      expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(json.reauthUrl).toBe(REAUTH_URL);
      expect(mock.getUpdatedPinHash()).toBeNull();
    }
  });

  it("fails closed when PIN_RESET_REQUIRE_STEP_UP is unset or false and auth_time/iat are missing", async () => {
    for (const envVal of [undefined, "", "false"]) {
      envMap.PIN_RESET_REQUIRE_STEP_UP = envVal;

      const emailNoClaims = nextTestEmail();
      const jwtNoTime = makeJwt({ sub: "auth0|user" });
      const r1 = await callReset({
        email: emailNoClaims,
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${jwtNoTime}` },
        }),
      });
      expect(r1.status).toBe(403);
      expect(r1.json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(r1.mock.getUpdatedPinHash()).toBeNull();

      const emailOpaque = nextTestEmail();
      const r2 = await callReset({
        email: emailOpaque,
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: "Bearer opaque-session-token-123456" },
        }),
      });
      expect(r2.status).toBe(403);
      expect(r2.json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(r2.mock.getUpdatedPinHash()).toBeNull();

      const emailNoReq = nextTestEmail();
      const r3 = await callReset({ email: emailNoReq, req: undefined });
      expect(r3.status).toBe(403);
      expect(r3.json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(r3.mock.getUpdatedPinHash()).toBeNull();
    }
  });

  it("rejects stale JWT > 5 min (auth_time precedence over fresh iat, and iat-only fallback)", async () => {
    const email1 = nextTestEmail();
    const jwtStaleAuthFreshIat = makeJwt({
      auth_time: fixedNowSec - 301,
      iat: fixedNowSec - 10,
    });
    const r1 = await callReset({
      email: email1,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${jwtStaleAuthFreshIat}` },
      }),
    });
    expect(r1.status).toBe(403);
    expect(r1.json.code).toBe("STEP_UP_AUTH_REQUIRED");
    expect(r1.mock.getUpdatedPinHash()).toBeNull();

    const email2 = nextTestEmail();
    const jwtStaleIatOnly = makeJwt({ iat: fixedNowSec - 301 });
    const r2 = await callReset({
      email: email2,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${jwtStaleIatOnly}` },
      }),
    });
    expect(r2.status).toBe(403);
    expect(r2.json.code).toBe("STEP_UP_AUTH_REQUIRED");
    expect(r2.mock.getUpdatedPinHash()).toBeNull();
  });

  it("rejects auth_time=0, far-future auth_time, and malformed JWT payloads", async () => {
    const badAuthHeaders = [
      `Bearer ${makeJwt({ auth_time: 0, iat: fixedNowSec - 10 })}`,
      `Bearer ${makeJwt({ auth_time: fixedNowSec + 3600 })}`,
      "Bearer header.!!!not-base64!!!.sig",
      `Bearer header.${Buffer.from("[]").toString("base64url")}.sig`,
      `Bearer header.${Buffer.from("null").toString("base64url")}.sig`,
    ];

    for (const authHeader of badAuthHeaders) {
      const email = nextTestEmail();
      const { status, json, mock } = await callReset({
        email,
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: authHeader },
        }),
      });
      expect(status).toBe(403);
      expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(mock.getUpdatedPinHash()).toBeNull();
    }
  });

  it("allows reset with fresh JWT <= 5 min (auth_time exact 300s boundary) and rejects iat-only JWT", async () => {
    const email1 = nextTestEmail();
    const freshAuthJwt = makeJwt({ auth_time: fixedNowSec - 60, iat: fixedNowSec - 3600 });
    const r1 = await callReset({
      email: email1,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${freshAuthJwt}` },
      }),
    });
    expect(r1.status).toBe(200);
    expect(r1.json.success).toBe(true);
    expect(r1.json.verified).toBe(true);
    expect(r1.mock.getUpdatedPinHash()).toMatch(/^pin:v2:/);
    expect(r1.mock.getSecurityHoldUntil()).toBeTruthy();

    const email2 = nextTestEmail();
    const boundaryAuthJwt = makeJwt({ auth_time: fixedNowSec - 300 });
    const r2 = await callReset({
      email: email2,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${boundaryAuthJwt}` },
      }),
    });
    expect(r2.status).toBe(200);
    expect(r2.json.success).toBe(true);
    expect(r2.mock.getUpdatedPinHash()).toMatch(/^pin:v2:/);

    const email3 = nextTestEmail();
    const iatOnlyJwt = makeJwt({ iat: fixedNowSec - 10 });
    const r3 = await callReset({
      email: email3,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${iatOnlyJwt}` },
      }),
    });
    expect(r3.status).toBe(403);
    expect(r3.json.code).toBe("STEP_UP_AUTH_REQUIRED");
    expect(r3.mock.getUpdatedPinHash()).toBeNull();
  });

  it("uses x-user-authorization precedence over authorization header", async () => {
    const email = nextTestEmail();
    const staleJwt = makeJwt({ auth_time: fixedNowSec - 600 });
    const freshJwt = makeJwt({ auth_time: fixedNowSec - 10 });
    const { status, json } = await callReset({
      email,
      req: new Request("https://edge.test/user-action", {
        headers: {
          "x-user-authorization": `Bearer ${staleJwt}`,
          Authorization: `Bearer ${freshJwt}`,
        },
      }),
    });
    expect(status).toBe(403);
    expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
  });

  it("allows reset with valid HMAC-SHA-256 stepUpOtpToken (and uppercase hex) when JWT is stale or opaque", async () => {
    const email1 = nextTestEmail();
    const staleJwt = makeJwt({ auth_time: fixedNowSec - 1800 });
    const validToken = mintStepUpOtpToken(email1, fixedNowMs + 120_000);
    const r1 = await callReset({
      email: email1,
      body: { stepUpOtpToken: validToken },
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${staleJwt}` },
      }),
    });
    expect(r1.status).toBe(200);
    expect(r1.json.success).toBe(true);
    expect(r1.mock.getUpdatedPinHash()).toMatch(/^pin:v2:/);

    const email2 = nextTestEmail();
    const [exp, sig] = mintStepUpOtpToken(email2, fixedNowMs + 60_000).split(":");
    const r2 = await callReset({
      email: email2,
      body: { stepUpOtpToken: `${exp}:${sig.toUpperCase()}` },
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: "Bearer opaque-token-value" },
      }),
    });
    expect(r2.status).toBe(200);
    expect(r2.json.success).toBe(true);
    expect(r2.mock.getUpdatedPinHash()).toMatch(/^pin:v2:/);
  });

  it("allows small forward clock skew (<= 60s) and rejects > 60s forward skew", async () => {
    const emailOk = nextTestEmail();
    const skewOkJwt = makeJwt({ auth_time: fixedNowSec + 60 });
    const rOk = await callReset({
      email: emailOk,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${skewOkJwt}` },
      }),
    });
    expect(rOk.status).toBe(200);
    expect(rOk.json.success).toBe(true);

    const emailBad = nextTestEmail();
    const skewBadJwt = makeJwt({ auth_time: fixedNowSec + 61 });
    const rBad = await callReset({
      email: emailBad,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${skewBadJwt}` },
      }),
    });
    expect(rBad.status).toBe(403);
    expect(rBad.json.code).toBe("STEP_UP_AUTH_REQUIRED");
  });

  it("rejects each expired, forged, wrong-email, wrong-secret, malformed, and SHA-384 stepUpOtpToken with 403", async () => {
    const staleJwt = makeJwt({ auth_time: fixedNowSec - 900 });
    const validFutureExp = fixedNowMs + 120_000;

    const buildBadCases = (email: string) => {
      const validSig = mintStepUpOtpToken(email, validFutureExp).split(":")[1];
      const sha384Sig = crypto
        .createHmac("sha384", TEST_OTP_SECRET)
        .update(`pin_reset:${email}:${validFutureExp}`)
        .digest("hex");
      return [
        { name: "expired exact now", token: mintStepUpOtpToken(email, fixedNowMs) },
        { name: "expired past", token: mintStepUpOtpToken(email, fixedNowMs - 1_000) },
        {
          name: "wrong secret",
          token: mintStepUpOtpToken(email, validFutureExp, "wrong-secret-key-0123456789abcdef"),
        },
        { name: "wrong email", token: mintStepUpOtpToken("victim@paayh.com", validFutureExp) },
        { name: "tampered expiry", token: `${validFutureExp + 60_000}:${validSig}` },
        {
          name: "tampered sig",
          token: `${validFutureExp}:${validSig.slice(0, -1)}${validSig.endsWith("0") ? "1" : "0"}`,
        },
        { name: "extra colon segment", token: `${validFutureExp}:${validSig}:extra` },
        { name: "non-hex sig", token: `${validFutureExp}:${"g".repeat(64)}` },
        { name: "sha384 sig", token: `${validFutureExp}:${sha384Sig}` },
        { name: "scientific expiry", token: `1e20:${validSig}` },
        { name: "garbage string", token: "not-a-token" },
        { name: "non-string number", token: 123456 as unknown },
      ];
    };

    const caseCount = buildBadCases("probe@paayh.com").length;
    for (let i = 0; i < caseCount; i++) {
      const email = nextTestEmail();
      const c = buildBadCases(email)[i];
      const { status, json, mock } = await callReset({
        email,
        body: { stepUpOtpToken: c.token },
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${staleJwt}` },
        }),
      });
      expect(status, c.name).toBe(403);
      expect(json.code, c.name).toBe("STEP_UP_AUTH_REQUIRED");
      expect(json.reauthUrl, c.name).toBe(REAUTH_URL);
      expect(mock.getUpdatedPinHash(), c.name).toBeNull();
    }
  });

  it("rejects even a validly signed stepUpOtpToken when PIN_RESET_OTP_SECRET is unset or whitespace-only", async () => {
    for (const secretVal of ["", "   "]) {
      const email = nextTestEmail();
      const token = mintStepUpOtpToken(email, fixedNowMs + 120_000, secretVal || TEST_OTP_SECRET);
      envMap.PIN_RESET_OTP_SECRET = secretVal;

      const { status, json, mock } = await callReset({
        email,
        body: { stepUpOtpToken: token },
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: "Bearer opaque-token-value" },
        }),
      });
      expect(status).toBe(403);
      expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(mock.getUpdatedPinHash()).toBeNull();
    }
  });

  it("rejects non-NumericDate auth_time/iat claim types (array, string, boolean) per RFC 7519", async () => {
    const badClaims: Array<Record<string, unknown>> = [
      { auth_time: [fixedNowSec - 10] },
      { auth_time: String(fixedNowSec - 10) },
      { auth_time: true, iat: fixedNowSec - 10 },
      { iat: String(fixedNowSec - 10) },
      { iat: [fixedNowSec - 10] },
    ];

    for (const claims of badClaims) {
      const email = nextTestEmail();
      const { status, json, mock } = await callReset({
        email,
        req: new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt(claims)}` },
        }),
      });
      expect(status).toBe(403);
      expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(mock.getUpdatedPinHash()).toBeNull();
    }
  });

  it("enforces step-up across wallet_pin_action dispatch aliases (mode, subAction, padded pinAction)", async () => {
    const staleJwt = makeJwt({ auth_time: fixedNowSec - 600 });
    const dispatchVariants: Array<{ action: string; body: Record<string, unknown> }> = [
      { action: "wallet_pin_action", body: { mode: "reset", pinAction: undefined } },
      { action: "wallet_pin_action", body: { subAction: "reset", pinAction: undefined } },
      { action: "wallet_pin_action", body: { pinAction: "  RESET  " } },
    ];

    for (const v of dispatchVariants) {
      const email = nextTestEmail();
      const mock = createMockSupabase(email);
      const res = await edgePin.handleWalletPinAction(
        mock.supabase,
        email,
        v.action,
        {
          confirmEmail: email,
          newPin: "8392",
          confirmPin: "8392",
          stepUpOtp: "123456",
          ...v.body,
        },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${staleJwt}` },
        }),
      );
      const json = await res.json();
      expect(res.status).toBe(403);
      expect(json.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(json.reauthUrl).toBe(REAUTH_URL);
      expect(mock.getUpdatedPinHash()).toBeNull();
    }
  });

  it("handles UTF-8 JWT claims and trimmed stepUpOtpToken cleanly", async () => {
    const email1 = nextTestEmail();
    const utf8FreshJwt = makeJwt({ name: "José Núñez 😀", auth_time: fixedNowSec - 30 });
    const r1 = await callReset({
      email: email1,
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${utf8FreshJwt}` },
      }),
    });
    expect(r1.status).toBe(200);
    expect(r1.json.success).toBe(true);

    const email2 = nextTestEmail();
    const token = mintStepUpOtpToken(email2, fixedNowMs + 60_000);
    const r2 = await callReset({
      email: email2,
      body: { stepUpOtpToken: `  ${token}  ` },
      req: new Request("https://edge.test/user-action", {
        headers: { Authorization: "Bearer opaque-token-value" },
      }),
    });
    expect(r2.status).toBe(200);
    expect(r2.json.success).toBe(true);
  });
});
