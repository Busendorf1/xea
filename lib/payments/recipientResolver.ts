import { getCachedRecipient, setCachedRecipient, type CachedRecipientInfo } from "@/lib/utils/cache";
import { decryptSensitiveField } from "@/lib/security/piiCrypto";

export interface ParsedRecipientIdentifier {
  valid: boolean;
  isEmailInput: boolean;
  rawRecipient: string;
  rawHandle: string;
  cleanSearch: string;
  error?: string;
}

export interface ResolvedRecipientDisplay {
  displayName: string;
  handle: string | null;
  hasUsername: boolean;
}

export type ResolveTransferRecipientResult =
  | {
      ok: true;
      user: CachedRecipientInfo;
      isEmailInput: boolean;
      cleanSearch: string;
    }
  | {
      ok: false;
      status: 400 | 404 | 500;
      code: "INVALID_RECIPIENT" | "RECIPIENT_NOT_FOUND" | "LOOKUP_ERROR";
      isEmailInput: boolean;
      suggestEmail: boolean;
      error: string;
    };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{2,30}$/;

function isEmailLikeValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim().replace(/^@+/, "");
  return Boolean(trimmed && (trimmed.includes("@") || EMAIL_PATTERN.test(trimmed)));
}

/**
 * Parses and validates a transfer recipient identifier (email or @username).
 */
export function parseTransferRecipientIdentifier(rawInput: unknown): ParsedRecipientIdentifier {
  const rawRecipient = String(rawInput || "").trim();
  if (!rawRecipient) {
    return {
      valid: false,
      isEmailInput: false,
      rawRecipient: "",
      rawHandle: "",
      cleanSearch: "",
      error: "Enter a recipient @username or email address.",
    };
  }

  const isEmailInput =
    rawRecipient.includes("@") && rawRecipient.includes(".") && !rawRecipient.startsWith("@");
  const rawHandle = isEmailInput ? rawRecipient : rawRecipient.replace(/^@+/, "").trim();
  const cleanSearch = isEmailInput ? rawRecipient.toLowerCase() : rawHandle.toLowerCase();

  if (isEmailInput) {
    if (cleanSearch.length > 254 || !EMAIL_PATTERN.test(cleanSearch)) {
      return {
        valid: false,
        isEmailInput: true,
        rawRecipient,
        rawHandle,
        cleanSearch,
        error: "Please enter a valid recipient email address.",
      };
    }
  } else if (!USERNAME_PATTERN.test(cleanSearch)) {
    return {
      valid: false,
      isEmailInput: false,
      rawRecipient,
      rawHandle,
      cleanSearch,
      error: "Invalid username format. Usernames must be 2-30 alphanumeric characters.",
    };
  }

  return {
    valid: true,
    isEmailInput,
    rawRecipient,
    rawHandle,
    cleanSearch,
  };
}

/**
 * Builds an actionable 404 error message without falling back to business_name.
 */
export function buildRecipientNotFoundError(isEmailInput: boolean): string {
  if (isEmailInput) {
    return "User with this email does not exist. Please check the email address and try again.";
  }
  return "Username not found. Try their email instead.";
}

/**
 * Resolves a transfer recipient at 500M+ scale via read-through Redis cache +
 * O(log N) exact B-tree / functional lower() RPC lookups (zero table scans or .ilike).
 */
