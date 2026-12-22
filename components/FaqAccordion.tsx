"use client";

import { useId, useState } from "react";
import { faqs, type FaqItem } from "./faqData";
import styles from "@/app/faq/page.module.css";

export { faqs, type FaqItem };

export default function FaqAccordion({
  faqs: items = faqs,
}: {
  faqs?: FaqItem[];
}) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const idPrefix = useId();

  const toggle = (index: number) => {
    setOpenIndex((prev) => (prev === index ? null : index));
  };

  return (
    <div className={styles.faqList}>
      {items.map((item, index) => {
        const isOpen = openIndex === index;
        const buttonId = `${idPrefix}-q-${index}`;
        const panelId = `${idPrefix}-a-${index}`;
        return (
          <div key={index} className={styles.faqItem}>
            <button
              id={buttonId}
              type="button"
              aria-expanded={isOpen}
              aria-controls={panelId}
              className={styles.question}
              onClick={() => toggle(index)}
            >
              <span>{item.question}</span>
              <span className={styles.icon} aria-hidden="true">
                {isOpen ? "−" : "+"}
              </span>
            </button>
            {isOpen && (
              <div
                id={panelId}
                role="region"
                aria-labelledby={buttonId}
                className={styles.answer}
              >
                {item.answer}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
