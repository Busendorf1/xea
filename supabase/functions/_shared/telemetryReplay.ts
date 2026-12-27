/**
 * Shared full-trajectory normalized telemetry replay fingerprint helper for Edge Functions.
 *
 * Produces byte-for-byte identical keys to Web `lib/earn/pohValidator.ts`
 * (`buildTelemetryReplayKeySet` -> `used:telemetry:<email>:<sha256>` + `used:telemetry:global:<sha256>`
 * + fixed-grid `r1` resampled signatures for multi-point gestures).
 */
export interface EdgeTelemetryReplayKeys {
  primary: string;
  coarse: string;
  extraKeys: string[];
}

function buildEdgeResampledTelemetrySignature(
  adId: string,
  safePoints: Array<{ x: number; y: number; t: number; p: number; mode: string }>,
): string {
  const totalLen = safePoints.length;
  if (totalLen < 6) return "";
  const first = safePoints[0];
  const last = safePoints[totalLen - 1];
  const mode = first.mode || "swipe";
  const durationMs = Math.max(0, last.t - first.t);

  const stations = 8;
  const encoded: string[] = [];
  for (let s = 0; s < stations; s++) {
    const u = s / (stations - 1);
    const targetT = first.t + u * durationMs;
    let pLo = safePoints[0];
    let pHi = safePoints[totalLen - 1];
    if (durationMs > 0) {
      for (let i = 0; i < totalLen - 1; i++) {
        if (safePoints[i].t <= targetT && safePoints[i + 1].t >= targetT) {
          pLo = safePoints[i];
          pHi = safePoints[i + 1];
          break;
        }
      }
    } else {
      const pos = u * (totalLen - 1);
      pLo = safePoints[Math.floor(pos)];
      pHi = safePoints[Math.min(totalLen - 1, Math.ceil(pos))];
    }
    const spanT = pHi.t - pLo.t;
    const frac = spanT > 0 ? Math.max(0, Math.min(1, (targetT - pLo.t) / spanT)) : 0;
    const x = pLo.x + (pHi.x - pLo.x) * frac;
    const y = pLo.y + (pHi.y - pLo.y) * frac;
    const p = pLo.p + (pHi.p - pLo.p) * frac;
    encoded.push(
      `${Math.round((x - first.x) / 16)},${Math.round((y - first.y) / 16)},${Math.round(p * 4)}`,
    );
  }
  const durationBucket = Math.round(durationMs / 150);
  return `${String(adId)}::${mode}::r1::d=${durationBucket}::${encoded.join("|")}`;
}

/**
 * Computes the fine full-trajectory replay key (`primary`), the translation- &
 * timing-invariant coarse shape replay key (`coarse`, empty for `n <= 2`), and
 * cross-account (`used:telemetry:global:*`) + fixed-grid resampled (`r1`) keys
 * (`extraKeys`) matching Web `lib/earn/pohValidator.ts`.
 */
