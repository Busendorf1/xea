import type { NextRequest } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getTrustedClientIp } from "@/lib/edgeRateLimit";

export async function recordAdminAudit(
  adminEmail: string,
  action: string,
  targetId?: string,
  targetType: string = "user",
  reason?: string | null,
  previousState?: any,
  newState?: any,
  req?: NextRequest
): Promise<{ ok: boolean; error?: string }> {
  const cleanEmail = String(adminEmail || "").toLowerCase().trim();
  const ip = req ? getTrustedClientIp(req) || "unknown" : "unknown";
  const userAgent = req ? req.headers.get("user-agent") || "unknown" : "unknown";
  const safeNewState =
    newState && typeof newState === "object" && !Array.isArray(newState)
      ? JSON.parse(JSON.stringify(newState))
      : {};

  try {
    const res = await supabaseAdmin.from("admin_audit_logs").insert([{
      admin_email: cleanEmail,
      action,
      target_id: targetId || null,
      target_type: targetType,
      previous_state: previousState ? JSON.parse(JSON.stringify(previousState)) : null,
      new_state: {
        ...safeNewState,
        _security_context: { ip, user_agent: userAgent, timestamp: new Date().toISOString() },
      },
      reason: reason || null,
    }]);

    if (res?.error) {
      console.error("❌ adminAudit: Failed to persist admin_audit_logs row:", {
        adminEmail: cleanEmail,
        action,
        targetType,
        targetId: targetId || null,
        code: (res.error as any)?.code,
        message: res.error.message || String(res.error),
      });
      return { ok: false, error: res.error.message || "admin_audit_insert_failed" };
    }
    return { ok: true };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.error("❌ adminAudit: Exception inserting admin_audit_logs row:", {
      adminEmail: cleanEmail,
      action,
      targetType,
      targetId: targetId || null,
      message: msg,
    });
    return { ok: false, error: msg };
  }
}
