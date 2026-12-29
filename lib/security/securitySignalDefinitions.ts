export type SecuritySignalType =
  | "admin_access_denied"
  | "admin_unauthenticated"
  | "admin_origin_rejected"
  | "admin_new_device"
  | "admin_new_network"
  | "admin_velocity_limit"
  | "invalid_bearer_token"
  | "blocked_account_access"
  | "rate_limit_exceeded"
  | "webhook_signature_invalid"
  | "cron_unauthorized_probe"
  | "poh_fraud_spoofing"
  | "transfer_velocity_abuse"
  | "ledger_variance_alert"
  | "wallet_pin_failed"
  | "wallet_pin_lockout"
  | "wallet_pin_config_error"
  | "withdrawal_gate_blocked"
  | "withdrawal_anomaly_review"
  | "withdrawal_global_cap_tripped"
  | "withdrawal_bot_challenge_failed"
  | "withdrawal_cap_updated"
  | "withdrawal_auto_restored"
  | "blocked_ip_hit"
  | "credential_stuffing_burst"
  | "session_geo_jump";

export type SecuritySeverity = "low" | "medium" | "high" | "critical";

export interface SecuritySignalDefinition {
  type: SecuritySignalType;
  label: string;
  severity: SecuritySeverity;
  /** What the signal means in plain language. */
  description: string;
  /** Count in the last hour at/above which the signal turns amber. */
  warnPerHour: number;
  /** Count in the last hour at/above which the signal turns red. */
  criticalPerHour: number;
  /** Recommended response when the signal fires. */
  action: string;
}

