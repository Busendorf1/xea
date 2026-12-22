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

export default async function HelpCenterPage() {
  let session: Awaited<ReturnType<typeof auth0.getSession>> = null;
  try {
    session = await auth0.getSession();
  } catch {
    session = null;
  }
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
      <HelpCenter session={clientSafeSession} />
      <Footer />
    </>
  );
}
