import type { Metadata } from "next";
import { headers } from "next/headers";
import { auth0 } from "@/lib/auth0";
import { redirect } from "next/navigation";
import { isSessionRevokedByLogout } from "@/lib/authHelper";
import ModalLandingPage from "@/components/ModalLanding/page";
import PublicSharedAdView from "@/app/ad/[id]/PublicSharedAdView";
import { extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Paayh | Monetize Your Attention",
  description:
    "Connect Promoters seeking guaranteed 20 to 40 second human watch time with Listeners who choose the topics they care about and earn attention rewards.",
  alternates: {
    canonical: "/",
  },
};

const LANDING_JSON_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      name: "Paayh",
      legalName: "East Sixties Limited",
      url: "https://paayh.com",
    },
    {
      "@type": "WebSite",
      name: "Paayh",
      url: "https://paayh.com",
      description:
        "Social Attention Network connecting Promoters and Listeners with verified human watch time.",
    },
  ],
}).replace(/</g, "\\u003c");

export default async function Home({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  let session: Awaited<ReturnType<typeof auth0.getSession>> = null;
  try {
    session = await auth0.getSession();
  } catch {
    session = null;
  }

  const resolvedParams = searchParams ? await searchParams : {};
  const urlParams = new URLSearchParams();
  for (const [k, v] of Object.entries(resolvedParams)) {
    if (typeof v === "string") urlParams.set(k, v);
    else if (Array.isArray(v) && v.length > 0 && typeof v[0] === "string") urlParams.set(k, v[0]);
  }

  const sharedAdId = extractSharedAdIdFromSearchParams(urlParams);
  const isUnavailableStatus = urlParams.get("adStatus") === "unavailable";

  // If user is authenticated with a verified, non-revoked session, redirect directly to home feed.
  // Checking email_verified and revocation matches app/logged-in/page.tsx to prevent / <-> /logged-in loops.
  if (session?.user?.email) {
    const sub = String((session.user as Record<string, unknown>)?.sub || "").trim();
    const emailLower = session.user.email.toLowerCase().trim();
    const isGenuineAppleRelay =
      sub.startsWith("apple|") && emailLower.endsWith("@privaterelay.appleid.com");
    const isVerifiedSession =
      (session.user as Record<string, unknown>)?.email_verified === true || isGenuineAppleRelay;
    if (isVerifiedSession) {
      const loginAtRaw = (session.user as Record<string, unknown>)?.loginAt;
      const loginAtMs =
        typeof loginAtRaw === "number" && Number.isFinite(loginAtRaw) ? loginAtRaw : undefined;
      const isRevoked = await isSessionRevokedByLogout(emailLower, loginAtMs);
      if (!isRevoked) {
        const forward = new URLSearchParams({ view: "feed" });
        if (sharedAdId) forward.set("sharedAdId", sharedAdId);
        if (isUnavailableStatus) forward.set("adStatus", "unavailable");
        redirect(`/logged-in?${forward.toString()}`);
      }
    }
  }

  // Unauthenticated shared ad links must render ONLY the shared ad (not the landing modal)
  if (sharedAdId) {
    redirect(`/ad/${encodeURIComponent(sharedAdId)}`);
  }

  if (isUnavailableStatus) {
    return <PublicSharedAdView unavailable />;
  }

  // Guest users visiting https://paayh.com see the dialogue concierge landing experience
  const nonce = (await headers()).get("x-nonce") || undefined;
  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce}
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: LANDING_JSON_LD }}
      />
      <ModalLandingPage />
    </>
  );
}
