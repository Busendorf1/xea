import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("Financial Risk Audit Hardening — Web, Edge, UI & SQL", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("1. Edge boost_campaign CPI inflation desync & moderation bypass are permanently closed", () => {
    const valSrc = readRepoFile("supabase/functions/_shared/paymentValidation.ts");
    const actSrc = readRepoFile("supabase/functions/_shared/paymentResourceActivator.ts");
    const walletSrc = readRepoFile("supabase/functions/payments-action/walletHandlers.ts");
    const checkoutSrc = readRepoFile("supabase/functions/payments-action/checkoutHandlers.ts");

    // Validation produces canonical validatedMeta and blocks paused/rejected/reported ads
    expect(valSrc).toContain("validatedMeta?: Record<string, unknown>");
    expect(valSrc).toContain("ad_reports");
    expect(valSrc).toContain("validated_server_cost: serverCost");

    // Activator NEVER falls back to raw metadata.cost_per_impression in boost_campaign and verifies amountPaid covers CPI upgrade
    const boostCampaignBlock = actSrc.slice(actSrc.indexOf('if (payType === "boost_campaign")'));
    expect(boostCampaignBlock).not.toContain("|| metadata.cost_per_impression");
    expect(boostCampaignBlock).toContain("Paid amount does not cover requested campaign boost CPI and impressions.");

    // Wallet & checkout pass validatedMeta instead of raw client metadata
    expect(walletSrc).toContain("validation.validatedMeta");
    expect(checkoutSrc).toContain("preserveCheckoutMetadata(payType, cleanEmail, metadata, validation.validatedMeta)");
  });

  it("2. Active-Edit + Completion TOCTOU free campaign/highlight republishing loop is closed", () => {
    const adSubmit = readRepoFile("app/api/campaigns/submit/route.ts");
    const hlSubmit = readRepoFile("app/api/highlights/submit/route.ts");
    const adApprove = readRepoFile("lib/admin/adminCampaignAdActions.ts");
    const hlApprove = readRepoFile("lib/admin/adminCampaignHighlightActions.ts");
    const shared = readRepoFile("lib/admin/adminCampaignShared.ts");

    expect(adSubmit).toContain('isDeliveringActive && !isBudgetIncreased ? "active_edit" : "unpaid"');
    expect(hlSubmit).toContain('isDeliveringActive && !isBudgetIncreased ? "active_edit" : "unpaid"');
    expect(adApprove).toContain('payStatusLower === "active_edit" && !isDeliveringActive');
    expect(hlApprove).toContain('hlPayStatusLower === "active_edit" && !isDeliveringActive');
    const editFieldsMatch = shared.match(/export const ALLOWED_AD_EDIT_FIELDS = \[([\s\S]*?)\] as const;/);
    expect(editFieldsMatch).not.toBeNull();
    expect(editFieldsMatch?.[1] || "").not.toContain('"ad_type"');
  });

  it("3. Emergency circuit breaker & account freeze enforced across Payout Cron, Web Withdrawals, Admin Payouts & Edge Functions", () => {
    const cronPayoutRoute = readRepoFile("app/api/cron/process-payouts/route.ts");
    const cronPayout = `${cronPayoutRoute}\n${readRepoFile("lib/services/payoutDispatcherService.ts")}`;
    expect(cronPayoutRoute).toContain("runPayoutDispatchCycle");
    const wdGuards = readRepoFile("lib/withdrawals/initiateGuards.ts");
    const adminPayouts = readRepoFile("app/api/admin/payouts/route.ts");
    const edgeCtrl = readRepoFile("supabase/functions/_shared/securityControls.ts");
    const edgeWd = readRepoFile("supabase/functions/withdrawals-action/index.ts");
    const edgeWallet = readRepoFile("supabase/functions/payments-action/walletHandlers.ts");

    expect(cronPayout).toContain("checkEmergencyPause()");
    expect(cronPayout).toContain("isUserAccountFrozen");
    expect(wdGuards).toContain("checkEmergencyPause()");
    expect(adminPayouts).toContain("checkEmergencyPause()");
    expect(edgeCtrl).toContain('from("system_controls")');
    expect(edgeWd).toContain("checkEdgeFinancialSecurityGuards");
    expect(edgeWallet).toContain("checkEdgeFinancialSecurityGuards");
    expect(edgeWallet).toContain("checkEdgeTransferVelocityAndRecipients");
  });

  it("4. Mobile withdrawals-action persists payments row BEFORE Kora dispatch and uses exact reference + withdrawal_debit on rollback", () => {
    const edgeWd = readRepoFile("supabase/functions/withdrawals-action/index.ts");
    const deductIdx = edgeWd.indexOf('"withdrawal_debit"');
    const preInsertIdx = edgeWd.indexOf('from("payments").insert');
    const koraDispatchIdx = edgeWd.indexOf("await initiatePayoutWithProvider(");

    expect(deductIdx).toBeGreaterThan(-1);
    expect(preInsertIdx).toBeGreaterThan(deductIdx);
    expect(koraDispatchIdx).toBeGreaterThan(preInsertIdx);
    expect(edgeWd).not.toContain("`refund_${reference}`");
    expect(edgeWd).toContain("const refundRes = await refundWalletAtomic");
  });

  it("5. Auth strictly enforces email_verified === true and Apple Private Relay requires sub.startsWith('apple|') AND domain", () => {
    const webAuth = readRepoFile("lib/auth/bearerAndAdminVerifier.ts");
    const edgeAuth = readRepoFile("supabase/functions/_shared/auth.ts");
    const auth0Cfg = readRepoFile("lib/auth0.ts");
    const loggedInPage = readRepoFile("app/logged-in/page.tsx");
    const adminPage = readRepoFile("app/admin/page.tsx");

    expect(webAuth).toContain("function isGenuineAppleRelay");
    expect(webAuth).toContain("tokenEmailVerified = payload.email_verified === true;");
    expect(webAuth).toContain("if (!isAppleJwt && !tokenEmailVerified)");
    expect(webAuth).toContain("tokenEmailVerified = userInfo.email_verified === true;");
    expect(webAuth).toContain("if (!isAppleUserInfo && !tokenEmailVerified)");
    expect(edgeAuth).toContain("function isGenuineAppleRelayEdge");
    expect(edgeAuth).toContain("claims.email_verified !== true");
    expect(edgeAuth).toContain("userInfo?.email_verified !== true");
    expect(auth0Cfg).toContain('rawSub.startsWith("apple|")');
    expect(auth0Cfg).toContain("if (isVerifiedSession)");
    expect(loggedInPage).toContain("email_verified !== true");
    expect(adminPage).toContain("session.user.email_verified !== true");
  });

  it("6. Middleware blocks cross-site logout CSRF (including rel=noreferrer via Sec-Fetch-Site: cross-site) WITHOUT clearing cookies", async () => {
    vi.doMock("@/lib/auth0", () => ({
      auth0: { middleware: vi.fn() },
    }));
    const { middleware } = await import("../../middleware");

    const csrfLogoutReq = new NextRequest("https://paayh.com/auth/logout", {
      headers: {
        cookie: "appSession=secret-session-cookie",
        "sec-fetch-site": "cross-site",
      },
    });
    const res = await middleware(csrfLogoutReq);
    expect(res.status).toBe(403);
    expect(res.cookies.get("appSession")).toBeUndefined();
  });

  it("7. Middleware blocks cross-site cookie-authenticated POST mutations to /api/* financial endpoints", async () => {
    vi.doMock("@/lib/auth0", () => ({
      auth0: { middleware: vi.fn() },
    }));
    const { middleware } = await import("../../middleware");

    const crossSiteTransfer = new NextRequest("https://paayh.com/api/payments/transfer", {
      method: "POST",
      headers: {
        cookie: "appSession=valid-cookie",
        origin: "https://evil.attacker.example",
        "sec-fetch-site": "cross-site",
      },
    });
    const res = await middleware(crossSiteTransfer);
    expect(res.status).toBe(403);
  });

  it("8. Ad CTA links strictly block javascript:, data:, vbscript:, file:, and custom URI schemes both server-side and client-side", async () => {
    const { buildAdActionHref, sanitizeSafeHttpHref } = await import("@/lib/utils/adShare");
    const { validateAdCtasForCategory } = await import("@/lib/ads/ctaRestrictions");

    expect(sanitizeSafeHttpHref("javascript:alert(1)")).toBe("#");
    expect(sanitizeSafeHttpHref("java\tscript:alert(1)")).toBe("#");
    expect(sanitizeSafeHttpHref("data:text/html,<script>alert(1)</script>")).toBe("#");
    expect(sanitizeSafeHttpHref("xea-auth://steal")).toBe("#");
    expect(sanitizeSafeHttpHref("//evil.example/phish")).toBe("#");
    expect(sanitizeSafeHttpHref("https://paayh.com/shop")).toBe("https://paayh.com/shop");

    expect(buildAdActionHref("action_ios", "javascript:alert(1)")).toBe("#");
    expect(buildAdActionHref("action_android", "intent://evil")).toBe("#");
    expect(buildAdActionHref("action_watch_now", "vbscript:msgbox(1)")).toBe("#");

    const serverCheck = validateAdCtasForCategory({
      adType: "business",
      actionIos: "javascript:fetch('/api/wallet/pin')",
    });
    expect(serverCheck.ok).toBe(false);
  });

  it("9. Phone numbers are masked for client profile responses and web deactivation blocks >= ₦10,000 balances", async () => {
    const { maskPhoneNumber } = await import("@/lib/security/piiCrypto");
    expect(maskPhoneNumber("+2348012345678")).toBe("***********78");
    expect(maskPhoneNumber("08012345678")).toBe("*********78");
    expect(maskPhoneNumber("")).toBe("");

    const profileRoute = readRepoFile("app/api/profile/route.ts");
    const dashboardLoader = readRepoFile("lib/getUserProfileForDashboard.ts");
    const deactivateRoute = readRepoFile("app/api/profile/deactivate/route.ts");

    expect(profileRoute).toContain("maskPhoneNumber");
    expect(dashboardLoader).toContain("maskPhoneNumber");
    expect(deactivateRoute).toContain("currentBalance >= 10000");
    expect(deactivateRoute).toContain("verifyTransactionPin");
  });

  it("10. Payment initialize checks ownership, verify enforces NGN currency & canonicalRef, Kora webhook isolates live keys & avoids pending lock poisoning", () => {
    const initRoute = readRepoFile("app/api/payments/initialize/route.ts");
    const verifyRoute = readRepoFile("app/api/payments/verify/route.ts");
    const koraWebhook = readRepoFile("app/api/payments/kora-webhook/route.ts");
    const uploadUrl = readRepoFile("app/api/campaigns/upload-url/route.ts");

    expect(initRoute).toContain("Forbidden: You do not own this campaign.");
    expect(initRoute).toContain("Forbidden: You do not own this highlight.");
    expect(verifyRoute).toContain("KoraService.verifyPayout(canonicalRef)");
    expect(verifyRoute).toContain('verifiedCurrency !== "NGN"');
    expect(koraWebhook).toContain('configuredPrimarySecrets.some((k) => k.startsWith("sk_live_"))');
    expect(koraWebhook.indexOf("if (!isSuccessful && !isFailed)")).toBeLessThan(
      koraWebhook.indexOf("kora:webhook:lock:")
    );
    expect(uploadUrl).not.toContain("Date.now().toString().slice(0, 5)");
  });

  it("11. Earn/seen/monetize standardize full 64-hex SHA-256 burn keys, fail closed on Redis outage, and subtract buffered impressions in Edge claimGuards", () => {
    const poh = readRepoFile("lib/earn/pohHmacChecks.ts");
    const seen = readRepoFile("app/api/seen/route.ts");
    const monetize = readRepoFile("app/api/monetize/route.ts");
    const edgeTok = readRepoFile("supabase/functions/earn-payout/tokenAndArchive.ts");
    const edgeGuard = readRepoFile("supabase/functions/earn-payout/claimGuards.ts");

    expect(poh).not.toContain('.digest("hex").slice(0, 32)');
    expect(seen).not.toContain('.digest("hex").slice(0, 32)');
    expect(monetize).not.toContain('.digest("hex").slice(0, 32)');
    expect(monetize).toContain("REPLAY_GUARD_UNAVAILABLE".replace("REPLAY_GUARD_UNAVAILABLE", "Replay protection service temporarily unavailable"));
    expect(edgeTok).toContain("REPLAY_GUARD_UNAVAILABLE");
    expect(edgeGuard).toContain('"buffer:{ad_impressions}"');
  });

  it("12. Frontend SendMoneyModal & WithdrawalModal enforce synchronous double-submit mutex and persistent per-intent idempotency keys, and WalletPinModal removes email pre-fill", () => {
    const sendModal = readRepoFile("components/DashboardClient/SendMoneyModal.tsx");
    const wdModal = readRepoFile("components/DashboardClient/WithdrawalModal.tsx");
    const pinModal = readRepoFile("components/DashboardClient/WalletPinModal.tsx");
    const walletCard = readRepoFile("components/DashboardClient/DashboardWalletCard.tsx");

    expect(sendModal).toContain("submittingSendRef");
    expect(sendModal).toContain("transferIdempotencyRef");
    expect(wdModal).toContain("submittingWithdrawalRef");
    expect(wdModal).toContain("withdrawalIdempotencyRef");
    expect(pinModal).not.toContain('value={resetEmail || userEmail || ""}');
    expect(walletCard).toContain('action: "lock"');
  });

  it("13. SQL Migration 20261213180000 enforces system_controls, CPI budget trigger, 24h P2P caps, zero-mint agent commission, and resolved-forfeiture recovery block", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261213180000_financial_risk_audit_hardening.sql"
    );
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.system_controls");
    expect(sql).toContain("guard_addsactive_cpi_paid_budget");
    expect(sql).toContain("CPI_EXCEEDS_PAID_BUDGET");
    expect(sql).toContain("DAILY_TRANSFER_COUNT_EXCEEDED");
    expect(sql).toContain("DAILY_RECIPIENT_LIMIT_EXCEEDED");
    expect(sql).toContain("v_deducted := LEAST(v_earner_bal, v_requested_deduct)");
    expect(sql).toContain("v_has_resolved_forfeiture");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.is_financial_circuit_breaker_active");
    expect(sql).toContain("ARRAY['notifications', 'ad_impressions', 'ad_reports']");
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("guard_adds_owner_immutability");
    expect(sql).toContain("AD_OWNER_IMMUTABLE");
    expect(sql).toContain("proname = 'submit_ad_campaign'");
  });

  it("14. submit_ad_campaign callers verify ownership, Web+Edge enforce 30-day currency-tier lock, Edge handles PIN lock + deactivation PIN, and discrepancyAuditor persists system_controls", () => {
    const procAd = readRepoFile("lib/payment/processPaymentAdActions.ts");
    const walletAct = readRepoFile("lib/payment/walletPayActivations.ts");
    const webRecal = readRepoFile("app/api/user/recalibrate-location/route.ts");
    const edgeProfileUpd = readRepoFile("supabase/functions/user-action/profileUpdate.ts");
    const edgeUserIdx = readRepoFile("supabase/functions/user-action/index.ts");
    const edgePin = readRepoFile("supabase/functions/user-action/pin.ts");
    const edgeDeact = readRepoFile("supabase/functions/user-action/deactivation.ts");
    const webDeactUi = readRepoFile("components/Deactivate/page.tsx");
    const auditor = readRepoFile("lib/security/discrepancyAuditor.ts");

    expect(procAd).toContain("Unauthorized: campaign ID belongs to another account.");
    expect(walletAct).toContain("ad_owner_mismatch");
    expect(webRecal).toContain("CURRENCY_TIER_COOLDOWN_MS");
    expect(webRecal).toContain("hasUnpaidDrafts");
    expect(edgeProfileUpd).toContain("Pricing region changes between NGN and USD tiers");
    expect(edgeUserIdx).toContain('action === "lock"');
    expect(edgePin).toContain('pinAction === "lock"');
    expect(edgePin).toContain("wallet_unlock_revoked_before:");
    expect(edgeDeact).toContain("verifyTransactionPinEdge(supabase, cleanEmail, rawPin, null,");
    expect(webDeactUi).toContain("deactivate-wallet-pin");
    expect(auditor).toContain('from("system_controls").upsert');
  });

  it("15. Zero hardcoded personal admin Gmail addresses remain in Web, Edge, or SQL and server propagates is_admin cleanly", () => {
    const adminHelper = readRepoFile("lib/adminHelper.ts");
    const edgeCors = readRepoFile("supabase/functions/_shared/cors.ts");
    const edgeDeact = readRepoFile("supabase/functions/user-action/deactivation.ts");
    const edgeProfile = readRepoFile("supabase/functions/user-action/profileRead.ts");
    const profileRoute = readRepoFile("app/api/profile/route.ts");
    const dashLoader = readRepoFile("lib/getUserProfileForDashboard.ts");
    const sql = readRepoFile(
      "supabase/migrations/20261213180000_financial_risk_audit_hardening.sql"
    );

    for (const src of [adminHelper, edgeCors, edgeDeact, sql]) {
      expect(src).not.toContain("nonsom019@gmail.com");
      expect(src).not.toContain("nonsom2023@gmail.com");
    }
    expect(adminHelper).not.toContain("NEXT_PUBLIC_ADMIN_EMAILS");
    expect(profileRoute).toContain("is_admin: isAdminFlag");
    expect(dashLoader).toContain("is_admin: isAdminEmail(email)");
    expect(edgeProfile).toContain("is_admin: adminUser");
  });

  it("16. Hardened submit_ad_campaign migration fixes unfunded mutual impression minting, sets search_path=public, enforces budget & account status", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261213190000_harden_submit_ad_campaign_rpc.sql"
    );
    const fnBody = sql.slice(sql.indexOf("AS $function$"));
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.submit_ad_campaign(");
    expect(sql).toContain("SET search_path = public");
    expect(fnBody).toContain("v_final_impressions := p_impressions;");
    expect(fnBody).not.toContain("p_impressions + v_user_mutual_count");
    expect(fnBody).toContain("PAID_BUDGET_INSUFFICIENT");
    expect(fnBody).toContain("deactivated_users");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.submit_ad_campaign");
  });
});
