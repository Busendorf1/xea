import crypto from "crypto";
import { KinematicVector } from "./kinematicsEvaluator";
import { POH_PROOF_PREFIX_V2 } from "./cnsa2Crypto";

/**
 * Proof of Human Cryptographic Attestation Engine (NSA CNSA 2.0 SHA-384 / HMAC-SHA-384).
 *
 * Seals physical motor telemetry vectors into an unforgeable HMAC-SHA-384 signature,
 * binding the client's physical interaction directly to the server-issued ad impression token.
 * Maintains 100% backward compatibility with legacy unprefixed HMAC-SHA-256 proofs.
 */

export interface InteractionProofPayload {
  adId: string;
  email: string;
  servedAt: number | string;
  completedAt: number | string;
  telemetryDigest: string;
}

/**
 * Computes a deterministic CNSA 2.0 SHA-384 digest of kinematic coordinate vectors.
 */
export function computeTelemetryDigest(vectors: KinematicVector[]): string {
  if (!vectors || vectors.length === 0) return "empty_telemetry";
  // Compact representation: "x,y,t|x,y,t|..."
  const rawString = vectors
    .map((v) => `${Math.round(v.x * 10) / 10},${Math.round(v.y * 10) / 10},${Math.round(v.t)}`)
    .join("|");
  return crypto.createHash("sha384").update(rawString).digest("hex");
}

/**
 * Generates a CNSA 2.0 HMAC-SHA-384 interaction proof token (`poh:v2:<96-hex>`).
 */
export function generateInteractionProof(
  payload: InteractionProofPayload,
  secretKey: string
): string {
  const emailNorm = (payload.email || "").toLowerCase().trim();
  const canonicalString = `${payload.adId}:${emailNorm}:${payload.servedAt}:${payload.completedAt}:${payload.telemetryDigest}`;
  const sig = crypto.createHmac("sha384", secretKey).update(canonicalString).digest("hex");
  return `${POH_PROOF_PREFIX_V2}${sig}`;
}

/**
 * Verifies that the provided interaction proof token matches the canonical telemetry.
 * Supports both CNSA 2.0 `poh:v2:` (HMAC-SHA-384) and legacy unprefixed HMAC-SHA-256 tokens.
 */
export function verifyInteractionProof(
  payload: InteractionProofPayload,
  proofToken: string,
  secretKey: string
): boolean {
  if (!proofToken || typeof proofToken !== "string") return false;
  const emailNorm = (payload.email || "").toLowerCase().trim();
  const canonicalString = `${payload.adId}:${emailNorm}:${payload.servedAt}:${payload.completedAt}:${payload.telemetryDigest}`;

  if (proofToken.startsWith(POH_PROOF_PREFIX_V2)) {
    const providedHex = proofToken.slice(POH_PROOF_PREFIX_V2.length);
    const expectedBuf = crypto.createHmac("sha384", secretKey).update(canonicalString).digest();
    try {
      const providedBuf = Buffer.from(providedHex, "hex");
      return (
        providedBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(providedBuf, expectedBuf)
      );
    } catch {
      return false;
    }
  }

  // Legacy unprefixed HMAC-SHA-256 verification
  const legacyExpectedBuf = crypto.createHmac("sha256", secretKey).update(canonicalString).digest();
  try {
    const providedBuf = Buffer.from(proofToken, "hex");
    return (
      providedBuf.length === legacyExpectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, legacyExpectedBuf)
    );
  } catch {
    return false;
  }
}
