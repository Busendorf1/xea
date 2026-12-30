"use client";

import React, { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { X } from "lucide-react";
import { AdStudioPanelContent, type AdStudioRailProps } from "./AdStudioRail";
import styles from "./MobileSummarySheet.module.css";

interface MobileSummarySheetProps extends AdStudioRailProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function MobileSummarySheet({
  isOpen,
  onClose,
  ...panelProps
}: MobileSummarySheetProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    prevFocusRef.current =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const prevOverflow = typeof document !== "undefined" ? document.body.style.overflow : "";
    if (typeof document !== "undefined") {
      document.body.style.overflow = "hidden";
    }
    const focusTimer = window.setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 30);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKey);
      if (typeof document !== "undefined") {
        document.body.style.overflow = prevOverflow;
      }
      prevFocusRef.current?.focus?.();
    };
  }, [isOpen, onClose]);

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          className={styles.overlay}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
          role="dialog"
          aria-modal="true"
          aria-label="Campaign preview and cost summary"
        >
          <motion.div
            className={styles.sheet}
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.handleWrap}>
              <span className={styles.handle} aria-hidden="true" />
            </div>
            <div className={styles.sheetHeader}>
              <h3 className={styles.sheetTitle}>Preview &amp; Cost</h3>
              <button
                ref={closeBtnRef}
                type="button"
                className={styles.closeBtn}
                onClick={onClose}
                aria-label="Close preview sheet"
              >
                <X size={18} />
              </button>
            </div>
            <div className={styles.sheetBody}>
              <AdStudioPanelContent {...panelProps} compactMode />
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
