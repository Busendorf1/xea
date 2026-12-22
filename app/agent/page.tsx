import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth0 } from "@/lib/auth0";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Agent Network | Paayh",
  robots: { index: false, follow: false },
};

export default async function AgentRoute() {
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
    redirect("/logged-in?view=agent");
  }

  redirect(`/auth/login?returnTo=${encodeURIComponent("/logged-in?view=agent")}`);
}
