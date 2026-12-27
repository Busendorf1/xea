import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit, getTrustedClientIp } from "@/lib/edgeRateLimit";
import { getRawDeviceIdFromRequest, hashDeviceId } from "@/lib/security/deviceSessions";
import {
  decryptSensitiveField,
  encryptSensitiveField,
  isEncryptedFieldValue,
} from "@/lib/security/piiCrypto";
import {
  getAgentNetworkData,
  registerUserAsAgent,
  bindUserToAgentByCode,
  handleAgentOptOut,
  checkIsUserAgent,
  checkAgencyStatusChangeRateLimit,
  recordAgencyStatusChange,
} from "@/lib/agentSystem";

export const dynamic = "force-dynamic";

function sanitizeAgentNetworkForClient<T extends Record<string, any>>(networkData: T): T {
  const cleanInvites = Array.isArray(networkData?.invites)
    ? networkData.invites.map((inv: any) => {
        const rawKey = String(inv?.refereeKey || inv?.refereeEmail || inv?.email || "").trim();
        let opaqueKey = inv?.id || "";
        if (rawKey) {
          try {
            opaqueKey = encryptSensitiveField(rawKey) || opaqueKey;
          } catch {
            opaqueKey = inv?.id || "";
          }
        }
        const rawInviteId = typeof inv?.inviteId === "string" ? inv.inviteId.trim() : "";
        let stableInviteId = rawInviteId && !rawInviteId.includes("@") ? rawInviteId : "";
        if (!stableInviteId) {
          const fallbackSeed = rawKey || String(inv?.id || "").trim();
          const hmacKey = String(process.env.PII_ENCRYPTION_KEY || process.env.AUTH0_SECRET || "").trim();
          if (fallbackSeed && hmacKey) {
            stableInviteId = `inv_${crypto
              .createHmac("sha256", hmacKey)
              .update(`invite:${fallbackSeed.toLowerCase()}`)
              .digest("hex")
              .slice(0, 24)}`;
          } else if (fallbackSeed && !fallbackSeed.includes("@")) {
            stableInviteId = fallbackSeed;
          } else if (fallbackSeed) {
            stableInviteId = `inv_${crypto
              .createHash("sha256")
              .update(`invite:${fallbackSeed.toLowerCase()}`)
              .digest("hex")
              .slice(0, 24)}`;
          }
        }
        const safeProfile = inv?.profile && typeof inv.profile === "object"
          ? (() => {
              const p = { ...inv.profile };
              delete p.email;
              delete p.user_email;
              return p;
            })()
          : inv?.profile;
        const nextInv = {
          ...inv,
          ...(stableInviteId ? { inviteId: stableInviteId } : {}),
          refereeKey: opaqueKey,
          profile: safeProfile,
        };
        delete nextInv.email;
        delete nextInv.refereeEmail;
        return nextInv;
      })
    : networkData?.invites;

  const cleanUpline = networkData?.uplineAgent && typeof networkData.uplineAgent === "object"
    ? (() => {
        const up = { ...networkData.uplineAgent };
        delete up.email;
        delete up.referrerEmail;
        if (up.profile && typeof up.profile === "object") {
          const p = { ...up.profile };
          delete p.email;
          delete p.user_email;
          up.profile = p;
        }
        return up;
      })()
    : networkData?.uplineAgent;

  let opaqueCursor = networkData?.nextCursor ?? null;
  if (typeof opaqueCursor === "string" && opaqueCursor.includes("::")) {
    try {
      opaqueCursor = encryptSensitiveField(opaqueCursor) || null;
    } catch {
      opaqueCursor = null;
    }
  }

  return {
    ...networkData,
    invites: cleanInvites,
    uplineAgent: cleanUpline,
    ...(opaqueCursor !== undefined ? { nextCursor: opaqueCursor } : {}),
  };
}

