"use client";

import React from "react";
import { Check } from "lucide-react";
import styles from "./FormStepProgress.module.css";

export interface FormStepProgressProps {
  steps: string[];
  currentStep: number;
  onStepClick?: (stepIndex: number) => void;
  className?: string;
  variant?: "default" | "monochrome";
  /** Optional upper bound (inclusive) enabling jump-forward to previously visited steps. */
  maxClickableStep?: number;
}

export default function FormStepProgress({
  steps,
  currentStep,
  onStepClick,
  className = "",
  variant = "default",
  maxClickableStep,
}: FormStepProgressProps) {
  const effectiveMaxClickable =
    typeof maxClickableStep === "number" ? maxClickableStep : currentStep - 1;

  return (
    <nav
      className={`${styles.progressContainer} ${
        variant === "monochrome" ? styles.monochrome : ""
      } ${className}`}
      aria-label="Progress tracker"
    >
      {steps.map((label, idx) => {
        const isActive = idx === currentStep;
        const isCompleted = idx < currentStep;
        const isVisitedForward = idx > currentStep && idx <= effectiveMaxClickable;
        const isClickable =
          !isActive && idx <= effectiveMaxClickable && typeof onStepClick === "function";

        return (
          <div
            key={label}
            className={`${styles.progressStep} ${
              isActive
                ? styles.activeStep
                : isCompleted
                ? styles.completedStep
                : isVisitedForward
                ? styles.visitedStep
                : ""
            } ${isClickable ? styles.clickableStep : ""}`}
            onClick={() => {
              if (isClickable) {
                onStepClick(idx);
              }
            }}
            role={isClickable ? "button" : undefined}
            tabIndex={isClickable ? 0 : undefined}
            onKeyDown={(e) => {
              if (isClickable && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onStepClick(idx);
              }
            }}
            aria-current={isActive ? "step" : undefined}
            title={label}
          >
            <div className={styles.stepNumber}>
              {isCompleted ? <Check size={13} strokeWidth={2.6} /> : idx + 1}
            </div>
            <span className={styles.stepLabel}>{label}</span>
            {idx < steps.length - 1 && <div className={styles.stepLine} />}
          </div>
        );
      })}
    </nav>
  );
}
