import Link from "next/link";
import { redirect } from "next/navigation";
import { extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";

export const dynamic = "force-dynamic";

const LOGIN_ERROR_COPY: Record<
  string,
  { title: string; message: string; primaryHref: string; primaryLabel: string }
> = {
  email_not_verified: {
    title: "Verify your email to continue",
    message:
      "Please verify your email address from the link we sent to your inbox, then sign in again.",
    primaryHref: "/user/logout",
    primaryLabel: "Sign out & retry",
  },
  session_expired: {
    title: "Your session has expired",
    message:
      "You were signed out or your session is no longer valid. Please sign in again to continue.",
    primaryHref: "/user/logout",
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

  const errorCode = urlParams.get("error")?.trim();
  if (errorCode) {
    const copy = LOGIN_ERROR_COPY[errorCode] ?? {
      title: "Unable to sign you in",
      message: "There was a problem with your sign-in request. Please try again.",
      primaryHref: "/user/logout",
      primaryLabel: "Sign in again",
    };

    return (
      <main className="flex flex-col items-center justify-center min-h-[70vh] px-4 text-center">
        <h1 className="text-xl font-semibold mb-2">{copy.title}</h1>
        <p className="text-sm text-gray-500 mb-6 max-w-md">{copy.message}</p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <a
            href={copy.primaryHref}
            className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-sm font-medium"
          >
            {copy.primaryLabel}
          </a>
          <Link
            href="/"
            className="px-4 py-2 border border-gray-300 rounded-md hover:bg-gray-100 transition-colors text-sm font-medium"
          >
            Back to Home
          </Link>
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

  redirect("/");
}
