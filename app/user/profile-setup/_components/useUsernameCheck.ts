import { useEffect, useRef, useState } from "react";

export const USERNAME_REGEX = /^[a-z0-9_-]{3,30}$/;

export function useUsernameCheck(username: string) {
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const [checkingUsername, setCheckingUsername] = useState(false);
  const [usernameAvailable, setUsernameAvailable] = useState<boolean | null>(null);
  const [usernameStatus, setUsernameStatus] = useState<string | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    const rawUsername = (username || "").trim();
    const clean = rawUsername.toLowerCase().replace(/^@/, "");

    if (!clean || clean.length < 3) {
      setCheckingUsername(false);
      setUsernameAvailable(null);
      setUsernameStatus(null);
      return;
    }

    if (!USERNAME_REGEX.test(clean)) {
      setCheckingUsername(false);
      setUsernameAvailable(false);
      setUsernameStatus("Use 3–30 lowercase letters, numbers, underscores, or hyphens.");
      return;
    }

    const seq = ++seqRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setCheckingUsername(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/profile/check-username?username=${encodeURIComponent(clean)}`,
          { signal: controller.signal, cache: "no-store" }
        );
        const data = await res.json();
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setUsernameAvailable(data.available);
        setUsernameStatus(data.message);
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== seqRef.current) return;
        setUsernameAvailable(null);
        setUsernameStatus(null);
      } finally {
        if (!controller.signal.aborted && seq === seqRef.current) {
          setCheckingUsername(false);
        }
      }
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [username]);

  return { checkingUsername, usernameAvailable, usernameStatus };
}
