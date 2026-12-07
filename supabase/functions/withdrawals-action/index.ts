import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getUserCurrencyEdge } from "../_shared/adPricing.ts";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  AFFILIATE_EMAILS,
  computePhoneHash,
  errorResponse,
  handleCorsOptions,
  jsonResponse,
  withCors,
} from "../_shared/cors.ts";
import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { deductWalletAtomic, refundWalletAtomic } from "../_shared/paymentActivation.ts";
import {
  calculateTransferFee,
  getActiveGateway,
  initiatePayoutWithProvider,
  listBanksWithProvider,
  resolveBankAccountWithProvider,
} from "../_shared/payoutProvider.ts";
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";

function normalizeLast10Digits(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "banks").toLowerCase().trim();

    // Require JWT authentication BEFORE banks, resolve, and initiate actions
    const verifiedEmail = await getVerifiedUserEmail(req);
    if (!verifiedEmail) {
      return withCors(errorResponse("Please sign in again to continue.", 401), req);
    }

    const requestedEmail = (
      req.headers.get("x-user-email") || String(body?.email || "")
    )
      .toLowerCase()
      .trim();

    if (
      verifiedEmail !== "service_role" &&
      requestedEmail &&
      verifiedEmail !== requestedEmail
    ) {
      return withCors(errorResponse("Session mismatch. Please sign in again.", 403), req);
    }

    const cleanEmail =
      verifiedEmail === "service_role" ? requestedEmail : verifiedEmail;
    if (!cleanEmail) {
      return withCors(errorResponse("Authentication required.", 401), req);
    }

    if (verifiedEmail !== "service_role") {
      const blockStatus = await checkAccountBlockedEdge(supabase, cleanEmail);
      if (blockStatus.blocked) {
        return withCors(
          errorResponse(
            blockStatus.message || "Your account is currently blocked from accessing Paayh.",
            403,
            {
              code: "ACCOUNT_BLOCKED",
              blocked: true,
              blockType: blockStatus.blockType || "permanent",
              blockedUntil: blockStatus.blockedUntil ?? null,
              reason: blockStatus.reason ?? null,
            },
          ),
          req,
        );
      }
    }

    // Per-user rate limiting across all withdrawal actions
    const rateLimits: Record<string, { limit: number; windowSec: number }> = {
      banks: { limit: 30, windowSec: 60 },
      resolve: { limit: 15, windowSec: 60 },
      initiate: { limit: 5, windowSec: 60 },
    };
    const rlCfg = rateLimits[action] || { limit: 20, windowSec: 60 };
    const rl = await checkEdgeRateLimit(
      `withdrawals:${action}:${cleanEmail}`,
      rlCfg.limit,
      rlCfg.windowSec,
    );
    if (!rl.allowed) {
      return withCors(
        errorResponse("Too many requests. Please wait a moment and try again.", 429, {
          retryAfter: rl.retryAfter,
        }),
        req,
      );
    }

    if (action === "banks") {
      const res = await listBanksWithProvider();
      if (!res.success) {
        return withCors(errorResponse(res.error || "Unable to fetch bank list.", 503), req);
      }
      return withCors(jsonResponse({ provider: res.provider, banks: res.banks }), req);
    }

    if (action === "resolve") {
      const accountNumber = String(body?.accountNumber || body?.account_number || "").trim();
      const bankCode = String(body?.bankCode || body?.bank_code || "").trim();
      if (!/^\d{10}$/.test(accountNumber) || !bankCode) {
        return withCors(
          errorResponse("Valid 10-digit account number and bank code are required.", 400),
          req,
        );
      }
      const res = await resolveBankAccountWithProvider(accountNumber, bankCode);
      if (!res.success) {
        return withCors(
          errorResponse(
            res.error || "Could not verify bank account. Please check the account number and bank.",
            400,
          ),
          req,
        );
      }
      const rawResolvedName = String(res.account_name || "").trim();
      const safeResolvedName =
        rawResolvedName && !/enc:v[12]:/i.test(rawResolvedName)
          ? rawResolvedName
          : "VERIFIED ACCOUNT HOLDER";
      return withCors(
        jsonResponse({
          provider: res.provider,
          account_number: res.account_number,
          account_name: safeResolvedName,
          accountName: safeResolvedName,
        }),
        req,
      );
    }

    if (action === "initiate") {
      const amount = Math.round(Number(body?.amount || 0) * 100) / 100;
      const bankCode = String(body?.bankCode || body?.bank_code || "").trim();
      const accountNumber = String(body?.accountNumber || body?.account_number || "").trim();
      const bankName = String(body?.bankName || body?.bank_name || "").trim();
      const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;
      const walletUnlockToken = body?.walletUnlockToken;
      const providedPhone = String(
        body?.phone || body?.phoneNumber || body?.registeredPhone || "",
      ).trim();

      if (!Number.isFinite(amount) || amount <= 0) {
        return withCors(
          errorResponse("Withdrawal amount must be greater than zero.", 400),
          req,
        );
      }
      if (!/^\d{10}$/.test(accountNumber) || !bankCode) {
        return withCors(
          errorResponse("Complete 10-digit bank account details are required.", 400),
          req,
        );
      }

      // 1. Enforce mandatory Wallet PIN + DB brute-force lockout
      const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, pin, walletUnlockToken);
      if (!pinCheck.valid) {
        return withCors(
          errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
            attemptsLeft: pinCheck.attemptsLeft,
            retryAfter: pinCheck.retryAfter,
          }),
          req,
        );
      }

      // 2. Reject deactivated / banned / suspended / security-held accounts
      const { data: tomb } = await supabase
        .from("deactivated_users")
        .select("email")
        .eq("email", cleanEmail)
        .maybeSingle();
      if (tomb) {
        return withCors(errorResponse("This account has been deactivated.", 403), req);
      }

      const { data: user, error: userErr } = await supabase
        .from("users")
        .select(
          "email, country, balance, withdrawal, phone, phone_hash, ad_account_status, suspended_until, security_hold_until, firstName, lastName, username, is_agent, agent_invites_count, is_affiliate, is_career",
        )
        .eq("email", cleanEmail)
        .maybeSingle();

      if (userErr || !user) {
        return withCors(errorResponse("User profile not found.", 404), req);
      }

      const isUsdUser = getUserCurrencyEdge(user.country) === "USD";
      const minWithdrawalNgn = isUsdUser ? 1500 : 100;
      if (amount < minWithdrawalNgn) {
        return withCors(
          errorResponse(
            isUsdUser
              ? "Minimum withdrawal amount is $1.00 (₦1,500)."
              : "Minimum withdrawal amount is ₦100.",
            400,
          ),
          req,
        );
      }

      if (
        user.ad_account_status === "banned" ||
        user.ad_account_status === "perm_banned" ||
        user.ad_account_status === "temp_blocked" ||
        user.ad_account_status === "deactivated" ||
        (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now())
      ) {
        return withCors(errorResponse("Your account is restricted from withdrawals.", 403), req);
      }

      if (
        user.security_hold_until &&
        new Date(user.security_hold_until).getTime() > Date.now()
      ) {
        return withCors(
          errorResponse(
            "Withdrawals are temporarily paused for 24 hours following a Wallet PIN reset, PIN change, or phone number change.",
            403,
            { securityHoldUntil: user.security_hold_until },
          ),
          req,
        );
      }

      // 3. Enforce registered phone verification
      const inputDigits = normalizeLast10Digits(providedPhone);
      if (inputDigits.length < 10) {
        return withCors(
          errorResponse(
            "Registered phone number verification is required to withdraw.",
            400,
          ),
          req,
        );
      }

      const decryptedStoredPhone = user.phone
        ? (await decryptSensitiveFieldEdge(String(user.phone))) || ""
        : "";
      const storedDigits = normalizeLast10Digits(decryptedStoredPhone);
      const inputHash = await computePhoneHash(providedPhone);
      const phoneMatches =
        (storedDigits.length >= 10 && storedDigits === inputDigits) ||
        (Boolean(user.phone_hash) && user.phone_hash === inputHash);

      if (!storedDigits && !user.phone_hash) {
        return withCors(
          errorResponse(
            "Please update your profile with a verified phone number before withdrawing.",
            403,
          ),
          req,
        );
      }
      if (!phoneMatches) {
        return withCors(
          errorResponse(
            "Phone number does not match the registered phone number on this account.",
            403,
          ),
          req,
        );
      }

      // 4. Server-side bank account resolution (never trust client-supplied accountName)
      const resolvedBank = await resolveBankAccountWithProvider(accountNumber, bankCode);
      if (!resolvedBank.success || !resolvedBank.account_name) {
        return withCors(
          errorResponse(
            resolvedBank.error ||
              "Could not verify bank account details. Please check your account number and bank.",
            400,
          ),
          req,
        );
      }
      const verifiedAccountName = resolvedBank.account_name;

      // 5. Unified Kora fee calculation
      const primaryProvider = getActiveGateway();
      const quotedFee = calculateTransferFee(amount, primaryProvider);
      const netAmount = Math.round((amount - quotedFee) * 100) / 100;
      if (netAmount <= 0) {
        return withCors(
          errorResponse(
            `Withdrawal amount must exceed the ₦${quotedFee} network transfer fee.`,
            400,
          ),
          req,
        );
      }

      // Flush sharded agent commissions & affiliate platform yield into users.balance BEFORE balance check
      const needsAgentFlush =
        Boolean(user.is_agent) || Number(user.agent_invites_count || 0) > 0;
      const needsAffiliateFlush =
        Boolean(user.is_affiliate) ||
        Boolean(user.is_career) ||
        AFFILIATE_EMAILS.has(cleanEmail);
      let availableBalance = Number(user.balance || 0);
      if (needsAgentFlush || needsAffiliateFlush) {
        const flushJobs: Promise<unknown>[] = [];
        if (needsAgentFlush) {
          flushJobs.push(
            Promise.resolve(
              supabase.rpc("flush_agent_commission_shards_atomic", {
                p_target_email: cleanEmail,
              }),
            ).catch(() => {}),
          );
        }
        if (needsAffiliateFlush) {
          flushJobs.push(
            Promise.resolve(
              supabase.rpc("flush_affiliate_yield_shards_atomic", {
                p_target_email: cleanEmail,
              }),
            ).catch(() => {}),
          );
        }
        await Promise.all(flushJobs);
        const { data: refreshedBalRow } = await supabase
          .from("users")
          .select("balance")
          .eq("email", cleanEmail)
          .maybeSingle();
        if (refreshedBalRow && typeof refreshedBalRow.balance !== "undefined") {
          availableBalance = Number(refreshedBalRow.balance || 0);
        }
      }

      if (availableBalance < amount) {
        return withCors(
          errorResponse(
            `Insufficient balance. Your available balance is ₦${availableBalance.toLocaleString()}.`,
            400,
          ),
          req,
        );
      }

      const reference = `wd_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

      // 6. Atomic wallet deduction BEFORE disbursement
      const deduction = await deductWalletAtomic(
        supabase,
        cleanEmail,
        amount,
        "withdrawal",
        reference,
      );
      if (!deduction.success) {
        return withCors(errorResponse(deduction.error || "Insufficient balance.", 400), req);
      }

      const rawFirst = user.firstName
        ? (await decryptSensitiveFieldEdge(String(user.firstName))) || ""
        : "";
      const rawLast = user.lastName
        ? (await decryptSensitiveFieldEdge(String(user.lastName))) || ""
        : "";
      const safeFirst = /^enc:v[12]:/i.test(rawFirst.trim()) || rawFirst.trim() === "PLACEHOLDER" ? "" : rawFirst.trim();
      const safeLast = /^enc:v[12]:/i.test(rawLast.trim()) || rawLast.trim() === "PLACEHOLDER" ? "" : rawLast.trim();
      const customerName =
        `${safeFirst} ${safeLast}`.trim() ||
        user.username ||
        verifiedAccountName;

      // 7. Execute Kora disbursement
      const payout = await initiatePayoutWithProvider({
        reference,
        amount: netAmount,
        bankCode,
        accountNumber,
        accountName: verifiedAccountName,
        customerEmail: cleanEmail,
        customerName,
        narration: `Paayh Withdrawal - ${reference}`,
      });

      // Deterministic pre-dispatch failure -> safe to auto-refund
      if (!payout.success && !payout.ambiguous) {
        await refundWalletAtomic(
          supabase,
          cleanEmail,
          amount,
          "withdrawal_failed_rollback",
          `refund_${reference}`,
        );
        return withCors(
          errorResponse(
            payout.error || "Withdrawal payout failed. Your wallet balance has been refunded.",
            502,
          ),
          req,
        );
      }

      // Ambiguous timeout / 5xx -> NEVER auto-refund; persist processing + needs_reconciliation
      const needsReconciliation = !payout.success && Boolean(payout.ambiguous);
      const finalStatus = payout.success && payout.status === "success" ? "success" : "processing";
      const nextWithdrawn = Math.round((Number(user.withdrawal || 0) + amount) * 100) / 100;
      await supabase
        .from("users")
        .update({ withdrawal: nextWithdrawn })
        .eq("email", cleanEmail);

      await supabase.from("payments").insert([
        {
          user_email: cleanEmail,
          reference: payout.reference || reference,
          amount,
          status: finalStatus,
          type: "withdrawal",
          description: `Withdrawal to ${bankName || bankCode} (${accountNumber.slice(-4)})`,
          metadata: {
            provider: payout.provider,
            fee: quotedFee,
            net_amount: netAmount,
            fee_bearer: "user",
            bank_code: bankCode,
            bank_name: bankName,
            account_last4: accountNumber.slice(-4),
            account_name: verifiedAccountName,
            transfer_code: payout.transferCode || null,
            ...(needsReconciliation
              ? {
                  needs_reconciliation: true,
                  reconciliation_reason: payout.error || "ambiguous_kora_timeout",
                }
              : {}),
          },
        },
      ]);

      return withCors(
        jsonResponse(
          {
            success: true,
            provider: payout.provider,
            reference: payout.reference || reference,
            status: finalStatus,
            needs_reconciliation: needsReconciliation,
            amount,
            netAmount,
            fee: quotedFee,
            totalDebited: amount,
            accountName: verifiedAccountName,
            newBalance: deduction.newBalance,
            message: needsReconciliation
              ? "Withdrawal submitted and awaiting bank confirmation."
              : "Withdrawal initiated successfully.",
          },
          needsReconciliation ? 202 : 200,
        ),
        req,
      );
    }

    return withCors(errorResponse("Unsupported withdrawal action.", 400), req);
  } catch (err: unknown) {
    console.error("withdrawals-action error:", err);
    return withCors(
      errorResponse(
        "Unable to process withdrawal request right now. Please try again.",
        500,
      ),
      req,
    );
  }
});