export async function resolveTransferRecipientAccount(params: {
  dbClient: any;
  fallbackDbClient?: any;
  rawInput: unknown;
}): Promise<ResolveTransferRecipientResult> {
  const parsed = parseTransferRecipientIdentifier(params.rawInput);
  if (!parsed.valid) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_RECIPIENT",
      isEmailInput: parsed.isEmailInput,
      suggestEmail: !parsed.isEmailInput,
      error: parsed.error || "Invalid recipient identifier.",
    };
  }

  const { isEmailInput, rawHandle, cleanSearch } = parsed;
  const cachedRecipient = await getCachedRecipient(cleanSearch);
  if (cachedRecipient === "NOT_FOUND") {
    return {
      ok: false,
      status: 404,
      code: "RECIPIENT_NOT_FOUND",
      isEmailInput,
      suggestEmail: !isEmailInput,
      error: buildRecipientNotFoundError(isEmailInput),
    };
  }
  if (cachedRecipient && typeof cachedRecipient.email === "string" && cachedRecipient.email.includes("@")) {
    return {
      ok: true,
      user: cachedRecipient,
      isEmailInput,
      cleanSearch,
    };
  }

  const clients: any[] = [params.dbClient];
  if (params.fallbackDbClient && params.fallbackDbClient !== params.dbClient) {
    clients.push(params.fallbackDbClient);
  }

  if (isEmailInput) {
    let lastErr: any = null;
    for (const db of clients) {
      let exactUser: CachedRecipientInfo | null = null;
      let recipientFetchErr: any = null;

      try {
        const emailExactRes = await db
          .from("users")
          .select("id, email, username, firstName, lastName")
          .eq("email", cleanSearch)
          .limit(1)
          .maybeSingle();
        exactUser = emailExactRes.data;
        recipientFetchErr = emailExactRes.error;
      } catch (err) {
        recipientFetchErr = err;
      }

      if (!exactUser && typeof db.rpc === "function") {
        try {
          const rpcEmailLookup = await db.rpc("resolve_transfer_recipient", {
            p_identifier: cleanSearch,
          });
          if (!rpcEmailLookup.error) {
            const row = Array.isArray(rpcEmailLookup.data)
              ? rpcEmailLookup.data[0]
              : rpcEmailLookup.data;
            if (row && row.email) {
              exactUser = row;
              recipientFetchErr = null;
            } else if (recipientFetchErr) {
              recipientFetchErr = null;
            }
          } else if (!recipientFetchErr) {
            recipientFetchErr = rpcEmailLookup.error;
          }
        } catch (err) {
          if (!recipientFetchErr) recipientFetchErr = err;
        }
      }

      if (exactUser && typeof exactUser.email === "string" && exactUser.email.includes("@")) {
        await setCachedRecipient(cleanSearch, exactUser);
        return {
          ok: true,
          user: exactUser,
          isEmailInput,
          cleanSearch,
        };
      }
      if (!recipientFetchErr) {
        await setCachedRecipient(cleanSearch, null);
        return {
          ok: false,
          status: 404,
          code: "RECIPIENT_NOT_FOUND",
          isEmailInput,
          suggestEmail: false,
          error: buildRecipientNotFoundError(true),
        };
      }
      lastErr = recipientFetchErr;
    }

    console.error("❌ resolveTransferRecipientAccount email lookup error:", lastErr);
    return {
      ok: false,
      status: 500,
      code: "LOOKUP_ERROR",
      isEmailInput,
      suggestEmail: false,
      error: "Failed to verify recipient account. Please try again.",
    };
  }

  let lastHandleErr: any = null;
  for (const db of clients) {
    // Fast path 1: exact lowercase B-tree lookup on username
    let userByHandle: CachedRecipientInfo | null = null;
    let handleErr: any = null;

    try {
      const exactRes = await db
        .from("users")
        .select("id, email, username, firstName, lastName")
        .eq("username", cleanSearch)
        .limit(1)
        .maybeSingle();
      userByHandle = exactRes.data;
      handleErr = exactRes.error;
    } catch (err) {
      handleErr = err;
    }

    // Fast path 2: indexed lower(username) RPC (handles mixed-case & leading '@' stored usernames in O(log N))
    if (!userByHandle) {
      let rpcSucceeded = false;
      if (typeof db.rpc === "function") {
        try {
          const rpcLookup = await db.rpc("resolve_transfer_recipient", {
            p_identifier: cleanSearch,
          });
          if (!rpcLookup.error) {
            rpcSucceeded = true;
            handleErr = null;
            const row = Array.isArray(rpcLookup.data) ? rpcLookup.data[0] : rpcLookup.data;
            if (row && row.email) {
              userByHandle = row;
            }
          }
        } catch {}
      }

      if (!userByHandle && !rpcSucceeded) {
        // Pre-migration fallback: exact casing / '@' / uppercase variants via indexed .in("username", ...)
        const variants = Array.from(
          new Set(
            [
              cleanSearch,
              `@${cleanSearch}`,
              rawHandle,
              `@${rawHandle}`,
              rawHandle.toUpperCase(),
              `@${rawHandle.toUpperCase()}`,
            ].filter(Boolean)
          )
        );
        if (variants.length > 0) {
          try {
            const varRes = await db
              .from("users")
              .select("id, email, username, firstName, lastName")
              .in("username", variants)
              .limit(1)
              .maybeSingle();
            if (!varRes.error) {
              handleErr = null;
              if (varRes.data) {
                userByHandle = varRes.data;
              }
            } else if (!handleErr) {
              handleErr = varRes.error;
            }
          } catch (err) {
            if (!handleErr) handleErr = err;
          }
        }
      }
    }

    if (userByHandle && typeof userByHandle.email === "string" && userByHandle.email.includes("@")) {
      await setCachedRecipient(cleanSearch, userByHandle);
      return {
        ok: true,
        user: userByHandle,
        isEmailInput,
        cleanSearch,
      };
    }
    if (!handleErr) {
      await setCachedRecipient(cleanSearch, null);
      return {
        ok: false,
        status: 404,
        code: "RECIPIENT_NOT_FOUND",
        isEmailInput,
        suggestEmail: true,
        error: buildRecipientNotFoundError(false),
      };
    }
    lastHandleErr = handleErr;
  }

  console.error("❌ resolveTransferRecipientAccount username lookup error:", lastHandleErr);
  return {
    ok: false,
    status: 500,
    code: "LOOKUP_ERROR",
    isEmailInput,
    suggestEmail: true,
    error: "Failed to verify recipient account. Please try again.",
  };
}

function safeDecryptDisplayPart(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let candidate = trimmed;
  if (/^enc:v[12]:/i.test(trimmed)) {
    try {
      candidate = (decryptSensitiveField(trimmed) || "").trim();
    } catch {
      return "";
    }
  }
  if (!candidate || /^enc:v[12]:/i.test(candidate) || isEmailLikeValue(candidate)) {
    return "";
  }
  return candidate;
}

/**
 * Formats a privacy-safe display label for a resolved recipient without leaking their email.
 */
export function formatResolvedRecipientDisplay(
  user: CachedRecipientInfo,
  isEmailInput: boolean
): ResolvedRecipientDisplay {
  const rawUname = typeof user.username === "string" ? user.username.trim().replace(/^@+/, "") : "";
  const hasUsername = Boolean(rawUname && !isEmailLikeValue(rawUname));
  const handle = hasUsername ? `@${rawUname}` : null;

  const first = safeDecryptDisplayPart(user.firstName);
  const meaningfulFirst = first && first.toLowerCase() !== "user" ? first : "";
  const displayName =
    meaningfulFirst || handle || (isEmailInput ? "Verified Paayh User" : "Paayh User");

  return {
    displayName,
    handle,
    hasUsername,
  };
}
