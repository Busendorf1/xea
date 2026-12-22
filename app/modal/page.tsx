import type { Metadata } from "next";
import { auth0 } from "@/lib/auth0";
import { redirect } from "next/navigation";
import FrontText from "@/components/FrontText/page";
import Header from "@/components/Headerhome/page";
import styles from "@/app/page.module.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Paayh | Get Started",
  robots: { index: false, follow: false },
};

export default async function ModalPage() {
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
    redirect("/logged-in?view=feed");
  }

  return (
    <div className={styles.page}>
      <Header />
      <main>
        <FrontText />
      </main>
    </div>
  );
}
