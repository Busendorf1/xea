export { validatePayableResource, type ResourceValidationResult } from "./paymentValidation.ts";
export { activatePaidResource } from "./paymentResourceActivator.ts";

/**
 * Executes atomic wallet deduction via `deduct_wallet_atomic` / `spend_wallet_balance_atomic`.
 */
export async function deductWalletAtomic(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  userEmail: string,
  amount: number,
  reason: string,
  reference: string,
): Promise<{ success: boolean; alreadyProcessed?: boolean; newBalance?: number; error?: string }> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const payload = {
    p_user_email: cleanEmail,
    p_amount: Math.round(amount * 100) / 100,
    p_reason: reason,
    p_reference: reference,
  };

  let { data, error } = await supabaseAdmin.rpc("deduct_wallet_atomic", payload);
  if (error) {
    const fallback = await supabaseAdmin.rpc("spend_wallet_balance_atomic", payload);
    data = fallback.data;
    error = fallback.error;
  }

  if (error || !data?.success) {
    return {
      success: false,
      error: data?.error || error?.message || "Wallet deduction failed.",
    };
  }
  return {
    success: true,
    alreadyProcessed: Boolean(data.already_processed),
    newBalance: Number(data.new_balance ?? 0),
  };
}

/**
 * Executes atomic wallet refund via `refund_wallet_atomic` / `refund_wallet_deduction_atomic`.
 */
export async function refundWalletAtomic(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  userEmail: string,
  amount: number,
  reason: string,
  reference: string,
): Promise<{ success: boolean; newBalance?: number; error?: string }> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const payload = {
    p_user_email: cleanEmail,
    p_amount: Math.round(amount * 100) / 100,
    p_reason: reason,
    p_reference: reference,
  };

  let { data, error } = await supabaseAdmin.rpc("refund_wallet_atomic", payload);
  if (error) {
    const fallback = await supabaseAdmin.rpc("refund_wallet_deduction_atomic", payload);
    data = fallback.data;
    error = fallback.error;
  }

  if (error || !data?.success) {
    return {
      success: false,
      error: data?.error || error?.message || "Wallet refund failed.",
    };
  }
  return {
    success: true,
    newBalance: Number(data.new_balance ?? 0),
  };
}