export const SECURITY_SIGNAL_DEFINITIONS: Record<SecuritySignalType, SecuritySignalDefinition> = {
  admin_new_device: {
    type: "admin_new_device",
    label: "Admin login from new device",
    severity: "critical",
    description:
      "An admin account made an authenticated /api/admin call from a User-Agent fingerprint not previously seen for that admin.",
    warnPerHour: 1,
    criticalPerHour: 2,
    action:
      "Confirm with that admin immediately. If unauthorized: revoke all Auth0 sessions (Auth0 Dashboard → Users → Sessions), reset their password and enforce MFA, temporarily remove their address from the server ADMIN_EMAIL env var, and inspect Supabase `admin_audit_logs` + Reconciliation for actions around the event timestamp/IP.",
  },
  admin_new_network: {
    type: "admin_new_network",
    label: "Admin session from new network",
    severity: "high",
    description:
      "An admin account called /api/admin from an unseen IP subnet (/24 IPv4 or /64 IPv6). Mobile networks rotate IPs, so confirm before revoking.",
    warnPerHour: 1,
    criticalPerHour: 4,
    action:
      "Check the IP and timestamp in Recent security events. If the admin was not switching Wi-Fi/mobile networks or travelling, treat as account takeover: revoke Auth0 sessions, rotate password + MFA, and audit recent entries in Supabase `admin_audit_logs`.",
  },
  admin_access_denied: {
    type: "admin_access_denied",
    label: "Non-admin or unverified admin probe",
    severity: "high",
    description:
      "A logged-in non-admin user (or an admin session with email_verified=false) called an /api/admin endpoint and was rejected with 403.",
    warnPerHour: 1,
    criticalPerHour: 5,
    action:
      "Check the email and path in Recent security events. Open User Accounts → Security & Bans to suspend or permanently ban repeat offenders, and block persistent offending IPs at your edge/WAF.",
  },
  admin_origin_rejected: {
    type: "admin_origin_rejected",
    label: "Cross-site admin request (CSRF)",
    severity: "high",
    description:
      "An admin mutation (POST/PUT/PATCH/DELETE) arrived without a Bearer token and had a missing or foreign Origin/Referer header, so verifyAdminUser rejected it.",
    warnPerHour: 1,
    criticalPerHour: 3,
    action:
      "Have admins sign out via /auth/logout and sign back in, disable untrusted browser extensions, and avoid opening external links while logged into /admin. Block any external attacking origin/IP at your edge/WAF.",
  },
  admin_velocity_limit: {
    type: "admin_velocity_limit",
    label: "Admin financial velocity cap hit",
    severity: "critical",
    description:
      "An admin hit the per-hour action cap or ₦200,000/24h cumulative balance-adjustment limit enforced by adminGuard.",
    warnPerHour: 1,
    criticalPerHour: 2,
    action:
      "Contact that admin immediately. If unexpected, click Pause P2P Transfers in Reconciliation → Emergency Control Bar (pauses P2P transfers and withdrawals), revoke their Auth0 sessions, remove them from ADMIN_EMAIL, and inspect Master Statement + Supabase `admin_audit_logs`.",
  },
  ledger_variance_alert: {
    type: "ledger_variance_alert",
    label: "Ledger variance / auto circuit breaker",
    severity: "critical",
    description:
      "Automated discrepancy auditing detected non-zero ledger variance and automatically tripped the P2P transfer & withdrawal pause in system_controls.",
    warnPerHour: 1,
    criticalPerHour: 1,
    action:
      "Transfers and withdrawals are already auto-paused. Open Reconciliation to review System Audit and Reconciliation Log History (`FLAGGED` entries), cross-check Master Statement for unexpected credits/reversals, and resolve the variance before submitting a Dual-Auth unpause.",
  },
  admin_unauthenticated: {
    type: "admin_unauthenticated",
    label: "Anonymous admin API hits",
    severity: "medium",
    description:
      "Requests to /api/admin/* arrived with no valid Auth0 session cookie or Bearer token. Low counts can be expired admin tabs; bursts indicate scanning.",
    warnPerHour: 30,
    criticalPerHour: 150,
    action:
      "Inspect the top source IPs and paths below. Block automated scanners at your edge/WAF, or restrict /admin and /api/admin/* behind an IP allow-list or Zero-Trust access policy.",
  },
  cron_unauthorized_probe: {
    type: "cron_unauthorized_probe",
    label: "Unauthorized cron / job trigger",
    severity: "critical",
    description:
      "A request hit an /api/cron/* endpoint (payouts, ledger reconciliation, cleanup, impression flush, or rollover) with a missing or invalid CRON_SECRET.",
    warnPerHour: 1,
    criticalPerHour: 3,
    action:
      "Verify your cron scheduler's Authorization: Bearer CRON_SECRET header wasn't misconfigured. If the request came from an unknown IP, block that IP at your edge/WAF and rotate CRON_SECRET immediately.",
  },
  webhook_signature_invalid: {
    type: "webhook_signature_invalid",
    label: "Forged or invalid webhook call",
    severity: "critical",
    description:
      "A call to Kora payment webhook (/api/payments/kora-webhook) or internal webhooks (/api/webhooks/earn, /api/webhooks/feed-drop) failed HMAC/secret or replay-timestamp verification.",
    warnPerHour: 1,
    criticalPerHour: 3,
    action:
      "Check Master Statement and Payouts Queue to verify no wallet was credited/settled for any `ref=` shown in detail. If failures come from your real provider after a deploy, verify KORA_SECRET_KEY / WEBHOOK_SECRET_KEY; if from unknown IPs, block them and rotate the leaked secret.",
  },
  poh_fraud_spoofing: {
    type: "poh_fraud_spoofing",
    label: "PoH / ad fraud & token spoofing",
    severity: "high",
    description:
      "Ad earn/seen endpoints intercepted a forged HMAC verification token, tampered viewToken, or repeated PoH bot-check failure (incrementing Fraud Shield Intercepts).",
    warnPerHour: 10,
    criticalPerHour: 50,
    action:
      "Inspect the offending email and IP in Recent security events and compare with Overview → Fraud Shield Intercepts. Suspend or permanently ban repeat bot accounts in User Accounts → Security & Bans.",
  },
  transfer_velocity_abuse: {
    type: "transfer_velocity_abuse",
    label: "P2P transfer velocity / recipient cap",
    severity: "high",
    description:
      "A sender hit the P2P transfer velocity limit (>10/min) or daily unique-recipient cap (6 recipients/24h) in rateLimiter.",
    warnPerHour: 3,
    criticalPerHour: 15,
    action:
      "Account may be draining funds via rapid P2P transfers. Inspect the email's transactions in Master Statement, temporarily block the account in User Accounts → Security & Bans, and use Reconciliation → Reverse Transfer if unauthorized.",
  },
  invalid_bearer_token: {
    type: "invalid_bearer_token",
    label: "Invalid / forged bearer tokens",
    severity: "medium",
    description:
      "API calls sent an Authorization: Bearer token that failed Auth0 JWKS (RS256) or /userinfo verification (forged, tampered, unverified email, or expired mobile token).",
    warnPerHour: 50,
    criticalPerHour: 300,
    action:
      "If one IP dominates, block it at your edge/WAF. If spikes follow a mobile app build, check AUTH0_AUDIENCE / AUTH0_MOBILE_CLIENT_ID and token refresh. If credential/key compromise is suspected, revoke Auth0 refresh tokens and rotate Auth0 client secret + AUTH0_SECRET.",
  },
  blocked_account_access: {
    type: "blocked_account_access",
    label: "Banned/suspended accounts retrying",
    severity: "low",
    description:
      "Authenticated requests from accounts marked perm_banned, temp_blocked, or deactivated in Supabase.",
    warnPerHour: 20,
    criticalPerHour: 100,
    action:
      "Review the emails/IPs in Recent security events. Check User Accounts for new sign-ups from the same IP (ban evasion) and block persistent abusive IPs at the edge.",
  },
  rate_limit_exceeded: {
    type: "rate_limit_exceeded",
    label: "API rate limits tripped (429)",
    severity: "medium",
    description:
      "Requests rejected with HTTP 429 by edgeRateLimit (login, feed, highlights, campaigns, etc.). Bursts indicate brute-force, scraping, or flooding.",
    warnPerHour: 50,
    criticalPerHour: 500,
    action:
      "Check which `limiter=` is firing in detail and review top IPs. Block abusive IPs at your edge/WAF; if it is the login limiter (`login`), verify legitimate users aren't locked out.",
  },
  wallet_pin_failed: {
    type: "wallet_pin_failed",
    label: "Failed wallet PIN attempts",
    severity: "medium",
    description:
      "Wrong 4-digit wallet PIN entries across transfers, withdrawals, or PIN updates.",
    warnPerHour: 30,
    criticalPerHour: 120,
    action:
      "Check whether failures cluster on one email (contact user, monitor Payouts Queue) or one IP (block at edge/WAF). If withdrawals spike concurrently, pause transfers via Reconciliation → Emergency Control Bar.",
  },
  wallet_pin_lockout: {
    type: "wallet_pin_lockout",
    label: "Wallet PIN lockouts (5+ failures)",
    severity: "high",
    description:
      "Accounts locked after 5 consecutive wrong wallet PIN entries — a strong indicator of someone attempting to drain a hijacked session.",
    warnPerHour: 3,
    criticalPerHour: 10,
    action:
      "Contact the locked user, temporarily block their account in User Accounts → Security & Bans (blocks API access on next cache-invalidated request), revoke their Auth0 sessions, and hold pending payouts in Payouts Queue until identity is confirmed.",
  },
  wallet_pin_config_error: {
    type: "wallet_pin_config_error",
    label: "Wallet PIN key / config errors",
    severity: "high",
    description:
      "Wallet PIN verification failed due to a missing or mismatched encryption key ID (unknown_kid), malformed hash, or disabled legacy format (hash:v1).",
    warnPerHour: 1,
    criticalPerHour: 5,
    action:
      "Check server/Edge logs for wallet_pin_verify_diagnostic. Confirm PII_ENCRYPTION_KEY and PII_ENCRYPTION_KEY_PREVIOUS match across Vercel, Render, and Supabase Edge secrets. For isolated unknown_kid accounts whose old key is gone, have the user reset via Forgot PIN?.",
  },
  withdrawal_gate_blocked: {
    type: "withdrawal_gate_blocked",
    label: "Withdrawal security gate blocks",
    severity: "high",
    description:
      "The withdrawal security gate blocked a payout request due to account restriction, missing ledger debit, velocity limit, security hold, or circuit breaker.",
    warnPerHour: 3,
    criticalPerHour: 15,
    action:
      "Review recent withdrawal_security_audits rows for the offending email/reference. Confirm whether the debit exists in wallet_atomic_ops and inspect the account for unauthorized access.",
  },
  withdrawal_anomaly_review: {
    type: "withdrawal_anomaly_review",
    label: "Withdrawals queued for security review",
    severity: "medium",
    description:
      "A withdrawal exceeded the instant payout threshold or triggered elevated risk scoring (e.g. new bank account, high frequency, or deferred verification) and was held for review.",
    warnPerHour: 5,
    criticalPerHour: 25,
    action:
      "Inspect the queued payout in Admin → Payouts Queue, verify user identity and bank account history, and approve or cancel accordingly.",
  },
  withdrawal_global_cap_tripped: {
    type: "withdrawal_global_cap_tripped",
    label: "Global withdrawal outflow cap tripped",
    severity: "critical",
    description:
      "Cumulative global withdrawal outflow breached the configured 1-hour or 24-hour cap, automatically pausing withdrawals in system_controls.",
    warnPerHour: 1,
    criticalPerHour: 1,
    action:
      "Withdrawals are already auto-paused. Audit recent payouts and ledger reconciliation immediately. Only unpause or raise the cap via /api/admin/payouts/cap after verifying all outflow is legitimate.",
  },
  withdrawal_bot_challenge_failed: {
    type: "withdrawal_bot_challenge_failed",
    label: "Withdrawal bot / automation signals",
    severity: "high",
    description:
      "A web withdrawal request carried suspicious automation headers or failed bot-protection checks.",
    warnPerHour: 3,
    criticalPerHour: 10,
    action:
      "Inspect top offending IPs and accounts. Block persistent bot IPs at your edge/WAF and place compromised accounts on a temporary security hold.",
  },
  withdrawal_cap_updated: {
    type: "withdrawal_cap_updated",
    label: "Withdrawal outflow caps modified",
    severity: "medium",
    description:
      "An admin updated the withdrawal circuit breaker hourly, daily, or instant-max caps in system_controls.",
    warnPerHour: 2,
    criticalPerHour: 5,
    action:
      "Confirm the change matches an authorized operational decision in admin_audit_logs. Investigate immediately if the change was unexpected.",
  },
  withdrawal_auto_restored: {
    type: "withdrawal_auto_restored",
    label: "Expired withdrawals auto-restored",
    severity: "low",
    description:
      "A queued or failed withdrawal exceeded the configured auto-restore window (default 24h from initial failure/queue) and was automatically refunded back to the user wallet.",
    warnPerHour: 10,
    criticalPerHour: 50,
    action:
      "Monitor Payouts Queue for upstream Kora outages or insufficient float if auto-restores spike.",
  },
  blocked_ip_hit: {
    type: "blocked_ip_hit",
    label: "Blocked attacker IP intercepted",
    severity: "medium",
    description:
      "Requests from an IP address on your Admin IP Blocklist were intercepted and dropped with HTTP 403 at the edge or API rate limiter.",
    warnPerHour: 5,
    criticalPerHour: 100,
    action:
      "Containment is actively working. If hits spike past 100/h from a single source or /24 range, consider blocking the subnet or tightening WAF rules in Vercel/Cloudflare.",
  },
  credential_stuffing_burst: {
    type: "credential_stuffing_burst",
    label: "Credential stuffing / brute-force burst",
    severity: "critical",
    description:
      "Elevated repeated failed authentication, Wallet PIN, or invalid token attempts across accounts from a concentrated IP or short window.",
    warnPerHour: 5,
    criticalPerHour: 20,
    action:
      "Block the top source IPs immediately for 7d–30d, inspect affected accounts below, and revoke active sessions / trigger temporary 24h freezes on any account showing unauthorized attempts.",
  },
  session_geo_jump: {
    type: "session_geo_jump",
    label: "Impossible travel / geo jump",
    severity: "high",
    description:
      "An authenticated account abruptly switched countries within 30 minutes of its previous request, suggesting possible session token theft or VPN hijack.",
    warnPerHour: 1,
    criticalPerHour: 5,
    action:
      "Verify whether the user is using a VPN. If unexpected, immediately revoke all sessions + Wallet PIN unlock tokens or place a 24h security freeze on the account.",
  },
};

export const SECURITY_SIGNAL_TYPES = Object.keys(
  SECURITY_SIGNAL_DEFINITIONS
) as SecuritySignalType[];