function resolveOpaqueAgentInput(rawValue?: string | null): string | undefined {
  if (!rawValue || typeof rawValue !== "string") return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (isEncryptedFieldValue(trimmed)) {
    return decryptSensitiveField(trimmed) || undefined;
  }
  return trimmed;
}

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const pendingRefCookie = req.cookies.get("paayh_ref_code")?.value?.trim();
    // Security (H10): Never mutate referral binding via GET query params (?bindRef= CSRF); use POST /api/agent or first-party cookie.
    const codeToBind = pendingRefCookie;

    const rl = await checkRateLimit(req, {
      limit: codeToBind ? 15 : 60,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: codeToBind ? "agent_bind_get" : "agent_get",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    let shouldClearRefCookie = false;
    if (codeToBind) {
      const ipAddress = getTrustedClientIp(req);
      const rawDev = getRawDeviceIdFromRequest(req);
      const deviceHash = rawDev ? hashDeviceId(rawDev) : null;

      try {
        const bindRes = await bindUserToAgentByCode({
          refereeEmail: emailLower,
          referralCode: codeToBind,
          ipAddress,
          deviceHash,
        });
        shouldClearRefCookie = Boolean(bindRes.success || !bindRes.retryable);
      } catch {
        shouldClearRefCookie = false;
      }
    }

    const fresh = req.nextUrl.searchParams.get("fresh") === "1" || Boolean(codeToBind);
    const rawCursor = req.nextUrl.searchParams.get("cursor")?.trim() || null;
    const cursor = resolveOpaqueAgentInput(rawCursor) || null;
    const rawLimit = Number(req.nextUrl.searchParams.get("limit") || 50);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 50;
    const networkData = await getAgentNetworkData(emailLower, {
      bypassCache: fresh,
      usePrimary: fresh,
      cursor,
      limit,
    });
    const response = NextResponse.json({
      success: true,
      ...sanitizeAgentNetworkForClient(networkData),
    });

    if (pendingRefCookie && shouldClearRefCookie) {
      response.cookies.set("paayh_ref_code", "", {
        path: "/",
        maxAge: 0,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
      });
    }

    return response;
  } catch (err: any) {
    console.error("❌ Error in GET /api/agent:", err);
    return NextResponse.json(
      { error: "Something went wrong, please try again." },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "agent_post",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const body = await req.json();
    const { action, referralCode, optOutAction, refereeEmail } = body || {};

    if (action === "register" || action === "agent_register") {
      // Short-circuit cleanly ONLY when authoritative DB status confirms already an active agent
      const currentStatus = await checkIsUserAgent(emailLower, { bypassCache: true });
      if (currentStatus.lookupFailed) {
        return NextResponse.json(
          { error: "Something went wrong, please try again." },
          { status: 503 }
        );
      }
      if (currentStatus.isBanned) {
        return NextResponse.json(
          {
            error: `Agency privileges are currently suspended${currentStatus.bannedUntil ? ` until ${new Date(currentStatus.bannedUntil).toLocaleDateString()}` : ""}${currentStatus.banReason ? ` (Reason: ${currentStatus.banReason})` : ""}.`,
          },
          { status: 403 }
        );
      }
      if (currentStatus.isAgent) {
        const networkData = await getAgentNetworkData(emailLower, {
          bypassCache: true,
          usePrimary: true,
        });
        if (networkData.isAgent) {
          return NextResponse.json({
            success: true,
            alreadyAgent: true,
            message: "You are already registered as a Paayh Agent!",
            ...sanitizeAgentNetworkForClient(networkData),
          });
        }
      }

      const rateCheck = await checkAgencyStatusChangeRateLimit(emailLower);
      if (!rateCheck.allowed) {
        return NextResponse.json({ error: rateCheck.cooldownMessage }, { status: 429 });
      }

      const regResult = await registerUserAsAgent(emailLower);
      if (!regResult.success) {
        return NextResponse.json(
          { error: regResult.error || "Failed to register as Agent" },
          { status: regResult.statusCode || 400 }
        );
      }
      const networkData = await getAgentNetworkData(emailLower, {
        bypassCache: true,
        usePrimary: true,
      });
      if (!networkData.isAgent) {
        console.error("❌ Agent registration did not verify as active in primary DB:", emailLower);
        return NextResponse.json(
          { error: "Could not confirm agent activation. Please try again." },
          { status: 500 }
        );
      }
      if (!regResult.alreadyAgent) {
        await recordAgencyStatusChange(emailLower);
      }
      return NextResponse.json({
        success: true,
        ...(regResult.alreadyAgent ? { alreadyAgent: true } : {}),
        message: regResult.alreadyAgent
          ? "You are already registered as a Paayh Agent!"
          : "You are now registered as a Paayh Agent!",
        ...sanitizeAgentNetworkForClient(networkData),
      });
    }

    if (action === "bind") {
      if (typeof referralCode !== "string" || !referralCode.trim()) {
        return NextResponse.json({ error: "Referral code is required" }, { status: 400 });
      }
      const ipAddress = getTrustedClientIp(req);
      const rawDev = getRawDeviceIdFromRequest(req);
      const deviceHash = rawDev ? hashDeviceId(rawDev) : null;

      const bindResult = await bindUserToAgentByCode({
        refereeEmail: emailLower,
        referralCode: referralCode.trim(),
        ipAddress,
        deviceHash,
      });

      if (!bindResult.success) {
        const status = bindResult.statusCode || 400;
        const errResponse = NextResponse.json(
          {
            error: bindResult.error || "Could not bind referral code",
            ...(bindResult.retryable ? { retryable: true } : {}),
          },
          { status }
        );
        if (!bindResult.retryable && status >= 400 && status < 500) {
          errResponse.cookies.set("paayh_ref_code", "", {
            path: "/",
            maxAge: 0,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production",
          });
        }
        return errResponse;
      }

      const networkData = await getAgentNetworkData(emailLower, {
        bypassCache: true,
        usePrimary: true,
      });
      const response = NextResponse.json({
        success: true,
        ...(bindResult.alreadyBound ? { alreadyBound: true } : {}),
        message: "Referral code linked successfully!",
        ...sanitizeAgentNetworkForClient(networkData),
      });
      response.cookies.set("paayh_ref_code", "", {
        path: "/",
        maxAge: 0,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
      });
      return response;
    }

    if (action === "opt_out" || action === "agent_opt_out") {
      const validActions = [
        "request",
        "cancel_request",
        "accept",
        "reject",
        "agent_request",
        "agent_cancel",
        "referee_accept",
        "referee_reject",
        "force",
      ];
      if (!optOutAction || !validActions.includes(optOutAction)) {
        return NextResponse.json({ error: "Invalid opt-out action" }, { status: 400 });
      }

      if (optOutAction === "force") {
        const rateCheck = await checkAgencyStatusChangeRateLimit(emailLower);
        if (!rateCheck.allowed) {
          return NextResponse.json({ error: rateCheck.cooldownMessage }, { status: 429 });
        }
      }

      const resolvedRefereeEmail = resolveOpaqueAgentInput(refereeEmail);

      const optOutResult = await handleAgentOptOut({
        actorEmail: emailLower,
        action: optOutAction,
        targetRefereeEmail: resolvedRefereeEmail,
      });

      if (!optOutResult.success) {
        return NextResponse.json(
          { error: optOutResult.error || "Opt-out action failed" },
          { status: optOutResult.statusCode || 400 }
        );
      }

      const networkData = await getAgentNetworkData(emailLower, {
        bypassCache: true,
        usePrimary: true,
      });
      if (optOutAction === "force" && networkData.isAgent !== false) {
        console.error("❌ Agent force opt-out did not verify as inactive in primary DB:", emailLower);
        return NextResponse.json(
          { error: "Could not confirm opt-out. Please try again." },
          { status: 500 }
        );
      }

      if (optOutAction === "force") {
        await recordAgencyStatusChange(emailLower);
      }

      return NextResponse.json({
        success: true,
        message: optOutResult.message,
        ...(optOutAction === "force"
          ? {
              removedCount: optOutResult.removedCount,
              hasMore: optOutResult.hasMore,
            }
          : {}),
        ...sanitizeAgentNetworkForClient(networkData),
      });
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
  } catch (err: any) {
    console.error("❌ Error in POST /api/agent:", err);
    return NextResponse.json(
      { error: "Try again later" },
      { status: 500 }
    );
  }
}
