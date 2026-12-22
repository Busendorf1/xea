import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth0 } from "@/lib/auth0";
import HeaderJoin from "@/components/HeaderJoin/page";
import Footer from "@/components/Footer/page";
import styles from "@/app/about/page.module.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Business Updates | Paayh",
  description:
    "Product updates, platform announcements, and release notes from Paayh.",
  alternates: { canonical: "/business-update" },
};

export default async function BusinessUpdatePage() {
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
    redirect("/logged-in?view=news");
  }

  return (
    <>
      <HeaderJoin />
      <main className={styles.container}>
        <h1 className={styles.title}>Business Updates</h1>
        <section className={styles.section}>
          <p className={styles.sectionText}>
            Sign in to view live platform announcements, campaign highlights, and
            product updates tailored to your account.
          </p>
          <p className={styles.sectionText}>
            <a
              href={`/auth/login?returnTo=${encodeURIComponent("/logged-in?view=news")}`}
              className={styles.link}
            >
              Sign in to view updates
            </a>{" "}
            or explore our{" "}
            <Link href="/about" className={styles.link}>
              About
            </Link>{" "}
            and{" "}
            <Link href="/faq" className={styles.link}>
              FAQ
            </Link>{" "}
            pages.
          </p>
        </section>
      </main>
      <Footer />
    </>
  );
}
