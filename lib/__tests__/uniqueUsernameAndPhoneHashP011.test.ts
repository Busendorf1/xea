import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const MIGRATION_INDEXES = path.join(
  process.cwd(),
  "supabase/migrations/20261226080000_unique_username_and_phone_hash_indexes_p011.sql"
);
const MIGRATION_RPC = path.join(
  process.cwd(),
  "supabase/migrations/20261226080100_fix_update_user_profile_uniqueness_p011.sql"
);
const PREV_RPC_MIGRATION = path.join(
  process.cwd(),
  "supabase/migrations/20261110200800_profile_rate_limit_and_scale_indexes.sql"
);

let handleUpdateProfileEdge: (
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>
) => Promise<Response>;

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

function extractFunctionParams(sql: string, fnName: string): string[] {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+${escaped}\\s*\\(([\\s\\S]*?)\\)\\s*RETURNS`,
    "i"
  ).exec(sql);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

beforeAll(async () => {
  process.env.PII_ENCRYPTION_KEY =
    "p011-test-pii-master-key-0123456789abcdef0123456789abcdef012345";
  process.env.LOCATION_HASH_SECRET =
    "p011-test-location-secret-0123456789abcdef0123456789abcdef0123";
  setDenoEnvFromProcess();
  const edgeProfilePath = "../../supabase/functions/user-action/profileUpdate.ts";
  const edgeProfile = await import(/* @vite-ignore */ edgeProfilePath);
  handleUpdateProfileEdge = edgeProfile.handleUpdateProfile;
});

afterEach(() => {
  process.env = { ...ORIG_ENV };
  process.env.PII_ENCRYPTION_KEY =
    "p011-test-pii-master-key-0123456789abcdef0123456789abcdef012345";
  process.env.LOCATION_HASH_SECRET =
    "p011-test-location-secret-0123456789abcdef0123456789abcdef0123";
  setDenoEnvFromProcess();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("P0-11: SQL migration contracts", () => {
  it("concurrent unique index migration is non-transactional, has no DO $$ blocks, and defines both partial unique indexes without dropping legacy indexes", () => {
    const sql = fs.readFileSync(MIGRATION_INDEXES, "utf8");

    // Must not wrap CREATE UNIQUE INDEX CONCURRENTLY in a transaction or procedural block
    expect(sql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(sql).not.toMatch(/^\s*COMMIT\s*;/im);
    expect(sql).not.toMatch(/\bDO\s*\$\$/i);

    // Exact partial unique indexes
    expect(sql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+uq_users_lower_trim_username\s+ON\s+public\.users\s*\(\s*lower\s*\(\s*trim\s*\(\s*username\s*\)\s*\)\s*\)\s+WHERE\s+username\s+IS\s+NOT\s+NULL\s+AND\s+trim\s*\(\s*username\s*\)\s*<>\s*''\s*;/i
    );
    expect(sql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+uq_users_phone_hash\s+ON\s+public\.users\s*\(\s*phone_hash\s*\)\s+WHERE\s+phone_hash\s+IS\s+NOT\s+NULL\s+AND\s+trim\s*\(\s*phone_hash\s*\)\s*<>\s*''\s+AND\s+phone_hash\s+NOT\s+LIKE\s+'PLACEHOLDER%'\s*;/i
    );

    // Must not execute an uncommented DROP INDEX
    const uncommentedLines = sql
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(uncommentedLines).not.toMatch(/\bDROP\s+INDEX\b/i);
  });

  it("update_user_profile RPC migration preserves exact 21-arg signature, sets search_path=public, removes ciphertext phone equality check, checks lower(trim(username)), and handles 23505", () => {
    const prevSql = fs.readFileSync(PREV_RPC_MIGRATION, "utf8");
    const newSql = fs.readFileSync(MIGRATION_RPC, "utf8");

    expect(newSql).toMatch(/^\s*BEGIN\s*;/im);
    expect(newSql).toMatch(/^\s*COMMIT\s*;/im);
    expect(newSql).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'5s'/i);
    expect(newSql).toMatch(/SET\s+LOCAL\s+statement_timeout\s*=\s*'15s'/i);

    const prevParams = extractFunctionParams(prevSql, "public.update_user_profile");
    const newParams = extractFunctionParams(newSql, "public.update_user_profile");
    expect(prevParams).toHaveLength(21);
    expect(newParams).toEqual(prevParams);

    expect(newSql).toMatch(/RETURNS\s+void/i);
    expect(newSql).toMatch(/SECURITY\s+DEFINER/i);
    expect(newSql).toMatch(/SET\s+search_path\s*=\s*public\b/i);

    // Must NOT contain the broken ciphertext equality query in executable SQL
    const uncommentedSql = newSql
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(uncommentedSql).not.toMatch(/WHERE\s+phone\s*=\s*p_phone/i);

    // Must enforce case-insensitive trimmed username check aligned with partial index
    expect(uncommentedSql).toMatch(/lower\s*\(\s*trim\s*\(\s*username\s*\)\s*\)\s*=\s*v_normalized_username/i);
    expect(uncommentedSql).toMatch(/username\s+IS\s+NOT\s+NULL/i);
    expect(uncommentedSql).toMatch(/trim\s*\(\s*username\s*\)\s*<>\s*''/i);

    // Must keep lower(email) matching canonical idx_users_lower_email (created in 010_fix_user_provisioning_and_casing)
    // to avoid a 500M+ full-table scan regression.
    expect(uncommentedSql).not.toMatch(/WHERE\s+lower\s*\(\s*trim\s*\(\s*email\s*\)\s*\)\s*=/i);
    expect(uncommentedSql).not.toMatch(/lower\s*\(\s*trim\s*\(\s*email\s*\)\s*\)\s*<>/i);
    expect(uncommentedSql).toMatch(/WHERE\s+lower\s*\(\s*email\s*\)\s*=\s*v_normalized_email/i);
    expect(uncommentedSql).toMatch(/AND\s+lower\s*\(\s*email\s*\)\s*<>\s*v_normalized_email/i);

    // Must nest EXCEPTION WHEN unique_violation around UPDATE so pre-check RAISE is not self-caught
    expect(uncommentedSql).toMatch(/BEGIN\s+UPDATE\s+public\.users\s+SET[\s\S]*EXCEPTION\s+WHEN\s+unique_violation\s+THEN/i);

    // Must catch unique_violation and re-raise ERRCODE 23505 distinguishing username vs phone_hash
    // without echoing raw phone_hash values in DETAIL or using broad LIKE '%username%' / LIKE '%phone_hash%'
    expect(uncommentedSql).toMatch(/uq_users_phone_hash/);
    expect(uncommentedSql).toMatch(/uq_users_lower_trim_username/);
    expect(uncommentedSql).toMatch(/unique_username/);
    expect(uncommentedSql).toMatch(/ERRCODE\s*=\s*'23505'/);
    expect(uncommentedSql).toMatch(/DETAIL\s*=\s*'constraint=uq_users_phone_hash'/i);
    expect(uncommentedSql).not.toMatch(/DETAIL\s*=\s*COALESCE\s*\(\s*v_detail/i);
    expect(uncommentedSql).not.toMatch(/LIKE\s+'%phone_hash%'/i);
    expect(uncommentedSql).not.toMatch(/LIKE\s+'%username%'/i);
    expect(uncommentedSql).toMatch(/LIKE\s+'key \(phone_hash\)=%'/i);
    expect(uncommentedSql).toMatch(/LIKE\s+'key \(username\)=%'/i);

    // Explicit grants with full signature restricted to service_role
    expect(uncommentedSql).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.update_user_profile\(/i);
    expect(uncommentedSql).toMatch(/FROM\s+anon,\s*authenticated,\s*PUBLIC/i);
    expect(uncommentedSql).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.update_user_profile\(/i);
    expect(uncommentedSql).toMatch(/TO\s+service_role/i);
  });
});

function setupWebUpdateMocks(options: {
  rpcError?: any;
  rpcThrows?: any;
  directUpdateError?: any;
  piiUpdateError?: any;
  existingUser?: Record<string, any>;
}) {
  const updatePayloads: Array<Record<string, any>> = [];
  const rpcSpy = vi.fn(async () => {
    if (options.rpcThrows) throw options.rpcThrows;
    return { error: options.rpcError ?? null };
  });

  vi.doMock("@/lib/authHelper", () => ({
    getAuthenticatedEmail: vi.fn().mockResolvedValue("bob@paayh.com"),
    isAdminEmail: vi.fn().mockReturnValue(false),
  }));
  vi.doMock("@/lib/edgeRateLimit", () => ({
    checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    getTrustedClientIp: vi.fn().mockReturnValue("127.0.0.1"),
  }));
  vi.doMock("@/lib/utils/cache", () => ({
    invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    invalidateCachedRecipient: vi.fn().mockResolvedValue(undefined),
  }));
  vi.doMock("@/lib/utils/profileCooldown", () => ({
    getProfileEditCooldownState: vi.fn().mockReturnValue({ isLocked: false }),
  }));
  vi.doMock("@/lib/security/profileUrlValidator", () => ({
    validateProfileImageUrl: vi.fn().mockReturnValue({ valid: true, sanitized: undefined }),
  }));
  vi.doMock("@/lib/security/securityHoldHelper", () => ({
    detectGenuinePhoneChange: vi.fn().mockReturnValue(false),
  }));

  const defaultExisting = {
    id: "user-bob-1",
    lastUpdated: null,
    has_updated_profile: false,
    firstName: "Bob",
    lastName: "Builder",
    phone: null,
    phone_hash: null,
    country: "Nigeria",
  };
  const existingRow = options.existingUser ?? defaultExisting;

  let updateCallIdx = 0;
  let existingUserFetched = false;
  const fromSpy = vi.fn((table: string) => {
    if (table === "users") {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        neq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => {
          if (!existingUserFetched) {
            existingUserFetched = true;
            return { data: existingRow, error: null };
          }
          // Subsequent pre-checks (phone_hash / username) return null to simulate concurrent race
          return { data: null, error: null };
        }),
        update: vi.fn((payload: Record<string, any>) => {
          updatePayloads.push(payload);
          const idx = updateCallIdx++;
          const err =
            idx === 0
              ? (options.directUpdateError ?? options.piiUpdateError ?? null)
              : null;
          return {
            eq: vi.fn().mockResolvedValue({ error: err }),
          };
        }),
      };
      return chain;
    }
    const other: any = {
      select: vi.fn(() => other),
      eq: vi.fn(() => other),
      limit: vi.fn(() => other),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      insert: vi.fn().mockResolvedValue({ error: null }),
    };
    return other;
  });

  vi.doMock("@/lib/utils/dbAdmin", () => ({
    default: {
      rpc: rpcSpy,
      from: fromSpy,
    },
  }));

  return { rpcSpy, fromSpy, updatePayloads };
}

describe("P0-11: Web POST /api/update 23505 conflict handling", () => {
  it("returns HTTP 409 immediately on RPC 23505 username conflict without falling back to direct update", async () => {
    const { rpcSpy, updatePayloads } = setupWebUpdateMocks({
      rpcError: {
        code: "23505",
        message: 'duplicate key value violates unique constraint "uq_users_lower_trim_username"',
        details: "Key (lower(btrim(username)))=(alice) already exists.",
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "Alice" }),
      })
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/username is already taken/i);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(updatePayloads).toHaveLength(0);
  });

  it("returns HTTP 409 on legacy unique_username 23505 conflict from direct fallback update", async () => {
    const { updatePayloads } = setupWebUpdateMocks({
      rpcError: { code: "PGRST202", message: "function update_user_profile not found" },
      directUpdateError: {
        code: "23505",
        message: 'duplicate key value violates unique constraint "unique_username"',
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice_dup" }),
      })
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/username is already taken/i);
    expect(updatePayloads).toHaveLength(1);
  });

  it("writes phone + phone_hash + profile fields in a single atomic UPDATE (skipping 2-step RPC) and returns HTTP 409 on uq_users_phone_hash 23505 with zero partial writes", async () => {
    const { rpcSpy, updatePayloads } = setupWebUpdateMocks({
      rpcError: null,
      directUpdateError: {
        code: "23505",
        message: 'duplicate key value violates unique constraint "uq_users_phone_hash"',
        details: "Key (phone_hash)=(deadbeef) already exists.",
      },
      existingUser: {
        id: "user-bob-1",
        lastUpdated: null,
        has_updated_profile: false,
        firstName: "Bob",
        lastName: "Builder",
        phone: null,
        phone_hash: null,
        country: "Nigeria",
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "bob_atomic",
          bio: "Should not partially commit on phone conflict",
          phone: "+2348012345678",
          country: "Nigeria",
          state: "Lagos",
          location: "Ikeja",
        }),
      })
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/phone number is already registered/i);
    // MUST skip 2-step RPC when writing phone_hash so phone + phone_hash + bio + username are atomic
    expect(rpcSpy).toHaveBeenCalledTimes(0);
    // Single atomic UPDATE containing both phone ciphertext and phone_hash; NO locHashes retry, NO partial rollback
    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0].phone).toBeTruthy();
    expect(updatePayloads[0].phone_hash).toBeTruthy();
    expect(updatePayloads[0].username).toBe("bob_atomic");
    expect(updatePayloads[0].bio).toBe("Should not partially commit on phone conflict");
  });

  it("does not misclassify unrelated email 23505 containing 'username' or 'phone_hash' in the key value", async () => {
    setupWebUpdateMocks({
      rpcError: {
        code: "23505",
        constraint: "users_email_key",
        message: 'duplicate key value violates unique constraint "users_email_key"',
        details: "Key (email)=(username@example.com) already exists.",
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res1 = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bio: "Hi" }),
      })
    );
    const json1 = await res1.json();
    expect(res1.status).toBe(409);
    expect(json1.error).toMatch(/account information is already in use/i);

    vi.resetModules();
    setupWebUpdateMocks({
      rpcError: {
        code: "23505",
        constraint_name: "users_email_key",
        message: 'duplicate key value violates unique constraint "users_email_key"',
        detail: "Key (email)=(phone_hash@example.com) already exists.",
      },
    });

    const { POST: POST2 } = await import("../../app/api/update/route");
    const res2 = await POST2(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bio: "Hi" }),
      })
    );
    const json2 = await res2.json();
    expect(res2.status).toBe(409);
    expect(json2.error).toMatch(/account information is already in use/i);
  });

  it("recognizes PostgREST hint / constraint_name fields on 23505 conflicts", async () => {
    setupWebUpdateMocks({
      rpcError: {
        code: "23505",
        message: "conflict",
        hint: "constraint=uq_users_phone_hash",
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bio: "Hi" }),
      })
    );
    const json = await res.json();
    expect(res.status).toBe(409);
    expect(json.error).toMatch(/phone number is already registered/i);
  });

  it("returns HTTP 409 when RPC throws a 23505 phone_hash error", async () => {
    setupWebUpdateMocks({
      rpcThrows: {
        code: "23505",
        message: "This phone number is already registered to another account.",
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "bob_ok" }),
      })
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/phone number is already registered/i);
  });

  it("handles missing SQLSTATE code when message reports duplicate key on uq_users_phone_hash without wasting a locHashes retry", async () => {
    const { updatePayloads } = setupWebUpdateMocks({
      rpcError: { code: "PGRST202", message: "rpc unavailable" },
      directUpdateError: {
        message: 'duplicate key value violates unique constraint "uq_users_phone_hash"',
      },
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phone: "+2348099998888",
          country: "Nigeria",
          state: "Abuja",
        }),
      })
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/phone number is already registered/i);
    expect(updatePayloads).toHaveLength(1);
  });
});

function buildEdgeFakeSupabase(updateError: any) {
  let updateAttempts = 0;
  const existingRow = {
    id: "edge-u1",
    email: "edgebob@paayh.com",
    username: "edgebob",
    firstName: "Bob",
    lastName: "Edge",
    country: "Nigeria",
    state: "Lagos",
    location: "Ikeja",
    phone: null,
    phone_hash: null,
    has_updated_profile: false,
    lastUpdated: null,
    ad_account_status: "active",
    dob: null,
    industry: [],
    interest: [],
    behavior: [],
    lifestyle: [],
    personality: [],
    gender: "",
    employment: "",
    intl_travel: false,
    local_travel: false,
    bio: "",
    business_name: "",
    profileImage: "",
    referred_by: null,
  };

  const supabase = {
    from: (table: string) => {
      if (table === "deactivated_users") {
        const d: any = {
          select: () => d,
          eq: () => d,
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return d;
      }
      if (table === "users") {
        const u: any = {
          select: () => u,
          eq: () => u,
          neq: () => u,
          in: () => u,
          limit: () => u,
          maybeSingle: async () => ({ data: existingRow, error: null }),
          update: () => {
            updateAttempts += 1;
            const upd: any = {
              eq: () => upd,
              select: () => upd,
              maybeSingle: async () => ({ data: null, error: updateError }),
            };
            return upd;
          },
        };
        // Simulate empty conflict array when pre-checking phone_hash via `.in(...).neq(...).limit(5)`,
        // while keeping `.in(...).limit(1).maybeSingle()` chainable for username pre-check.
        let inCalled = false;
        u.in = () => {
          inCalled = true;
          return u;
        };
        u.limit = (n?: number) => {
          if (inCalled && n === 5) {
            inCalled = false;
            return Promise.resolve({ data: [], error: null });
          }
          return u;
        };
        u.maybeSingle = async () => {
          if (inCalled) {
            inCalled = false;
            return { data: null, error: null };
          }
          return { data: existingRow, error: null };
        };
        return u;
      }
      const other: any = {
        select: () => other,
        eq: () => other,
        limit: () => other,
        maybeSingle: async () => ({ data: null, error: null }),
        insert: async () => ({ error: null }),
      };
      return other;
    },
  };

  return { supabase, getUpdateAttempts: () => updateAttempts };
}

describe("P0-11: Edge handleUpdateProfile 23505 conflict handling", () => {
  it("returns HTTP 409 for username 23505 race on uq_users_lower_trim_username", async () => {
    const { supabase, getUpdateAttempts } = buildEdgeFakeSupabase({
      code: "23505",
      message: 'duplicate key value violates unique constraint "uq_users_lower_trim_username"',
      details: "Key (lower(btrim(username)))=(alice) already exists.",
    });

    const res = await handleUpdateProfileEdge(supabase, "edgebob@paayh.com", {
      username: "Alice",
    });
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/username is already taken/i);
    expect(json.field).toBe("username");
    expect(getUpdateAttempts()).toBe(1);
  });

  it("returns HTTP 409 for phone_hash 23505 race on uq_users_phone_hash without wasted locHashes retry", async () => {
    const { supabase, getUpdateAttempts } = buildEdgeFakeSupabase({
      code: "23505",
      message: 'duplicate key value violates unique constraint "uq_users_phone_hash"',
      details: "Key (phone_hash)=(abc123) already exists.",
    });

    const res = await handleUpdateProfileEdge(supabase, "edgebob@paayh.com", {
      phone: "+2348012345678",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
    });
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/phone number is already registered/i);
    expect(json.field).toBe("phone_hash");
    // Must NOT strip locHashes and retry UPDATE when message contains "hash" on a 23505 error
    expect(getUpdateAttempts()).toBe(1);
  });

  it("returns HTTP 409 for legacy unique_username 23505 error", async () => {
    const { supabase } = buildEdgeFakeSupabase({
      code: "23505",
      message: 'duplicate key value violates unique constraint "unique_username"',
    });

    const res = await handleUpdateProfileEdge(supabase, "edgebob@paayh.com", {
      username: "bob_taken",
    });
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/username is already taken/i);
    expect(json.field).toBe("username");
  });

  it("returns HTTP 409 generic message for unrecognized 23505 constraint", async () => {
    const { supabase } = buildEdgeFakeSupabase({
      code: "23505",
      message: 'duplicate key value violates unique constraint "users_pkey"',
    });

    const res = await handleUpdateProfileEdge(supabase, "edgebob@paayh.com", {
      bio: "Hello",
    });
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.field).toBe("generic");
  });

  it("does not misclassify unrelated email 23505 containing 'username' or 'phone_hash' in value and supports detail/hint/constraint_name", async () => {
    const { supabase: s1 } = buildEdgeFakeSupabase({
      code: "23505",
      constraint: "users_email_key",
      message: 'duplicate key value violates unique constraint "users_email_key"',
      details: "Key (email)=(username@example.com) already exists.",
    });
    const res1 = await handleUpdateProfileEdge(s1, "edgebob@paayh.com", { bio: "Hello" });
    const json1 = await res1.json();
    expect(res1.status).toBe(409);
    expect(json1.field).toBe("generic");

    const { supabase: s2 } = buildEdgeFakeSupabase({
      code: "23505",
      message: "conflict",
      detail: "Key (lower(btrim(username)))=(alice) already exists.",
    });
    const res2 = await handleUpdateProfileEdge(s2, "edgebob@paayh.com", { username: "Alice" });
    const json2 = await res2.json();
    expect(res2.status).toBe(409);
    expect(json2.field).toBe("username");

    const { supabase: s3 } = buildEdgeFakeSupabase({
      code: "23505",
      constraint_name: "uq_users_phone_hash",
      message: "conflict",
    });
    const res3 = await handleUpdateProfileEdge(s3, "edgebob@paayh.com", { bio: "Hello" });
    const json3 = await res3.json();
    expect(res3.status).toBe(409);
    expect(json3.field).toBe("phone_hash");
  });
});
