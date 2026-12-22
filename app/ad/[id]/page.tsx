import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth0 } from "@/lib/auth0";
import { resolvePublicAdAvailability, resolvePublicSharedAdDetail } from "@/lib/ads/publicAdResolver";
import { decodeAdBlurbToken, decodeSharedAdParam, encodeAdBlurbToken } from "@/lib/utils/adShare";
import PublicSharedAdView from "./PublicSharedAdView";

export const dynamic = "force-dynamic";

function safeDecodeParam(rawId: string): string {
  try {
    return decodeURIComponent(rawId || "");
  } catch {
    return rawId || "";
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id: rawId } = await params;
  const uriDecoded = safeDecodeParam(rawId);
  const decodedId = decodeSharedAdParam(uriDecoded);
  if (!decodedId) {
    return {
      title: "Shared Ad | Paayh",
      robots: { index: false, follow: false },
    };
  }

  const detail = await resolvePublicSharedAdDetail(decodedId);
  if (!detail.available) {
    return {
      title: "Ad Unavailable | Paayh",
      robots: { index: false, follow: false },
    };
  }

  const adTitle =
    (typeof detail.ad.product_name === "string" && detail.ad.product_name.trim()) ||
    "Featured Ad on Paayh";
  const adDescription =
    (typeof detail.ad.ad_content === "string" && detail.ad.ad_content.trim().slice(0, 160)) ||
    "View this shared ad and earn rewards for your attention on Paayh.";

  return {
    title: `${adTitle} | Paayh`,
    description: adDescription,
    alternates: { canonical: `/ad/${encodeURIComponent(rawId)}` },
    robots: { index: false, follow: false },
    openGraph: {
      title: `${adTitle} | Paayh`,
      description: adDescription,
      type: "website",
    },
  };
}

/**
 * Canonical Shared Ad & Deep Link Handler (/ad/[id]).
 * - Authenticated verified users redirect directly into the feed single-ad view.
 * - Unauthenticated users render ONLY that single public-safe ad.
 * - Expired / completed / missing ads NEVER show 404 or silently show the full feed.
 */
export default async function SharedAdDeepLinkPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: rawId } = await params;
  const uriDecoded = safeDecodeParam(rawId);
  const decodedId = decodeSharedAdParam(uriDecoded);

  let isAuthenticated = false;
  try {
    const session = await auth0.getSession();
    isAuthenticated = Boolean(
      session?.user?.email && session.user.email_verified !== false
    );
  } catch {
    isAuthenticated = false;
  }

  if (isAuthenticated) {
    if (!decodedId) {
      redirect("/logged-in?view=feed&adStatus=unavailable");
    }
    const resolution = await resolvePublicAdAvailability(decodedId);
    if (!resolution.available) {
      redirect("/logged-in?view=feed&adStatus=unavailable");
    }
    const maskedParam = decodeAdBlurbToken(uriDecoded)
      ? uriDecoded.trim()
      : encodeAdBlurbToken(resolution.adId);
    redirect(`/logged-in?view=feed&sharedAdId=${encodeURIComponent(maskedParam)}`);
  }

  if (!decodedId) {
    return <PublicSharedAdView unavailable reason="invalid_id" />;
  }

  const detail = await resolvePublicSharedAdDetail(decodedId);
  if (!detail.available) {
    return <PublicSharedAdView unavailable reason={detail.reason} adId={decodedId} />;
  }

  return <PublicSharedAdView ad={detail.ad} profile={detail.profile} adId={detail.ad.id} />;
}
