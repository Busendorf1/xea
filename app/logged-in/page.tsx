import Link from "next/link";
import { auth0 } from "@/lib/auth0";
import { redirect } from "next/navigation";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import LoggedInClientContainer from "@/app/user/logged-in/LoggedInClientContainer";
import AccountBlockedNotice from "@/components/ui/AccountBlockedNotice";
import { getUserProfileForDashboard } from "@/lib/getUserProfileForDashboard";
import { isAdminEmail, isSessionRevokedByLogout } from "@/lib/authHelper";
import { extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";
import { resolveSharedAdForFeed } from "@/lib/feed/sharedAdResolver";
import { sanitizePublicFeedItems } from "@/lib/feed/publisherProfiles";
import { hydrateFeedPollAndStyleMetadata } from "@/lib/feed/pollVoteCache";
import { signAdImpressionToken } from "@/lib/targetingEngine";
import { transformMediaUrlsToCdn } from "@/lib/utils/cdnUrl";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import { VALID_TABS, type TabKey } from "@/lib/utils/loggedInTabs";

import { cookies } from "next/headers";

export const dynamic = "force-dynamic";

interface PageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LoggedInPage({ searchParams }: PageProps) {
  let session: Awaited<ReturnType<typeof auth0.getSession>> = null;
  let resolvedParams: Record<string, string | string[] | undefined> = {};
  let cookieStore: Awaited<ReturnType<typeof cookies>>;
  try {
    [session, resolvedParams, cookieStore] = await Promise.all([
      auth0.getSession(),
      searchParams ? searchParams : Promise.resolve({} as Record<string, string | string[] | undefined>),
      cookies(),
    ]);
  } catch (sessionErr: any) {
    console.error("❌ [LoggedInPage] Session read error:", sessionErr?.message || sessionErr);
    redirect("/login?error=auth_unavailable");
  }

  const urlParams = new URLSearchParams();
  for (const [k, v] of Object.entries(resolvedParams || {})) {
    if (typeof v === "string") urlParams.set(k, v);
    else if (Array.isArray(v) && v.length > 0 && typeof v[0] === "string") urlParams.set(k, v[0]);
  }
  const sharedAdId = extractSharedAdIdFromSearchParams(urlParams);
  const isUnavailableStatus = urlParams.get("adStatus") === "unavailable";

  if (!session || !session.user?.email) {
    if (sharedAdId) {
      redirect(`/ad/${encodeURIComponent(sharedAdId)}`);
    }
    if (isUnavailableStatus) {
      redirect("/?adStatus=unavailable");
    }
    redirect("/");
  }

  // Security: Reject unverified email sessions (e.g. unverified Username-Password signups) before hydrating SSR dashboard PII/balances
  const sessionSub = String((session.user as Record<string, unknown>)?.sub || "").trim();
  const rawSessionEmail = session.user.email.toLowerCase().trim();
  const isGenuineAppleRelay =
    sessionSub.startsWith("apple|") && rawSessionEmail.endsWith("@privaterelay.appleid.com");
  if ((session.user as Record<string, unknown>)?.email_verified !== true && !isGenuineAppleRelay) {
    redirect("/login?error=email_not_verified");
  }

  const rawView = urlParams.get("view") || undefined;

  if ((sharedAdId || isUnavailableStatus) && rawView !== "feed") {
    const forward = new URLSearchParams({ view: "feed" });
    if (sharedAdId) forward.set("sharedAdId", sharedAdId);
    if (isUnavailableStatus) forward.set("adStatus", "unavailable");
    redirect(`/logged-in?${forward.toString()}`);
  }

  const email = session.user.email.toLowerCase().trim();
  const loginAtRaw = (session.user as Record<string, unknown>)?.loginAt;
  const loginAtMs = typeof loginAtRaw === "number" && Number.isFinite(loginAtRaw) ? loginAtRaw : undefined;
  if (await isSessionRevokedByLogout(email, loginAtMs)) {
    // Route through CSRF-safe server-side revocation cleanup instead of redirecting to /,
    // which would ping-pong infinitely with middleware when the stale session cookie remains.
    redirect("/auth/clear-revoked");
  }

  const isAdmin = isAdminEmail(email);
  (session.user as any).isAdmin = isAdmin;

  let profileResult;
  try {
    profileResult = await getUserProfileForDashboard(session);
  } catch (err: any) {
    console.warn("⚠️ [LoggedInPage] Initial profile fetch error, retrying:", err?.message || err);
    try {
      await new Promise((r) => setTimeout(r, 600));
      profileResult = await getUserProfileForDashboard(session);
    } catch (retryErr: any) {
      console.error("❌ [LoggedInPage] Persistent profile fetch failure:", retryErr?.message || retryErr);
      // Render a static recoverable notice instead of redirecting to /logged-in?retry=1 or
      // /user/profile-setup (which auto-redirects back to /logged-in for onboarded users).
      return (
        <main
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "70vh",
            padding: "24px 16px",
            textAlign: "center",
            background: "var(--bg-color, transparent)",
            color: "var(--text-main, #111827)",
          }}
        >
          <h1 style={{ fontSize: "1.25rem", fontWeight: 600, marginBottom: "8px" }}>
            Unable to load your dashboard
          </h1>
          <p
            style={{
              fontSize: "0.875rem",
              color: "var(--text-muted, #6b7280)",
              marginBottom: "24px",
              maxWidth: "420px",
              lineHeight: 1.5,
            }}
          >
            We hit a temporary issue while loading your account details. Please try again in a moment.
          </p>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "center",
              gap: "12px",
            }}
          >
            <a
              href="/logged-in?view=feed"
              style={{
                padding: "9px 18px",
                background: "var(--primary, #2563eb)",
                color: "#ffffff",
                borderRadius: "8px",
                fontSize: "0.875rem",
                fontWeight: 500,
                textDecoration: "none",
              }}
            >
              Try again
            </a>
            <Link
              href="/"
              style={{
                padding: "9px 18px",
                border: "1px solid var(--border-color, rgba(128,128,128,0.35))",
                color: "var(--text-main, inherit)",
                borderRadius: "8px",
                fontSize: "0.875rem",
                fontWeight: 500,
                textDecoration: "none",
              }}
            >
              Back to Home
            </Link>
            <Link
              href="/user/logout?scope=device&reason=signout"
              style={{
                padding: "9px 12px",
                color: "var(--text-muted, #6b7280)",
                fontSize: "0.875rem",
                textDecoration: "underline",
              }}
            >
              Sign out
            </Link>
          </div>
        </main>
      );
    }
  }

  if (profileResult.blockedAccount) {
    return <AccountBlockedNotice blocked={profileResult.blockedAccount} />;
  }

  if (profileResult.redirectUrl) {
    if (profileResult.redirectUrl === "/user/profile-setup") {
      redirect("/user/profile-setup?from=logged-in");
    }
    redirect(profileResult.redirectUrl);
  }

  if (!profileResult.user || !profileResult.parsedInterest || !profileResult.email) {
    redirect("/user/profile-setup?from=logged-in");
  }

  const isOpenPinResetMode = urlParams.get("openPinReset") === "1";
  const isSharedAdMode = Boolean(sharedAdId || isUnavailableStatus);
  const rawTabCookie = cookieStore.get("paayh_active_tab")?.value;
  const candidateView = rawView || rawTabCookie || "feed";
  const normalizedCandidate = candidateView === "mynews" ? "myads" : candidateView;
  const requestedView: TabKey = isSharedAdMode || isOpenPinResetMode
    ? "feed"
    : VALID_TABS.includes(normalizedCandidate as TabKey)
    ? (normalizedCandidate as TabKey)
    : "feed";

  let resolvedSharedAdId: string | null = sharedAdId;
  let resolvedSharedAdUnavailable = Boolean(isUnavailableStatus);
  let resolvedSharedAd: any = null;
  let resolvedSharedAdProfiles: Record<string, any> = {};

  if (sharedAdId && !isUnavailableStatus) {
    const sharedResult = await resolveSharedAdForFeed({
      sharedAdId,
      offset: 0,
      pageAds: [],
      profilesMap: {},
    });
    if (sharedResult.sharedAdUnavailable || sharedResult.pageAds.length === 0) {
      resolvedSharedAdId = null;
      resolvedSharedAdUnavailable = true;
    } else {
      const rawAd = sharedResult.pageAds[0];
      const servedAt = Date.now();
      const hasCpi =
        rawAd.cost_per_impression !== undefined && rawAd.cost_per_impression !== null;
      const hasImp = rawAd.impressions !== undefined && rawAd.impressions !== null;
      const isPlatformPost =
        (rawAd as any).is_platform_post === true ||
        Boolean(
          rawAd.is_admin_post ||
            isAdminEmail(rawAd.user_email || (rawAd as any).email) ||
            ((rawAd as any).is_platform_post !== false &&
              ((hasCpi && Number(rawAd.cost_per_impression) <= 0) ||
                (hasImp && Number(rawAd.impressions) <= 0)))
        );
      const token = signAdImpressionToken(String(rawAd.id), email, servedAt);
      resolvedSharedAdId = String(rawAd.id);
      const signedSharedAd = {
        ...rawAd,
        ad_media: transformMediaUrlsToCdn(rawAd.ad_media, "https://paayh.com"),
        is_admin_post: isPlatformPost,
        is_platform_post: isPlatformPost,
        _token: token,
        _served_at: servedAt,
        verification_token: token,
        served_at: servedAt,
      };
      const hydratedSharedAds = await hydrateFeedPollAndStyleMetadata(
        supabaseAdmin,
        [signedSharedAd],
        email
      );
      const sanitizedShared = sanitizePublicFeedItems(hydratedSharedAds, sharedResult.profilesMap || {}, {
        viewerEmail: email,
        viewerMutuals: Array.isArray((profileResult.user as any)?.mutuals)
          ? ((profileResult.user as any).mutuals as string[])
          : null,
      });
      resolvedSharedAd = sanitizedShared.items[0] || null;
      resolvedSharedAdProfiles = sanitizedShared.profiles || {};
    }
  }

  const clicks = Number(profileResult.user.monetization_clicks) || 0;
  const initialAtwTier = profileResult.user.atw_tier || "ATW1";
  const isExemptAccount = isAdmin || Boolean(profileResult.user.is_career || profileResult.user.is_affiliate);
  const monetizationState = computeEffectiveMonetizationStatus({
    email,
    monetized: profileResult.user.monetized,
    monetization_clicks: clicks,
    has_cancelled_monetization: profileResult.user.has_cancelled_monetization,
    is_career: profileResult.user.is_career,
    is_affiliate: profileResult.user.is_affiliate,
    affiliate_role: (profileResult.user as any).affiliate_role ?? null,
    isExempt: isExemptAccount,
  });
  const initialHasCancelled = monetizationState.hasCancelled;
  const initialMonetizationDisabled = monetizationState.explicitlyDisabled;
  const initialMonetized = monetizationState.isMonetized;

  // Security (H-1): Never pass raw Auth0 SessionData (which includes tokenSet.idToken/accessToken/refreshToken)
  // into client components / RSC flight HTML. Pass only safe public user display fields.
  const clientSafeSession = {
    user: {
      email,
      name: typeof session.user.name === "string" ? session.user.name : undefined,
      picture: typeof session.user.picture === "string" ? session.user.picture : undefined,
      sub: typeof session.user.sub === "string" ? session.user.sub : undefined,
      email_verified: Boolean((session.user as Record<string, unknown>)?.email_verified),
      loginAt: loginAtMs,
      isAdmin,
    },
  };

  return (
    <LoggedInClientContainer 
      session={clientSafeSession} 
      initialMonetized={initialMonetized}
      initialHasCancelled={initialHasCancelled}
      initialMonetizationDisabled={initialMonetizationDisabled}
      initialClicks={clicks}
      initialAtwTier={initialAtwTier}
      initialTab={requestedView}
      initialOpenPinReset={isOpenPinResetMode}
      user={profileResult.user}
      parsedInterest={profileResult.parsedInterest}
      email={profileResult.email}
      initialAds={isSharedAdMode ? undefined : profileResult.initialAds}
      initialProfiles={isSharedAdMode ? {} : profileResult.initialProfiles}
      initialHighlights={isSharedAdMode ? [] : profileResult.initialHighlights}
      initialHighlightProfiles={isSharedAdMode ? {} : profileResult.initialHighlightProfiles}
      initialSharedAdId={resolvedSharedAdId}
      initialSharedAdUnavailable={resolvedSharedAdUnavailable}
      initialSharedAd={resolvedSharedAd}
      initialSharedAdProfiles={resolvedSharedAdProfiles}
    />
  );
}
