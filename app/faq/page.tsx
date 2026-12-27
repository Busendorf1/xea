import type { Metadata } from "next";
import { headers } from "next/headers";
import HeaderJoin from "@/components/HeaderJoin/page";
import Footer from "@/components/Footer/page";
import FaqAccordion from "@/components/FaqAccordion";
import { faqs } from "@/components/faqData";
import styles from "./page.module.css";

export const metadata: Metadata = {
  title: "Frequently Asked Questions | Paayh",
  description: "See how guaranteed watch time, chosen Listener interests, 49.2% to 82% attention rewards, and live bot interception records work for you.",
  alternates: {
    canonical: "/faq",
  },
};

export default async function FAQPage() {
  const nonce = (await headers()).get("x-nonce") || undefined;
  const faqJsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: item.answer,
      },
    })),
  }).replace(/</g, "\\u003c");

  return (
    <>
      <HeaderJoin />
      <main className={styles.container}>
        <script
          type="application/ld+json"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: faqJsonLd }}
        />
        <h1 className={styles.title}>Frequently Asked Questions</h1>
        <FaqAccordion faqs={faqs} />
      </main>
      <Footer />
    </>
  );
}
