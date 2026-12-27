/**
 * Compact, zero-dependency Bloom filter for feed candidate pre-filtering at 500M+ users.
 *
 * IMPORTANT CONTRACT:
 *  - STRICTLY for fast feed candidate pre-filtering:
 *      - `mightContain(id) === false` => **definitely NOT seen** (zero false negatives guaranteed).
 *      - `mightContain(id) === true`  => **probably seen**; MUST confirm authoritative frequency caps
 *        & earn eligibility via `user:freq_lifetime` / PostgreSQL `ad_impressions` (Rec #15 / Rec #18).
 *  - NEVER use a Bloom filter as the authoritative store for billing, payouts, or frequency caps.
 *
 * Serialization format (compact binary header + packed bitset bytes, Edge/Node safe):
 *   byte 0:      version (0x01)
 *   bytes 1..4:  bitCount (uint32 big-endian)
 *   byte 5:      hashCount (uint8, 1..16)
 *   bytes 6..N:  packed bitset (`ceil(bitCount / 8)` bytes)
 */

const BLOOM_HEADER_BYTES = 6;
const BLOOM_FORMAT_VERSION = 1;
const MAX_BIT_COUNT = 16 * 1024 * 1024 * 8; // 16 MiB hard cap
const MIN_HASH_COUNT = 1;
const MAX_HASH_COUNT = 16;

export interface OptimalBloomParams {
  bitCount: number;
  byteCount: number;
  hashCount: number;
  expectedFpr: number;
}

export interface FleetBloomMemoryEstimate {
  bytesPerUser: number;
  headerBytesPerUser: number;
  totalBytes: number;
  totalGb: number;
  rawUuidSetBytesPerUser: number;
  rawUuidSetTotalGb: number;
  savingsRatio: number;
  bitCount: number;
  hashCount: number;
  expectedFpr: number;
}

/**
 * Validates and computes optimal Bloom filter dimensions for `expectedItems` and `targetFpr`.
 * Uses `m = -n * ln(p) / (ln 2)^2` and `k = round((m / n) * ln 2)`.
 */
export function calculateOptimalBloomParams(
  expectedItems: number,
  targetFpr: number
): OptimalBloomParams {
  if (!Number.isFinite(expectedItems) || expectedItems <= 0) {
    throw new RangeError("expectedItems must be a positive finite number");
  }
  if (!Number.isFinite(targetFpr) || targetFpr <= 0 || targetFpr >= 1) {
    throw new RangeError("targetFpr must be strictly between 0 and 1");
  }

  const ln2 = Math.LN2;
  const rawBits = (-expectedItems * Math.log(targetFpr)) / (ln2 * ln2);
  const byteCount = Math.max(1, Math.ceil(rawBits / 8));
  const bitCount = byteCount * 8;
  if (bitCount > MAX_BIT_COUNT) {
    throw new RangeError(`Calculated bitCount (${bitCount}) exceeds maximum ${MAX_BIT_COUNT}`);
  }

  const rawHashes = Math.round((bitCount / expectedItems) * ln2);
  const hashCount = Math.max(MIN_HASH_COUNT, Math.min(MAX_HASH_COUNT, rawHashes));
  const expectedFpr = estimateBloomFpr(bitCount, hashCount, expectedItems);

  return { bitCount, byteCount, hashCount, expectedFpr };
}

/**
 * Theoretical false-positive probability: `(1 - e^(-k * n / m))^k`.
 */
export function estimateBloomFpr(
  bitCount: number,
  hashCount: number,
  itemCount: number
): number {
  if (!Number.isFinite(bitCount) || bitCount <= 0) {
    throw new RangeError("bitCount must be a positive finite number");
  }
  if (!Number.isFinite(hashCount) || hashCount < MIN_HASH_COUNT || hashCount > MAX_HASH_COUNT) {
    throw new RangeError(`hashCount must be between ${MIN_HASH_COUNT} and ${MAX_HASH_COUNT}`);
  }
  if (!Number.isFinite(itemCount) || itemCount < 0) {
    throw new RangeError("itemCount must be a non-negative finite number");
  }
  if (itemCount === 0) return 0;
  return Math.pow(1 - Math.exp((-hashCount * itemCount) / bitCount), hashCount);
}

/**
 * Fleet-wide memory estimate comparing a compact Bloom filter vs raw 36-byte UUID string entries.
 */
