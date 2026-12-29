import { auth0 } from "@/lib/auth0";
import HelpCenter from "@/components/HelpCenter/page";
import Header from "@/components/Header/page";
import Footer from "@/components/Footer/page";

export const metadata = {
  title: "Help Center | Paayh",
  description: "Submit a complaint, report an issue, or request information. Our team will respond as soon as possible.",
  alternates: {
    canonical: "/help",
  },
};

export default async function HelpCenterPage({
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
  const resolvedParams = searchParams ? await searchParams.catch(() => ({})) : {};
  const qs = new URLSearchParams();
  const initialQuery: Record<string, string> = {};
  for (const [key, raw] of Object.entries(resolvedParams || {})) {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val === "string") {
      qs.set(key, val);
      initialQuery[key] = val;
    }
  }
  const initialReturnTo = qs.toString() ? `/help?${qs.toString()}` : "/help";
  const clientSafeSession = session?.user
    ? {
        user: {
          email: typeof session.user.email === "string" ? session.user.email : undefined,
          name: typeof session.user.name === "string" ? session.user.name : undefined,
          picture: typeof session.user.picture === "string" ? session.user.picture : undefined,
          sub: typeof session.user.sub === "string" ? session.user.sub : undefined,
        },
      }
    : null;

  return (
    <>
      <Header />
      <HelpCenter
        session={clientSafeSession}
        initialReturnTo={initialReturnTo}
        initialQuery={initialQuery}
      />
      <Footer />
    </>
  );
}
