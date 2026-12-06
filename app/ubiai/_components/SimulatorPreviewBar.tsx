"use client";

import React from "react";
import type { ButtonStyle, PageState } from "../gameData";
import styles from "../ubiaiSimulator.module.css";

interface SimulatorPreviewBarProps {
  turn: number;
  pageState: PageState;
  previewFlash: boolean;
  onResetBaseline: () => void;
  onGoHome: () => void;
}

function getButtonVariantClass(btn: ButtonStyle): string {
  const bg = (btn.bg || "#111111").toLowerCase();
  if (bg.includes("#0d47a1")) return styles.btnGradientFive;
  if (bg.includes("#2cc7d2")) return styles.btnGradientLeftThird;
  switch (bg) {
    case "#1565c0":
      return styles.btnSharedBlue;
    case "#16b8c4":
      return styles.btnFlatCyan;
    case "#8adce2":
      return styles.btnAlphaDoubledCart;
    case "#888888":
      return styles.btnAlphaDoubledCancel;
    case "#ffffff":
      return styles.btnSecondaryBroken;
    case "#9e9e9e":
      return styles.btnGrayDisabled;
    case "#2563eb":
      return styles.btnBlueActive;
    case "#111111":
    default:
      return styles.btnBlack;
  }
}

export default function SimulatorPreviewBar({
  turn,
  pageState,
  previewFlash,
  onResetBaseline,
  onGoHome,
}: SimulatorPreviewBarProps) {
  return (
    <header className={styles.previewBar}>
      <div className={styles.previewInner}>
        <div className={styles.previewHeader}>
          <span className={styles.previewHeaderTitle}>
            <span className={styles.previewDot} />
            Live Preview · Stage {turn}
          </span>
          <div className={styles.previewActions}>
            <button
              type="button"
              onClick={onResetBaseline}
              className={styles.previewResetBtn}
            >
              Reset baseline
            </button>
            <button
              type="button"
              onClick={onGoHome}
              className={styles.previewResetBtn}
            >
              Home
            </button>
          </div>
        </div>

        <div className={`${styles.previewSurface} ${previewFlash ? styles.flash : ""}`}>
          {pageState.elements
            .filter((el) => el.placement === "ABOVE")
            .map((el) => (
              <div key={el.id} className={styles.auxPanel}>
                {el.text}
              </div>
            ))}

          <div className={styles.previewButtonsRow}>
            {pageState.cart.visible !== false && (
              <button
                type="button"
                className={`${styles.simBtnBase} ${getButtonVariantClass(pageState.cart)}`}
              >
                {pageState.cart.label || "Add to Cart"}
              </button>
            )}
            {pageState.cancel.visible !== false && (
              <button
                type="button"
                className={`${styles.simBtnBase} ${getButtonVariantClass(pageState.cancel)}`}
              >
                {pageState.cancel.label || "Cancel"}
              </button>
            )}
          </div>

          {pageState.elements
            .filter((el) => el.placement === "BELOW")
            .map((el) => (
              <div key={el.id} className={styles.auxText}>
                {el.text}
              </div>
            ))}
        </div>
      </div>
    </header>
  );
}
