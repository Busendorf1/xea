import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";
import styles from "./page.module.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign In | Paayh",
  robots: { index: false, follow: false },
};

function sanitizeReturnTo(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "/logged-in?view=feed";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return "/logged-in?view=feed";
  }
  return trimmed;
}

const LOGIN_ERROR_COPY: Record<
  string,
  { title: string; message: string; primaryHref: string; primaryLabel: string }
> = {
  email_not_verified: {
    title: "Verify your email to continue",
    message:
      "Please verify your email address from the link we sent to your inbox, then sign in again.",
    primaryHref: "/user/logout?scope=device&reason=signout",
    primaryLabel: "Sign out & retry",
  },
  session_expired: {
    title: "Your session has expired",
    message:
      "You were signed out or your session is no longer valid. Please sign in again to continue.",
    primaryHref: "/user/logout?scope=device&reason=signout",
    primaryLabel: "Sign in again",
  },
  auth_unavailable: {
    title: "Authentication temporarily unavailable",
    message:
      "We couldn't verify your session right now. Please wait a moment and try again.",
    primaryHref: "/logged-in?view=feed",
    primaryLabel: "Try again",
  },
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const urlParams = new URLSearchParams();
  for (const [k, v] of Object.entries(resolved)) {
    if (typeof v === "string") urlParams.set(k, v);
    else if (Array.isArray(v) && v.length > 0 && typeof v[0] === "string") urlParams.set(k, v[0]);
  }

  const returnTo = sanitizeReturnTo(urlParams.get("returnTo"));
  const errorCode = urlParams.get("error")?.trim();
  if (errorCode) {
    const copy = LOGIN_ERROR_COPY[errorCode] ?? {
      title: "Unable to sign you in",
      message: "There was a problem with your sign-in request. Please try again.",
      primaryHref: "/user/logout?scope=device&reason=signout",
      primaryLabel: "Sign in again",
    };

    const logoutReason = errorCode === "session_expired" ? "expired_24h" : "signout";
    const primaryHref =
      errorCode === "auth_unavailable"
        ? returnTo
        : `/user/logout?scope=device&reason=${logoutReason}&returnTo=${encodeURIComponent(returnTo)}`;

    return (
      <main className={styles.container}>
        <div className={styles.card}>
          <h1 className={styles.title}>{copy.title}</h1>
          <p className={styles.message}>{copy.message}</p>
          <div className={styles.actions}>
            <a href={primaryHref} className={styles.primaryLink}>
              {copy.primaryLabel}
            </a>
            <Link href="/" className={styles.secondaryLink}>
              Back to Home
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const sharedAdId = extractSharedAdIdFromSearchParams(urlParams);
  if (sharedAdId) {
    redirect(`/ad/${encodeURIComponent(sharedAdId)}`);
  }

  if (urlParams.get("adStatus") === "unavailable") {
    redirect("/?adStatus=unavailable");
  }

  if (urlParams.has("returnTo")) {
    redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  }

  redirect("/");
}
