import React from "react";
import { redirect } from "next/navigation";
import { auth0 } from "@/lib/auth0";
import PitchRequestsPage from "@/components/PitchRequests/PitchRequestsPage";

export const dynamic = "force-dynamic";

export default async function PitchRequestsRoute({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth0.getSession().catch(() => null);
  const email = session?.user?.email;
  if (!email) {
    redirect("/login");
  }

  const resolved = searchParams ? await searchParams : {};
  const rawAdId = resolved.adId;
  const adId = typeof rawAdId === "string" ? rawAdId.trim() : "";

  return <PitchRequestsPage adId={adId} />;
}