export async function buildEdgeTelemetryReplayKeys(
  cleanEmail: string,
  adId: string,
  rawVectors: unknown,
): Promise<EdgeTelemetryReplayKeys> {
  if (!cleanEmail || !adId || !Array.isArray(rawVectors) || rawVectors.length === 0) {
    return { primary: "", coarse: "", extraKeys: [] };
  }
  const safePoints = rawVectors.map((rawPt) => {
    const pt = (rawPt && typeof rawPt === "object" ? rawPt : {}) as Record<string, unknown>;
    return {
      x: Number.isFinite(Number(pt.x)) ? Number(pt.x) : 0,
      y: Number.isFinite(Number(pt.y)) ? Number(pt.y) : 0,
      t: Number.isFinite(Number(pt.t)) ? Number(pt.t) : 0,
      p: Number.isFinite(Number(pt.p)) ? Number(pt.p) : 0.5,
      mode: typeof pt.mode === "string" ? pt.mode : "",
    };
  });
  const totalLen = safePoints.length;
  const maxFingerprintPoints = 64;
  let sampled = safePoints;
  if (totalLen > maxFingerprintPoints) {
    sampled = [];
    for (let i = 0; i < maxFingerprintPoints; i++) {
      const idx = Math.round((i * (totalLen - 1)) / (maxFingerprintPoints - 1));
      sampled.push(safePoints[idx]);
    }
  }
  const first = safePoints[0];
  const last = safePoints[totalLen - 1];
  const mode = first.mode || (totalLen <= 3 ? "tap" : "swipe");
  const durationMs = Math.max(0, last.t - first.t);
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (let i = 1; i < totalLen; i++) {
    const pt = safePoints[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const sha256Hex = async (input: string): Promise<string> => {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  };

  let normalizedSig: string;
  let coarseSig = "";
  let resampledSig = "";
  const isMultiPoint = totalLen >= 3;
  const hasSpatialSpread = maxX - minX >= 8 || maxY - minY >= 8;

  if (totalLen <= 2) {
    const originBucket = `${Math.round(first.x / 32)},${Math.round(first.y / 32)}`;
    const boundsBucket = `${Math.round((maxX - minX) / 8)},${Math.round((maxY - minY) / 8)}`;
    const durationBucket = Math.round(durationMs / 25);
    const encodedPoints = sampled
      .map(
        (pt) =>
          `${Math.round((pt.x - first.x) / 8)},${Math.round((pt.y - first.y) / 8)},${Math.round(pt.p * 10)},${Math.round(Math.max(0, pt.t - first.t) / 25)}`,
      )
      .join("|");
    normalizedSig = `${adId}::${mode}::n=${totalLen}::d=${durationBucket}::o=${originBucket}::b=${boundsBucket}::${encodedPoints}`;
  } else {
    const boundsBucket = `${Math.round((maxX - minX) / 4)},${Math.round((maxY - minY) / 4)}`;
    const durationBucket = Math.round(durationMs / 100);
    const encodedPoints = sampled
      .map((pt) => {
        const relT = Math.max(0, pt.t - first.t);
        const timeBin = durationMs > 0 ? Math.round((relT / durationMs) * 10) : 0;
        return `${Math.round((pt.x - first.x) / 4)},${Math.round((pt.y - first.y) / 4)},${Math.round(pt.p * 10)},${timeBin}`;
      })
      .join("|");
    normalizedSig = `${adId}::${mode}::n=${totalLen}::d=${durationBucket}::b=${boundsBucket}::${encodedPoints}`;
    const encodedShape = sampled
      .map(
        (pt) =>
          `${Math.round((pt.x - first.x) / 4)},${Math.round((pt.y - first.y) / 4)},${Math.round(pt.p * 10)}`,
      )
      .join("|");
    coarseSig = `${adId}::${mode}::c1::n=${totalLen}::b=${boundsBucket}::${encodedShape}`;
    resampledSig = buildEdgeResampledTelemetrySignature(adId, safePoints);
  }
  try {
    const [primaryHash, coarseHash, resampledHash] = await Promise.all([
      sha256Hex(normalizedSig),
      coarseSig ? sha256Hex(coarseSig) : Promise.resolve(""),
      resampledSig ? sha256Hex(resampledSig) : Promise.resolve(""),
    ]);
    const extraKeys: string[] = [];
    if (isMultiPoint && primaryHash) {
      extraKeys.push(`used:telemetry:global:${primaryHash}`);
      if (coarseHash && hasSpatialSpread) {
        extraKeys.push(`used:telemetry:global:${coarseHash}`);
      }
      if (resampledHash) {
        extraKeys.push(`used:telemetry:${cleanEmail}:${resampledHash}`);
        if (hasSpatialSpread) {
          extraKeys.push(`used:telemetry:global:${resampledHash}`);
        }
      }
    }
    return {
      primary: primaryHash ? `used:telemetry:${cleanEmail}:${primaryHash}` : "",
      coarse: coarseHash ? `used:telemetry:${cleanEmail}:${coarseHash}` : "",
      extraKeys: extraKeys.filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx),
    };
  } catch {
    return { primary: "", coarse: "", extraKeys: [] };
  }
}

export async function buildEdgeTelemetryReplayKey(
  cleanEmail: string,
  adId: string,
  rawVectors: unknown,
): Promise<string> {
  const { primary } = await buildEdgeTelemetryReplayKeys(cleanEmail, adId, rawVectors);
  return primary;
}
