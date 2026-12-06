"use client";

import React, { useRef, useState } from "react";
import { motion } from "framer-motion";
import { LineChart } from "lucide-react";
import styles from "../adminStyles";

/** Subtle Apple magnetic hover wrapper pulling gently toward cursor (±4px). */
export function MagneticButton({
  children,
  className = "",
  onClick,
  disabled = false,
  title,
  ariaLabel,
  strength = 0.24,
  role,
  ariaSelected,
}: {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  strength?: number;
  role?: React.AriaRole;
  ariaSelected?: boolean;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const handleMouseMove = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const dx = (e.clientX - (rect.left + rect.width / 2)) * strength;
    const dy = (e.clientY - (rect.top + rect.height / 2)) * strength;
    const nextX = Math.max(-4, Math.min(4, Math.round(dx * 2) / 2));
    const nextY = Math.max(-4, Math.min(4, Math.round(dy * 2) / 2));
    setOffset((prev) =>
      prev.x === nextX && prev.y === nextY ? prev : { x: nextX, y: nextY }
    );
  };

  const handleMouseLeave = () => {
    setOffset((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
  };

  return (
    <motion.button
      ref={ref}
      type="button"
      role={role}
      aria-selected={ariaSelected}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel || title}
      className={className}
      animate={offset}
      transition={{ type: "spring", stiffness: 320, damping: 22, mass: 0.4 }}
      whileTap={disabled ? undefined : { scale: 0.96 }}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onClick={onClick}
    >
      {children}
    </motion.button>
  );
}

export function GraphTriggerButton({
  title,
  ariaLabel,
  onClick,
  size = "sm",
}: {
  title: string;
  ariaLabel?: string;
  onClick: () => void;
  size?: "sm" | "md";
}) {
  return (
    <MagneticButton
      className={`${styles.edGraphBtn} ${size === "md" ? styles.edGraphBtnMd : ""}`}
      title={title}
      ariaLabel={ariaLabel || title}
      strength={0.32}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <LineChart size={size === "md" ? 14 : 12} />
    </MagneticButton>
  );
}
