// Two-Phase Atomic Lua Scripts (Redis Cluster single-slot safe when baseKey carries `{hash_tag}`):
// 1. Move active buffer to a dedicated processing key atomically and register it in KEYS[3] SET index
export const LUA_RENAME_TO_PROCESSING = `
  local exists = redis.call('EXISTS', KEYS[1])
  if exists == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    if KEYS[3] and KEYS[3] ~= '' then
      redis.call('SADD', KEYS[3], KEYS[2])
    end
    return redis.call('HGETALL', KEYS[2])
  end
  return {}
`;

// 2. Rollback script: re-merge remaining in-flight counts back to active buffer, DEL, and SREM from index
export const LUA_RESTORE_PROCESSING_BUFFER = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;

// 3. Selective rollback script: Restore only fields NOT listed in ARGV (committed fields whose HDEL failed)
// so uncommitted items are preserved without double-counting already-committed items.
export const LUA_RESTORE_EXCEPT_FIELDS = `
  local skip = {}
  for i = 1, #ARGV do
    skip[ARGV[i]] = true
  end
  local inFlight = redis.call('HGETALL', KEYS[1])
  local restored = 0
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      local field = inFlight[i]
      if not skip[field] then
        redis.call('HINCRBY', KEYS[2], field, tonumber(inFlight[i+1]))
        restored = restored + 1
      end
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return restored
`;

export function isAmbiguousRpcError(err: unknown): boolean {
  const errMsg = String((err as any)?.message || err || "").toLowerCase();
  const code = String((err as any)?.code || "").toLowerCase();
  return (
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnaborted" ||
    code === "57014" ||
    errMsg.includes("timeout") ||
    errMsg.includes("timed out") ||
    errMsg.includes("fetch failed") ||
    errMsg.includes("connection") ||
    errMsg.includes("network") ||
    errMsg.includes("aborted")
  );
}

export class HdelAckError extends Error {
  readonly metric: string;
  readonly processingKey: string;
  readonly remainingFields: string[];

  constructor(metric: string, processingKey: string, remainingFields: string[]) {
    super(
      `Committed chunk HDEL failed for ${metric} (${processingKey}); refusing full rollback to avoid double-count`
    );
    this.name = "HdelAckError";
    this.metric = metric;
    this.processingKey = processingKey;
    this.remainingFields = remainingFields;
  }
}

export class FlushAbortedError extends Error {
  readonly metric: string;

  constructor(metric: string) {
    super(`Flush aborted due to lock loss during ${metric}`);
    this.name = "FlushAbortedError";
    this.metric = metric;
  }
}

export interface HdelChunkResult {
  ok: boolean;
  partial: boolean;
  removed: number;
  remainingFields: string[];
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isBatchRpcSupportedResponse(
  res: { data?: unknown; error?: unknown } | null | undefined
): boolean {
  if (!res || res.error) return false;
  if (Array.isArray(res.data)) return true;
  if (
    res.data &&
    typeof res.data === "object" &&
    ("updated_count" in res.data || "success" in res.data)
  ) {
    return true;
  }
  return false;
}
