"use client";

import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from "react";
import { CheckCircle2, HelpCircle, X, AlertTriangle } from "lucide-react";
import Button from "./Button";
import styles from "./AdminDialog.module.css";

export type DialogType = "alert" | "confirm" | "prompt" | "warning";

export interface DialogOptions {
  title?: string;
  message: string;
  type?: DialogType;
  confirmText?: string;
  cancelText?: string;
  isDangerous?: boolean;
  defaultValue?: string;
  inputPlaceholder?: string;
}

interface DialogContextType {
  openDialog: (options: DialogOptions) => Promise<boolean | string | null>;
  alertDialog: (message: string, title?: string) => Promise<boolean>;
  confirmDialog: (message: string, title?: string, isDangerous?: boolean) => Promise<boolean>;
  promptDialog: (message: string, defaultValue?: string, title?: string) => Promise<string | null>;
}

const DialogContext = createContext<DialogContextType | undefined>(undefined);

export function AdminDialogProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [options, setOptions] = useState<DialogOptions>({ message: "" });
  const [inputValue, setInputValue] = useState("");
  const [resolver, setResolver] = useState<((val: any) => void) | null>(null);
  const [acting, setActing] = useState(false);
  const actingRef = useRef(false);

  const openDialog = useCallback((opts: DialogOptions): Promise<any> => {
    return new Promise((resolve) => {
      actingRef.current = false;
      setActing(false);
      setOptions(opts);
      setInputValue(opts.defaultValue || "");
      setResolver(() => resolve);
      setIsOpen(true);
    });
  }, []);

  const alertDialog = useCallback((message: string, title = "Notification"): Promise<boolean> => {
    return openDialog({
      title,
      message,
      type: "alert",
      confirmText: "OK",
    }).then((res) => !!res);
  }, [openDialog]);

  const confirmDialog = useCallback((message: string, title = "Confirmation", isDangerous = false): Promise<boolean> => {
    return openDialog({
      title,
      message,
      type: isDangerous ? "warning" : "confirm",
      confirmText: isDangerous ? "Proceed" : "Confirm",
      cancelText: "Cancel",
      isDangerous,
    }).then((res) => !!res);
  }, [openDialog]);

  const promptDialog = useCallback((message: string, defaultValue = "", title = "Input Required"): Promise<string | null> => {
    return openDialog({
      title,
      message,
      type: "prompt",
      defaultValue,
      confirmText: "Submit",
      cancelText: "Cancel",
    });
  }, [openDialog]);

  const handleConfirm = () => {
    if (actingRef.current) return;
    actingRef.current = true;
    setActing(true);
    setIsOpen(false);
    if (resolver) {
      if (options.type === "prompt") {
        resolver(inputValue);
      } else {
        resolver(true);
      }
    }
  };

  const handleCancel = useCallback(() => {
    if (actingRef.current) return;
    actingRef.current = true;
    setActing(true);
    setIsOpen(false);
    if (resolver) {
      if (options.type === "prompt") {
        resolver(null);
      } else {
        resolver(false);
      }
    }
  }, [resolver, options.type]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleCancel();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, handleCancel]);

  const getIcon = () => {
    switch (options.type) {
      case "warning":
        return <AlertTriangle size={24} className={styles.iconWarning} />;
      case "confirm":
        return <HelpCircle size={24} className={styles.iconInfo} />;
      case "prompt":
        return <HelpCircle size={24} className={styles.iconInfo} />;
      default:
        return <CheckCircle2 size={24} className={styles.iconSuccess} />;
    }
  };

  return (
    <DialogContext.Provider value={{ openDialog, alertDialog, confirmDialog, promptDialog }}>
      {children}
      {isOpen && (
        <div className={styles.overlay} onClick={handleCancel}>
          <div
            className={styles.dialog}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") handleCancel();
              if (e.key === "Enter" && options.type !== "prompt") handleConfirm();
            }}
          >
            {/* Header */}
            <div className={styles.header}>
              <div className={styles.headerLead}>
                <div className={styles.iconWrap}>
                  {getIcon()}
                </div>
                <h3 className={styles.title}>
                  {options.title || "Notice"}
                </h3>
              </div>
              <button
                type="button"
                onClick={handleCancel}
                className={styles.closeBtn}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>

            {/* Body */}
            <div className={styles.body}>
              <p className={styles.message}>
                {options.message}
              </p>

              {options.type === "prompt" && (
                <div className={styles.promptWrap}>
                  <input
                    type="text"
                    autoFocus
                    placeholder={options.inputPlaceholder || "Type here..."}
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleConfirm();
                      }
                    }}
                    className={styles.promptInput}
                  />
                </div>
              )}
            </div>

            {/* Footer Actions */}
            <div className={styles.footer}>
              {(options.type === "confirm" || options.type === "warning" || options.type === "prompt") && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={acting}
                  onClick={handleCancel}
                >
                  {options.cancelText || "Cancel"}
                </Button>
              )}

              <Button
                type="button"
                variant={options.isDangerous ? "danger" : "primary"}
                size="sm"
                autoFocus={options.type !== "prompt"}
                loading={acting}
                disabled={acting}
                onClick={handleConfirm}
              >
                {options.confirmText || "OK"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </DialogContext.Provider>
  );
}

export function useAdminDialog() {
  const context = useContext(DialogContext);
  if (!context) {
    throw new Error("useAdminDialog must be used within an AdminDialogProvider");
  }
  return context;
}
