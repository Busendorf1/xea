"use client";

const PRESERVED_LOCAL_KEYS = new Set(["theme", "paayh_theme"]);

export function clearClientAuthCaches(): void {
  if (typeof window === "undefined") return;

  try {
    sessionStorage.clear();
  } catch {
    // ignore storage errors
  }

  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || PRESERVED_LOCAL_KEYS.has(key)) continue;
      if (
        key.startsWith("paayh_") ||
        key.startsWith("xea_") ||
        key.startsWith("my_ads_") ||
        key.startsWith("my_news_") ||
        key.startsWith("dashboard_") ||
        key.startsWith("sb-") ||
        key.startsWith("auth0") ||
        key.startsWith("@@auth0") ||
        key.includes("supabase") ||
        key.includes("wallet_pin")
      ) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore storage errors
  }

  try {
    document.cookie = "paayh_active_tab=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
    document.cookie = "xea_session=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  } catch {
    // ignore cookie errors
  }
}
