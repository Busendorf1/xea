import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  BoundedMap,
  MAX_L1_ENTRIES,
  memoryCodeToEmail,
} from "./agentCache";

const CODE_MISS_SENTINEL = "__MISS__";
const CODE_MISS_TTL_MS = 5 * 60 * 1000;
const CODE_MISS_TTL_SEC = 300;
export const l1MissedCodeCache = new BoundedMap<string, number>(MAX_L1_ENTRIES);

export function generateRandomReferralCode(): string {
  const raw = crypto.randomBytes(8).readBigUInt64BE(0).toString(36).toUpperCase();
  const padded = raw.padStart(10, "0").slice(0, 10);
  return `PA${padded}`;
}

export function generateDeterministicCode(email: string): string {
  const clean = email.toLowerCase().trim();
  const hash = crypto.createHash("sha256").update(`paayh_agent_code:${clean}`).digest("hex").toUpperCase();
  return `PA${hash.slice(0, 8)}`;
}

export async function ensureUserReferralCode(email: string): Promise<string> {
  const cleanEmail = email.toLowerCase().trim();

  const { data: userRow, error: selErr } = await supabaseAdmin
    .from("users")
    .select("referral_code")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (selErr) {
    console.error("❌ Failed to read user referral_code:", selErr);
    throw new Error("Unable to load referral code.");
  }

  if (!userRow) {
    throw new Error("User profile not found.");
  }

  const existingCode = userRow?.referral_code ? String(userRow.referral_code).toUpperCase().trim() : "";
  if (existingCode) {
    l1MissedCodeCache.delete(existingCode);
    memoryCodeToEmail.set(existingCode, cleanEmail);
    if (isRedisReady()) {
      await redisConnection.set(`agent:code:${existingCode}`, cleanEmail, "EX", 86400 * 90).catch(() => {});
    }
    return existingCode;
  }

  let finalCode = "";
  let persisted = false;
  let lastErr: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = generateRandomReferralCode();
    const updChain: any = supabaseAdmin
      .from("users")
      .update({ referral_code: candidate })
      .eq("email", cleanEmail);
    const hasSelect = typeof updChain?.select === "function";
    const updRes = hasSelect
      ? await updChain.select("referral_code").maybeSingle()
      : await updChain;
    const updErr = updRes?.error ?? null;

    if (!updErr) {
      if (hasSelect && !updRes?.data?.referral_code) {
        lastErr = new Error("Referral code update matched 0 rows.");
        break;
      }
      finalCode = hasSelect && updRes?.data?.referral_code
        ? String(updRes.data.referral_code).toUpperCase().trim()
        : candidate;
      persisted = true;
      break;
    }
    lastErr = updErr;
    if (updErr.code !== "23505" && !String(updErr.message || "").includes("duplicate")) {
      break;
    }
  }

  if (!persisted || !finalCode) {
    console.error("❌ Failed to persist referral_code after retries (refusing to cache unpersisted code):", lastErr);
    throw new Error("Failed to persist referral code.");
  }

  l1MissedCodeCache.delete(finalCode);
  memoryCodeToEmail.set(finalCode, cleanEmail);
  if (isRedisReady()) {
    await redisConnection.set(`agent:code:${finalCode}`, cleanEmail, "EX", 86400 * 90).catch(() => {});
  }

  return finalCode;
}

export async function resolveReferrerEmailByCode(rawCode: string): Promise<string | null> {
  const code = rawCode.trim();
  if (!code || !/^[a-zA-Z0-9_.@-]{1,64}$/.test(code)) return null;
  const upperCode = code.toUpperCase();

  const missedUntil = l1MissedCodeCache.get(upperCode);
  if (missedUntil && missedUntil > Date.now()) {
    return null;
  }

  if (isRedisReady()) {
    try {
      const cachedEmail = await redisConnection.get(`agent:code:${upperCode}`);
      if (cachedEmail === CODE_MISS_SENTINEL) {
        l1MissedCodeCache.set(upperCode, Date.now() + CODE_MISS_TTL_MS);
        return null;
      }
      if (cachedEmail) return cachedEmail.toLowerCase().trim();
    } catch {}
  }

  if (memoryCodeToEmail.has(upperCode)) {
    return memoryCodeToEmail.get(upperCode)!;
  }

  try {
    const codeVariants = Array.from(new Set([upperCode, code, code.toLowerCase()]));
    const byCodeQuery = supabaseAdmin.from("users").select("email");
    const { data: byCode } = await (
      codeVariants.length === 1
        ? byCodeQuery.eq("referral_code", codeVariants[0])
        : byCodeQuery.in("referral_code", codeVariants)
    ).maybeSingle();

    if (byCode?.email) {
      const resolved = byCode.email.toLowerCase().trim();
      l1MissedCodeCache.delete(upperCode);
      memoryCodeToEmail.set(upperCode, resolved);
      if (isRedisReady()) {
        await redisConnection.set(`agent:code:${upperCode}`, resolved, "EX", 86400 * 30).catch(() => {});
      }
      return resolved;
    }
  } catch {}

  try {
    const rawHandle = code.trim().replace(/^@/, "");
    const cleanUser = rawHandle.toLowerCase();
    // Strictly allow only safe handle characters so PostgREST filter injection or wildcards are impossible
    if (!/^[a-z0-9_.-]{1,64}$/.test(cleanUser)) {
      return null;
    }

    const { data: eqUser } = await supabaseAdmin
      .from("users")
      .select("email")
      .eq("username", cleanUser)
      .limit(1)
      .maybeSingle();

    if (eqUser?.email) {
      const resolved = eqUser.email.toLowerCase().trim();
      l1MissedCodeCache.delete(upperCode);
      memoryCodeToEmail.set(upperCode, resolved);
      if (isRedisReady()) {
        await redisConnection.set(`agent:code:${upperCode}`, resolved, "EX", 86400 * 30).catch(() => {});
      }
      return resolved;
    }

    const handleVariants = Array.from(
      new Set([rawHandle, `@${cleanUser}`, `@${rawHandle}`].filter((v) => v && v !== cleanUser))
    );
    if (handleVariants.length > 0) {
      const variantQuery = supabaseAdmin.from("users").select("email");
      const { data: exactUser } = await (
        handleVariants.length === 1
          ? variantQuery.eq("username", handleVariants[0])
          : variantQuery.in("username", handleVariants)
      )
        .limit(1)
        .maybeSingle();

      if (exactUser?.email) {
        const resolved = exactUser.email.toLowerCase().trim();
        l1MissedCodeCache.delete(upperCode);
        memoryCodeToEmail.set(upperCode, resolved);
        if (isRedisReady()) {
          await redisConnection.set(`agent:code:${upperCode}`, resolved, "EX", 86400 * 30).catch(() => {});
        }
        return resolved;
      }
    }
  } catch {}

  // Negative cache missed lookups for 5 minutes to protect DB under invalid ref link floods
  l1MissedCodeCache.set(upperCode, Date.now() + CODE_MISS_TTL_MS);
  if (isRedisReady()) {
    await redisConnection.set(`agent:code:${upperCode}`, CODE_MISS_SENTINEL, "EX", CODE_MISS_TTL_SEC).catch(() => {});
  }
  return null;
}
