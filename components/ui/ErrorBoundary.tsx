"use client";

import React from "react";

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallback?: React.ReactNode;
  label?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ""}]`, error, info?.componentStack);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false });
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      return (
        <div
          role="alert"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "10px",
            padding: "20px",
            borderRadius: "12px",
            border: "1px solid var(--border-color, rgba(128,128,128,0.22))",
            background: "var(--card-bg, rgba(128,128,128,0.06))",
            color: "var(--text-main, inherit)",
            textAlign: "center",
            fontSize: "0.875rem",
          }}
        >
          <span>
            {this.props.label ? `${this.props.label} failed to render.` : "This section failed to render."}
          </span>
          <button
            type="button"
            onClick={this.handleRetry}
            style={{
              padding: "6px 14px",
              borderRadius: "999px",
              border: "1px solid var(--border-color, rgba(128,128,128,0.3))",
              background: "transparent",
              color: "inherit",
              fontSize: "0.8125rem",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Retry
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
