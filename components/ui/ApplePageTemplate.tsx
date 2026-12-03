"use client";

import React from "react";
import styles from "./ApplePageTemplate.module.css";

interface ApplePageShellProps {
  title?: string;
  subtitle?: string;
  icon?: React.ReactNode;
  rightSlot?: React.ReactNode;
  wide?: boolean;
  className?: string;
  children: React.ReactNode;
}

export function ApplePageShell({
  title,
  subtitle,
  icon,
  rightSlot,
  wide = false,
  className = "",
  children,
}: ApplePageShellProps) {
  return (
    <div className={`${styles.shell} ${wide ? styles.shellWide : ""} ${className}`.trim()}>
      {(title || subtitle || rightSlot) && (
        <header className={styles.header}>
          <div className={styles.headerLead}>
            {icon ? <span className={styles.headerIcon}>{icon}</span> : null}
            <div>
              {title ? <h1 className={styles.title}>{title}</h1> : null}
              {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
            </div>
          </div>
          {rightSlot ? <div className={styles.headerRight}>{rightSlot}</div> : null}
        </header>
      )}
      {children}
    </div>
  );
}

interface AppleSectionProps {
  title?: string;
  meta?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

export function AppleSection({
  title,
  meta,
  icon,
  className = "",
  children,
}: AppleSectionProps) {
  return (
    <section className={`${styles.section} ${className}`.trim()}>
      {(title || meta) && (
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitleWrap}>
            {icon ? <span className={styles.headerIcon}>{icon}</span> : null}
            {title ? <h2 className={styles.sectionTitle}>{title}</h2> : null}
          </div>
          {meta ? <span className={styles.sectionMeta}>{meta}</span> : null}
        </div>
      )}
      {children}
    </section>
  );
}

interface AppleFormGridProps {
  className?: string;
  children: React.ReactNode;
}

export function AppleFormGrid({ className = "", children }: AppleFormGridProps) {
  return <div className={`${styles.grid2} ${className}`.trim()}>{children}</div>;
}
