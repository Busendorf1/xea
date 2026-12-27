export { validatePayableResource, type ResourceValidationResult } from "./paymentValidation.ts";
export { activatePaidResource } from "./paymentResourceActivator.ts";

function isMissingRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "").trim();
  if (code === "42883" || code === "PGRST202") return true;
  if (code) return false;
  const msg = String(anyErr.message || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    (msg.includes("function ") && msg.includes("does not exist"))
  );
}

/**
 * Executes atomic wallet deduction via `deduct_wallet_atomic`, falling back to
 * `spend_wallet_balance_atomic` strictly when the RPC is missing (42883/PGRST202).
 */
export async function deductWalletAtomic(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  userEmail: string,
  amount: number,
  reason: string,
  reference: string,
): Promise<{
  success: boolean;
  alreadyProcessed?: boolean;
  newBalance?: number;
  code?: string;
  error?: string;
  rpcFailed?: boolean;
}> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const payload = {
    p_user_email: cleanEmail,
    p_amount: Math.round(amount * 100) / 100,
    p_reason: reason,
    p_reference: reference,
  };

  let { data, error } = await supabaseAdmin.rpc("deduct_wallet_atomic", payload);
  if (error && isMissingRpcError(error)) {
    const fallback = await supabaseAdmin.rpc("spend_wallet_balance_atomic", payload);
    data = fallback.data;
    error = fallback.error;
  }

  if (error || data?.success !== true) {
    const rpcFailed = Boolean(error || !data || data.success !== false);
    return {
      success: false,
      code:
        typeof data?.code === "string"
          ? data.code
          : typeof error?.code === "string"
            ? error.code
            : rpcFailed
              ? "RPC_ERROR"
              : undefined,
      error: data?.error || error?.message || "Wallet deduction failed.",
      ...(rpcFailed ? { rpcFailed: true } : {}),
    };
  }
  return {
    success: true,
    alreadyProcessed: Boolean(data.already_processed),
    newBalance: Number(data.new_balance ?? 0),
  };
}

/**
 * Executes atomic wallet refund via `refund_wallet_atomic`, falling back to
 * `refund_wallet_deduction_atomic` strictly when the RPC is missing (42883/PGRST202).
 */
export async function refundWalletAtomic(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  userEmail: string,
  amount: number,
  reason: string,
  reference: string,
): Promise<{
  success: boolean;
  alreadyProcessed?: boolean;
  newBalance?: number;
  code?: string;
  error?: string;
  rpcFailed?: boolean;
}> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const payload = {
    p_user_email: cleanEmail,
    p_amount: Math.round(amount * 100) / 100,
    p_reason: reason,
    p_reference: reference,
  };

  let { data, error } = await supabaseAdmin.rpc("refund_wallet_atomic", payload);
  if (error && isMissingRpcError(error)) {
    const fallback = await supabaseAdmin.rpc("refund_wallet_deduction_atomic", payload);
    data = fallback.data;
    error = fallback.error;
  }

  if (error || data?.success !== true) {
    const rpcFailed = Boolean(error || !data || data.success !== false);
    return {
      success: false,
      code:
        typeof data?.code === "string"
          ? data.code
          : typeof error?.code === "string"
            ? error.code
            : rpcFailed
              ? "RPC_ERROR"
              : undefined,
      error: data?.error || error?.message || "Wallet refund failed.",
      ...(rpcFailed ? { rpcFailed: true } : {}),
    };
  }
  return {
    success: true,
    alreadyProcessed: Boolean(data.already_processed),
    newBalance: Number(data.new_balance ?? 0),
  };
}
