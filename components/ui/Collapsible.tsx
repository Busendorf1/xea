import React, { useRef, useEffect } from "react";
import styles from "./Collapsible.module.css";

interface CollapsibleProps {
  isOpen: boolean;
  children: React.ReactNode;
  className?: string;
}

export default function Collapsible({
  isOpen,
  children,
  className = "",
}: CollapsibleProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hasMountedRef = useRef(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      el.style.setProperty("--collapsible-max-height", isOpen ? "none" : "0px");
      return;
    }

    if (isOpen) {
      const height = el.scrollHeight;
      el.style.setProperty("--collapsible-max-height", `${height}px`);
      const timer = setTimeout(() => {
        if (containerRef.current) {
          containerRef.current.style.setProperty("--collapsible-max-height", "none");
        }
      }, 400);
      return () => clearTimeout(timer);
    } else {
      const height = el.scrollHeight;
      el.style.setProperty("--collapsible-max-height", `${height}px`);
      const frame = requestAnimationFrame(() => {
        if (containerRef.current) {
          containerRef.current.style.setProperty("--collapsible-max-height", "0px");
        }
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [isOpen]);

  const classes = [
    styles.collapsible,
    isOpen ? styles.expanded : styles.collapsed,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div ref={containerRef} className={classes}>
      {children}
    </div>
  );
}
