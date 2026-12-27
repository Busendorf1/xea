import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PIN_RESET_REAUTH_URL,
  isStepUpAuthError,
  sanitizeStepUpReauthUrl,
} from "../security/walletPinStepUp";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock("react");
});

describe("Recommendation #3 — Web step-up re-auth flow & open-redirect protection", () => {
  describe("isStepUpAuthError", () => {
    it("matches STEP_UP_AUTH_REQUIRED and STEP_UP_REQUIRED codes (case-insensitive & trimmed)", () => {
      expect(isStepUpAuthError(403, { code: "STEP_UP_AUTH_REQUIRED" })).toBe(true);
      expect(isStepUpAuthError(403, { code: " step_up_auth_required " })).toBe(true);
      expect(isStepUpAuthError(403, { code: "STEP_UP_REQUIRED" })).toBe(true);
      expect(isStepUpAuthError(401, { code: "STEP_UP_AUTH_REQUIRED" })).toBe(true);
    });

    it("matches 403 step-up message even if code is omitted", () => {
      expect(
        isStepUpAuthError(403, {
          error: "Recent re-authentication required. Please sign in again to reset your Wallet PIN.",
        }),
      ).toBe(true);
      expect(
        isStepUpAuthError(403, {
          message: "Step-up authentication is required.",
        }),
      ).toBe(true);
    });

    it("does not match unrelated 403s, 401 wrong PIN, 429 lockout, or invalid payloads", () => {
      expect(isStepUpAuthError(403, { code: "ACCOUNT_BLOCKED", error: "Account blocked" })).toBe(false);
      expect(isStepUpAuthError(403, { error: "Email verification failed." })).toBe(false);
      expect(isStepUpAuthError(401, { code: "INVALID_PIN", error: "Incorrect Wallet PIN" })).toBe(false);
      expect(isStepUpAuthError(429, { code: "PIN_LOCKED", error: "Too many wrong PIN attempts" })).toBe(false);
      expect(isStepUpAuthError(403, null)).toBe(false);
      expect(isStepUpAuthError(403, undefined)).toBe(false);
      expect(isStepUpAuthError(403, "Recent re-authentication required")).toBe(false);
    });
  });

  describe("sanitizeStepUpReauthUrl", () => {
    it("appends openPinReset=1 cleanly to the backend reauthUrl without duplicating it", () => {
      const fromServer = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";
      expect(sanitizeStepUpReauthUrl(fromServer)).toBe(DEFAULT_PIN_RESET_REAUTH_URL);

      // Idempotent when already present
      expect(sanitizeStepUpReauthUrl(DEFAULT_PIN_RESET_REAUTH_URL)).toBe(DEFAULT_PIN_RESET_REAUTH_URL);

      // Preserves safe /logged-in query params
      expect(
        sanitizeStepUpReauthUrl("/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in%3Fview%3Dfeed"),
      ).toBe("/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in%3Fview%3Dfeed%26openPinReset%3D1");
    });

    it("always forces prompt=login and max_age=0 even if tampered", () => {
      expect(
        sanitizeStepUpReauthUrl("/auth/login?prompt=none&max_age=999999&returnTo=%2Flogged-in"),
      ).toBe(DEFAULT_PIN_RESET_REAUTH_URL);
    });

    it("supports openPinReset: false when explicitly requested", () => {
      expect(
        sanitizeStepUpReauthUrl("/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in", {
          openPinReset: false,
        }),
      ).toBe("/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in");
    });

    it("rejects open-redirect and non-/auth/login URLs strictly", () => {
      const maliciousUrls: unknown[] = [
        undefined,
        null,
        "",
        "   ",
        123,
        "https://evil.com/auth/login?returnTo=/logged-in",
        "http://evil.com/auth/login",
        "//evil.com/auth/login",
        "///evil.com/auth/login",
        "javascript:alert(1)",
        "/auth/login\\@evil.com",
        "/auth/login\r\nLocation: https://evil.com",
        "/auth/logout?returnTo=%2F",
        "/logged-in?openPinReset=1",
        "/auth/login-evil?returnTo=%2Flogged-in",
      ];
      for (const bad of maliciousUrls) {
        expect(sanitizeStepUpReauthUrl(bad), String(bad)).toBe(DEFAULT_PIN_RESET_REAUTH_URL);
      }
    });

    it("sanitizes malicious returnTo values inside an otherwise valid /auth/login path", () => {
      const maliciousReturnTos = [
        "https://evil.com",
        "//evil.com/logged-in",
        "javascript:alert(1)",
        "/other-route",
        "\\evil.com",
        "/logged-in\\@evil.com",
      ];
      for (const ret of maliciousReturnTos) {
        const candidate = `/auth/login?prompt=login&max_age=0&returnTo=${encodeURIComponent(ret)}`;
        expect(sanitizeStepUpReauthUrl(candidate), ret).toBe(DEFAULT_PIN_RESET_REAUTH_URL);
      }
    });
  });

  describe("Web UI & routing integration guards", () => {
    it("wires DashboardWalletCard, WalletPinModal, /logged-in SSR, and useLoggedInNavigation cleanly", () => {
      const cardSrc = fs.readFileSync(
        path.join(process.cwd(), "components/DashboardClient/DashboardWalletCard.tsx"),
        "utf8",
      );
      const modalSrc = fs.readFileSync(
        path.join(process.cwd(), "components/DashboardClient/WalletPinModal.tsx"),
        "utf8",
      );
      const pageSrc = fs.readFileSync(
        path.join(process.cwd(), "app/logged-in/page.tsx"),
        "utf8",
      );
      const navSrc = fs.readFileSync(
        path.join(process.cwd(), "app/user/logged-in/_components/useLoggedInNavigation.ts"),
        "utf8",
      );

      expect(cardSrc).toContain("isStepUpAuthError(res.status, data)");
      expect(cardSrc).toContain("sanitizeStepUpReauthUrl(data?.reauthUrl)");
      expect(cardSrc).toContain('params.get("openPinReset") !== "1"');
      expect(cardSrc).toContain('params.delete("openPinReset")');
      expect(cardSrc).toContain("window.history.replaceState");
      expect(cardSrc).toContain("window.location.assign(safeUrl)");
      expect(cardSrc).toContain('setPinMode("forgot")');

      // "Sign in again to reset PIN" button appears strictly inside forgot mode, not verify mode
      const btnCount = (modalSrc.match(/Sign in again to reset PIN/g) || []).length;
      expect(btnCount).toBe(1);
      const forgotIdx = modalSrc.indexOf('pinMode === "forgot"');
      const changeIdx = modalSrc.indexOf('pinMode === "change"');
      const btnIdx = modalSrc.indexOf("Sign in again to reset PIN");
      expect(btnIdx).toBeGreaterThan(forgotIdx);
      expect(btnIdx).toBeLessThan(changeIdx);

      // SSR and navigation hook keep openPinReset=1 landing on feed
      expect(pageSrc).toContain('urlParams.get("openPinReset") === "1"');
      expect(pageSrc).toContain("initialOpenPinReset={isOpenPinResetMode}");
      const containerSrc = fs.readFileSync(
        path.join(process.cwd(), "app/user/logged-in/LoggedInClientContainer.tsx"),
        "utf8",
      );
      expect(containerSrc).toContain("initialOpenPinReset");
      expect(navSrc).toContain('urlParams.get("openPinReset") === "1"');
      expect(navSrc).toContain("shouldPreserveOpenPinReset");
      expect(navSrc).toContain("openPinResetCapturedRef");
    });

    it("useLoggedInNavigation keeps activeTab on feed even when child useEffect strips ?openPinReset=1 before parent useEffect runs", async () => {
      const states: any[] = [];
      let stateCursor = 0;
      const refs: Array<{ current: any }> = [];
      let refCursor = 0;
      const layoutEffects: Array<() => void> = [];
      const effects: Array<() => void> = [];
      const listeners = new Map<string, Set<(evt?: any) => void>>();

      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          useState: (initial: any) => {
            const idx = stateCursor++;
            if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
            const setState = (val: any) => {
              states[idx] = typeof val === "function" ? val(states[idx]) : val;
            };
            return [states[idx], setState];
          },
          useRef: (initial: any) => {
            const idx = refCursor++;
            if (!(idx in refs)) refs[idx] = { current: initial };
            return refs[idx];
          },
          useLayoutEffect: (fn: () => void) => {
            layoutEffects.push(fn);
          },
          useEffect: (fn: () => void) => {
            effects.push(fn);
          },
        };
      });

      const fakeLocation = {
        pathname: "/logged-in",
        search: "?openPinReset=1",
        hash: "",
      };
      const historyReplaceCalls: string[] = [];
      const fakeWindow = {
        location: fakeLocation,
        history: {
          state: null,
          replaceState: (_s: any, _t: string, url?: string) => {
            if (typeof url === "string") {
              historyReplaceCalls.push(url);
              const qIdx = url.indexOf("?");
              fakeLocation.pathname = qIdx === -1 ? url : url.slice(0, qIdx);
              fakeLocation.search = qIdx === -1 ? "" : url.slice(qIdx);
            }
          },
        },
        sessionStorage: {
          getItem: (k: string) => (k === "paayh_active_tab" ? "myads" : null),
          setItem: () => {},
          removeItem: () => {},
        },
        setTimeout: () => 0,
        clearTimeout: () => {},
        scrollTo: () => {},
        addEventListener: (name: string, cb: (evt?: any) => void) => {
          if (!listeners.has(name)) listeners.set(name, new Set());
          listeners.get(name)!.add(cb);
        },
        removeEventListener: (name: string, cb: (evt?: any) => void) => {
          listeners.get(name)?.delete(cb);
        },
        dispatchEvent: () => true,
      };
      const cookieJar = new Map<string, string>([["paayh_active_tab", "myads"]]);
      const fakeDocument = {
        get cookie() {
          return Array.from(cookieJar.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join("; ");
        },
        set cookie(entry: string) {
          const pair = entry.split(";")[0] || "";
          const eqIdx = pair.indexOf("=");
          if (eqIdx === -1) return;
          const k = pair.slice(0, eqIdx).trim();
          const v = pair.slice(eqIdx + 1).trim();
          if (/expires=Thu,\s*01 Jan 1970/i.test(entry) || !v) cookieJar.delete(k);
          else cookieJar.set(k, v);
        },
      };
      vi.stubGlobal("window", fakeWindow);
      vi.stubGlobal("document", fakeDocument);

      const { useLoggedInNavigation } = await import(
        "../../app/user/logged-in/_components/useLoggedInNavigation"
      );

      // Render without initialOpenPinReset to prove client-side navigation is also safe
      let navResult = useLoggedInNavigation({
        initialTab: "feed",
        email: "user@paayh.com",
      });

      // Phase 1: parent layoutEffect runs BEFORE child useEffect
      for (const fn of layoutEffects.splice(0)) fn();

      // Phase 2: simulate child DashboardWalletCard useEffect stripping ?openPinReset=1
      fakeWindow.history.replaceState(null, "", "/logged-in");
      expect(fakeLocation.search).toBe("");

      // Phase 3: parent useEffect runs AFTER child already stripped the query param
      for (const fn of effects.splice(0)) fn();

      stateCursor = 0;
      refCursor = 0;
      navResult = useLoggedInNavigation({
        initialTab: "feed",
        email: "user@paayh.com",
      });

      // Must stay on feed (NOT jump to myads cookie) and must NOT re-add openPinReset=1
      expect(navResult.activeTab).toBe("feed");
      expect(historyReplaceCalls[historyReplaceCalls.length - 1]).toBe("/logged-in");
      expect(fakeDocument.cookie).toContain("paayh_active_tab=feed");

      // Navigating away via paayh_tab_change clears the openPinReset pin
      for (const cb of listeners.get("paayh_tab_change") || []) {
        cb({ detail: { tab: "myads" } });
      }
      stateCursor = 0;
      refCursor = 0;
      navResult = useLoggedInNavigation({
        initialTab: "feed",
        email: "user@paayh.com",
      });
      expect(navResult.activeTab).toBe("myads");
    });

    it("does NOT weaken the 5-minute step-up window on Web or Edge", () => {
      const webResetSrc = fs.readFileSync(
        path.join(process.cwd(), "app/api/wallet/pin/pinStorageAndReset.ts"),
        "utf8",
      );
      const edgeResetSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/user-action/pin.ts"),
        "utf8",
      );
      expect(webResetSrc).toContain("const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;");
      expect(edgeResetSrc).toContain("const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;");
    });
  });
});
