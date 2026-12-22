"use client";

import React, { createContext, useContext, useEffect, useState } from "react";
import AppleAlertHUD, { showAppleAlert, AppleAlertType } from "@/components/ui/AppleAlert";

export type Theme = "white" | "dark";

interface ThemeContextType {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  isHydrated: boolean;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

function readSavedTheme(): Theme | null {
  try {
    const saved = localStorage.getItem("paayh_theme");
    return saved === "white" || saved === "dark" ? saved : null;
  } catch {
    return null;
  }
}

export function showGlobalToast(message: string, type: AppleAlertType = "info") {
  showAppleAlert(message, type);
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>("dark");
  const [isHydrated, setIsHydrated] = useState(false);

  useEffect(() => {
    setIsHydrated(true);

    const savedTheme = readSavedTheme();
    if (savedTheme) {
      setThemeState(savedTheme);
      document.documentElement.setAttribute("data-theme", savedTheme);
      return;
    }

    const mediaQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;

    const syncTheme = (e?: MediaQueryListEvent | MediaQueryList) => {
      const existing = readSavedTheme();
      if (existing) {
        setThemeState(existing);
        document.documentElement.setAttribute("data-theme", existing);
        return;
      }
      const isDark = e ? e.matches : Boolean(mediaQuery?.matches);
      const currentTheme: Theme = isDark ? "dark" : "white";
      setThemeState(currentTheme);
      document.documentElement.setAttribute("data-theme", currentTheme);
    };

    syncTheme();

    if (!mediaQuery) return;
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", syncTheme);
      return () => mediaQuery.removeEventListener("change", syncTheme);
    }
    return undefined;
  }, []);

  const setTheme = (newTheme: Theme) => {
    setThemeState(newTheme);
    try {
      localStorage.setItem("paayh_theme", newTheme);
    } catch {
      // Ignore storage errors in restricted WebViews/private browsing
    }
    try {
      document.documentElement.setAttribute("data-theme", newTheme);
    } catch {
      // Ignore DOM attribute failures
    }
  };

  return (
    <ThemeContext.Provider value={{ theme, setTheme, isHydrated }}>
      {children}
      <AppleAlertHUD />
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}