export function estimateFleetBloomMemoryBytes(
  userCount: number,
  itemsPerUser: number,
  targetFpr = 0.0082
): FleetBloomMemoryEstimate {
  if (!Number.isFinite(userCount) || userCount <= 0) {
    throw new RangeError("userCount must be a positive finite number");
  }
  const params = calculateOptimalBloomParams(itemsPerUser, targetFpr);
  const bytesPerUser = params.byteCount;
  const totalBytes = bytesPerUser * userCount;
  const rawUuidSetBytesPerUser = Math.ceil(itemsPerUser) * 36;
  const rawTotalBytes = rawUuidSetBytesPerUser * userCount;
  const gib = 1024 * 1024 * 1024;
  return {
    bytesPerUser,
    headerBytesPerUser: BLOOM_HEADER_BYTES,
    totalBytes,
    totalGb: totalBytes / gib,
    rawUuidSetBytesPerUser,
    rawUuidSetTotalGb: rawTotalBytes / gib,
    savingsRatio: rawUuidSetBytesPerUser / bytesPerUser,
    bitCount: params.bitCount,
    hashCount: params.hashCount,
    expectedFpr: params.expectedFpr,
  };
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function murmurMix32(input: string, seed = 0x9e3779b9): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    let k = input.charCodeAt(i);
    k = Math.imul(k, 0xcc9e2d51) >>> 0;
    k = ((k << 15) | (k >>> 17)) >>> 0;
    k = Math.imul(k, 0x1b873593) >>> 0;
    h ^= k;
    h = ((h << 13) | (h >>> 19)) >>> 0;
    h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  h ^= input.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof b64 !== "string" || b64.length === 0) {
    throw new Error("Base64 Bloom payload must be a non-empty string");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new Error("Invalid base64 Bloom payload");
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function normalizeItem(item: string): string {
  if (typeof item !== "string") {
    throw new TypeError("Bloom filter item must be a string");
  }
  const trimmed = item.trim().toLowerCase();
  if (!trimmed) {
    throw new RangeError("Bloom filter item must be a non-empty string");
  }
  return trimmed;
}

export class CompactBloomFilter {
  readonly bitCount: number;
  readonly hashCount: number;
  readonly byteCount: number;
  private readonly bits: Uint8Array;

  constructor(bitCount: number, hashCount: number, existingBits?: Uint8Array) {
    if (!Number.isInteger(bitCount) || bitCount <= 0 || bitCount > MAX_BIT_COUNT) {
      throw new RangeError(`bitCount must be an integer between 1 and ${MAX_BIT_COUNT}`);
    }
    if (
      !Number.isInteger(hashCount) ||
      hashCount < MIN_HASH_COUNT ||
      hashCount > MAX_HASH_COUNT
    ) {
      throw new RangeError(
        `hashCount must be an integer between ${MIN_HASH_COUNT} and ${MAX_HASH_COUNT}`
      );
    }

    this.bitCount = bitCount;
    this.hashCount = hashCount;
    this.byteCount = Math.ceil(bitCount / 8);

    if (existingBits) {
      if (existingBits.byteLength !== this.byteCount) {
        throw new RangeError(
          `existingBits length (${existingBits.byteLength}) does not match expected byteCount (${this.byteCount})`
        );
      }
      this.bits = new Uint8Array(existingBits);
    } else {
      this.bits = new Uint8Array(this.byteCount);
    }
  }

  /**
   * Creates a filter sized optimally for `expectedItems` and `targetFpr` (default ~0.82% FPR / ~10 bits/item).
   */
  static forCapacity(expectedItems: number, targetFpr = 0.0082): CompactBloomFilter {
    const params = calculateOptimalBloomParams(expectedItems, targetFpr);
    return new CompactBloomFilter(params.bitCount, params.hashCount);
  }

  /**
   * Inserts an ad/content identifier into the filter.
   */
  add(item: string): void {
    const norm = normalizeItem(item);
    const h1 = fnv1a32(norm);
    const h2 = (murmurMix32(norm) | 1) >>> 0;
    for (let i = 0; i < this.hashCount; i++) {
      const bitIndex = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      this.bits[bitIndex >>> 3] |= 1 << (bitIndex & 7);
    }
  }

  /**
   * Returns `false` if `item` was DEFINITELY never added (0% false negative rate).
   * Returns `true` if `item` was PROBABLY added — caller must confirm exact cap in authoritative store.
   */
  mightContain(item: string): boolean {
    const norm = normalizeItem(item);
    const h1 = fnv1a32(norm);
    const h2 = (murmurMix32(norm) | 1) >>> 0;
    for (let i = 0; i < this.hashCount; i++) {
      const bitIndex = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      if ((this.bits[bitIndex >>> 3] & (1 << (bitIndex & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  /**
   * Bitwise OR merge of another filter with identical dimensions.
   */
  merge(other: CompactBloomFilter): void {
    if (other.bitCount !== this.bitCount || other.hashCount !== this.hashCount) {
      throw new RangeError("Cannot merge Bloom filters with different bitCount or hashCount");
    }
    for (let i = 0; i < this.bits.length; i++) {
      this.bits[i] |= other.bits[i];
    }
  }

  /**
   * Returns the number of bits currently set to 1.
   */
  popCount(): number {
    let total = 0;
    for (let i = 0; i < this.bits.length; i++) {
      let b = this.bits[i];
      while (b !== 0) {
        b &= b - 1;
        total++;
      }
    }
    return total;
  }

  fillRatio(): number {
    return this.popCount() / this.bitCount;
  }

  /**
   * Estimates unique item cardinality: `-(m / k) * ln(1 - X / m)`.
   */
  estimatedCount(): number {
    const setBits = this.popCount();
    if (setBits === 0) return 0;
    if (setBits >= this.bitCount) return Infinity;
    return -(this.bitCount / this.hashCount) * Math.log(1 - setBits / this.bitCount);
  }

  /**
   * Serializes header + bitset into a compact `Uint8Array`.
   */
  toBytes(): Uint8Array {
    const out = new Uint8Array(BLOOM_HEADER_BYTES + this.byteCount);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    out[0] = BLOOM_FORMAT_VERSION;
    view.setUint32(1, this.bitCount, false);
    out[5] = this.hashCount;
    out.set(this.bits, BLOOM_HEADER_BYTES);
    return out;
  }

  /**
   * Returns raw bitset bytes without the 6-byte header (for Redis `GETRANGE`/`SETBIT` storage).
   */
  rawBits(): Uint8Array {
    return new Uint8Array(this.bits);
  }

  /**
   * Encodes header + bitset as compact Base64.
   */
  toBase64(): string {
    return bytesToBase64(this.toBytes());
  }

  static fromBytes(bytes: Uint8Array): CompactBloomFilter {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < BLOOM_HEADER_BYTES + 1) {
      throw new RangeError("Serialized Bloom filter bytes are too short");
    }
    const version = bytes[0];
    if (version !== BLOOM_FORMAT_VERSION) {
      throw new RangeError(`Unsupported Bloom filter format version: ${version}`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bitCount = view.getUint32(1, false);
    const hashCount = bytes[5];
    const expectedByteLen = BLOOM_HEADER_BYTES + Math.ceil(bitCount / 8);
    if (bytes.byteLength !== expectedByteLen) {
      throw new RangeError(
        `Serialized Bloom filter length mismatch: got ${bytes.byteLength}, expected ${expectedByteLen}`
      );
    }
    return new CompactBloomFilter(
      bitCount,
      hashCount,
      bytes.subarray(BLOOM_HEADER_BYTES, expectedByteLen)
    );
  }

  static fromBase64(b64: string): CompactBloomFilter {
    return CompactBloomFilter.fromBytes(base64ToBytes(b64));
  }
}

/**
 * Feature-flagged rollout gate (`USE_SEEN_BLOOM_FILTER=true`) for Bloom-filter pre-filtering.
 *
 * IMPORTANT: Raw Redis UUID sets (`seen:ads:<email>`, `user:freq_lifetime:<email>`) MUST remain
 * authoritative for ad frequency caps, pacing, and earn eligibility until a dual-write backfill
 * populates `seen:bloom:<email>` for all active users. Do NOT silently drop exactness.
 */
export function isSeenBloomFilterEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return String(env.USE_SEEN_BLOOM_FILTER || "").trim().toLowerCase() === "true";
}

export function buildSeenBloomFilterKey(emailKey: string): string {
  return `seen:bloom:${String(emailKey || "").toLowerCase().trim()}`;
}

/**
 * Safe pre-filter helper: returns `false` ONLY when the feature flag is enabled AND a hydrated
 * Bloom filter definitively proves `adId` was never seen. In all other cases returns `true`
 * so the caller confirms exactness against `seen:ads:` / `user:freq_lifetime:` / Postgres.
 */
export function mightHaveSeenAdWithBloomFallback(
  filter: CompactBloomFilter | null | undefined,
  adId: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!isSeenBloomFilterEnabled(env) || !filter || !adId) {
    return true;
  }
  try {
    return filter.mightContain(adId);
  } catch {
    return true;
  }
}
