"use client";

import React from "react";
import styles from "./Switch.module.css";

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
  ariaDescribedBy?: string;
  size?: "sm" | "md";
  className?: string;
}

export default function Switch({
  checked,
  onChange,
  disabled = false,
  id,
  ariaLabel,
  ariaDescribedBy,
  size = "md",
  className = "",
}: SwitchProps) {
  return (
    <label
      className={`${styles.root} ${size === "sm" ? styles.sm : styles.md} ${
        checked ? styles.checked : ""
      } ${disabled ? styles.disabled : ""} ${className}`}
    >
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className={styles.input}
      />
      <span className={styles.track} aria-hidden="true">
        <span className={styles.thumb} />
      </span>
    </label>
  );
}
