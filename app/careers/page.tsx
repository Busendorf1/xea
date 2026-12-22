import type { Metadata } from "next";
import Footer from "@/components/Footer/page";
import HeaderJoin from "@/components/HeaderJoin/page";
import Careers from "@/components/Careers/page";
import styles from "../join/page.module.css";

export const metadata: Metadata = {
  title: "Careers | Paayh",
  description: "Join the Paayh team. We are building the future of the attention economy.",
  alternates: { canonical: "/careers" },
};

export default function CareersPage() {
  return (
    <div className={styles.page}>
      <HeaderJoin />
      <main>
        <Careers />
      </main>
      <Footer />
    </div>
  );
}
