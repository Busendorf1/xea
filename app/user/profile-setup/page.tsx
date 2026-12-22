"use client";

import React, { useState, useEffect, useRef, useMemo } from "react";
import { useUser } from "@auth0/nextjs-auth0";
import { useRouter } from "next/navigation";
import styles from "./page.module.css";
import HeaderJoin from "@/components/HeaderJoin/page";
import Footer from "@/components/Footer/page";
import { profileSetupStep1Schema } from "@/lib/validationSchemas";
import { validatePhoneNumber } from "@/lib/utils/phoneFormat";
import { AlertCircle } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import FormStepProgress from "@/components/ui/FormStepProgress";
import FairAttentionModal from "@/components/ui/FairAttentionModal";
import { FormSkeleton } from "@/components/ui/PageSkeletons";
import ProfileSetupStep1 from "./_components/ProfileSetupStep1";
import ProfileSetupStep2 from "./_components/ProfileSetupStep2";
import { DropdownKey, OpenDropdownsState, ProfileFormData } from "./_components/types";
import { ALL_TARGETING_OPTIONS, TargetingDimension } from "@/lib/categoryTargetingMap";

const USERNAME_REGEX = /^[a-z0-9_-]{3,30}$/;
const LEGACY_PROFILE_DRAFT_KEY = "paayh_draft_profile_setup_v1";

export default function ProfileSetup() {
  const { user: authUser, isLoading: authLoading } = useUser();
  const router = useRouter();
  const submitInFlightRef = useRef(false);
  const usernameCheckAbortRef = useRef<AbortController | null>(null);
  const usernameCheckSeqRef = useRef(0);
  const draftLoadedForRef = useRef<string | null>(null);

  const userDraftKey = useMemo(() => {
    const rawId = String(authUser?.sub || authUser?.email || "").toLowerCase().trim();
    return rawId ? `${LEGACY_PROFILE_DRAFT_KEY}:${encodeURIComponent(rawId)}` : null;
  }, [authUser?.sub, authUser?.email]);

  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [goodwillAgreed, setGoodwillAgreed] = useState<boolean>(false);
  const [termsError, setTermsError] = useState<string | null>(null);

  const [formData, setFormData] = useState<ProfileFormData>({
    username: "",
    dob: "",
    phone: "",
    country: "",
    state: "",
    location: "",
    bio: "",
    gender: "",
    employment: "",
    intlTravel: "no",
    localTravel: "no",
    industry: [] as string[],
    interest: [] as string[],
    behavior: [] as string[],
    lifestyle: [] as string[],
    personality: [] as string[],
    businessName: "",
  });

  const [openDropdowns, setOpenDropdowns] = useState<OpenDropdownsState>({
    industry: false,
    interest: false,
    behavior: false,
    lifestyle: false,
    personality: false,
  });

  const [checkingUsername, setCheckingUsername] = useState(false);
  const [usernameAvailable, setUsernameAvailable] = useState<boolean | null>(null);
  const [usernameStatus, setUsernameStatus] = useState<string | null>(null);
  const [capNotice, setCapNotice] = useState<{ field: string; message: string } | null>(null);

  // Restore scoped saved draft state (never restore unscoped cross-user drafts)
  useEffect(() => {
    if (!userDraftKey || draftLoadedForRef.current === userDraftKey) return;
    draftLoadedForRef.current = userDraftKey;
    try {
      localStorage.removeItem(LEGACY_PROFILE_DRAFT_KEY);
      const saved = localStorage.getItem(userDraftKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.formData && typeof parsed.formData === "object") {
          const { phone: _p, dob: _d, ...nonPiiDraft } = parsed.formData;
          setFormData((prev) => ({ ...prev, ...nonPiiDraft }));
        }
        if (parsed.step && (parsed.step === 1 || parsed.step === 2)) {
          setStep(parsed.step);
        }
      }
    } catch {}
  }, [userDraftKey]);

  // Autosave scoped non-PII draft on changes (debounced 400ms)
  useEffect(() => {
    if (!userDraftKey) return;
    const timer = setTimeout(() => {
      try {
        const { phone: _p, dob: _d, ...nonPiiDraft } = formData;
        localStorage.setItem(
          userDraftKey,
          JSON.stringify({ step, formData: nonPiiDraft })
        );
      } catch {}
    }, 400);
    return () => clearTimeout(timer);
  }, [step, formData, userDraftKey]);

  // Debounced real-time username availability check (abort in-flight on keystroke, no email query leak)
  useEffect(() => {
    usernameCheckAbortRef.current?.abort();
    const rawUsername = (formData.username || "").trim();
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

    const seq = ++usernameCheckSeqRef.current;
    const controller = new AbortController();
    usernameCheckAbortRef.current = controller;
    setCheckingUsername(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/profile/check-username?username=${encodeURIComponent(clean)}`,
          { signal: controller.signal, cache: "no-store" }
        );
        const data = await res.json();
        if (controller.signal.aborted || seq !== usernameCheckSeqRef.current) return;
        setUsernameAvailable(data.available);
        setUsernameStatus(data.message);
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== usernameCheckSeqRef.current) return;
        setUsernameAvailable(null);
        setUsernameStatus(null);
      } finally {
        if (!controller.signal.aborted && seq === usernameCheckSeqRef.current) {
          setCheckingUsername(false);
        }
      }
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [formData.username]);

  useEffect(() => {
    // If not logged in after auth finishes loading, redirect to home
    if (!authLoading && !authUser) {
      router.push("/");
      return;
    }

    // Verify if user is already onboarded in the database to prevent duplicate onboarding
    if (!authLoading && authUser) {
      let isMounted = true;
      fetch("/api/profile")
        .then((res) => res.json())
        .then((data) => {
          if (!isMounted) return;
          const isAlreadyOnboarded =
            data &&
            !data.error &&
            (Boolean(data.has_updated_profile) ||
              (data.country &&
                data.country !== "PLACEHOLDER" &&
                data.state &&
                data.state !== "PLACEHOLDER" &&
                data.location &&
                data.location !== "PLACEHOLDER"));

          if (isAlreadyOnboarded) {
            // Prevent /logged-in <-> /user/profile-setup ping-pong loops on cache/replica skew
            let skipAutoRedirect = false;
            try {
              const fromLoggedIn =
                new URLSearchParams(window.location.search).get("from") === "logged-in";
              const lastBounce = Number(sessionStorage.getItem("paayh_setup_redirect_ts") || "0");
              if (fromLoggedIn || (lastBounce > 0 && Date.now() - lastBounce < 15000)) {
                skipAutoRedirect = true;
              } else {
                sessionStorage.setItem("paayh_setup_redirect_ts", String(Date.now()));
              }
            } catch {}
            if (skipAutoRedirect) {
              setErrorMessage(
                "Your profile appears to be set up already. Please wait a moment and try returning to the dashboard, or sign out and back in."
              );
              return;
            }
            console.log("✅ User already onboarded in database. Bypassing profile setup.");
            try {
              localStorage.removeItem(LEGACY_PROFILE_DRAFT_KEY);
              if (userDraftKey) localStorage.removeItem(userDraftKey);
            } catch {}
            router.replace("/logged-in?view=feed");
          }
        })
        .catch(() => {});
      return () => {
        isMounted = false;
      };
    }
  }, [authUser, authLoading, router, userDraftKey]);

  const toggleDropdown = (key: DropdownKey) => {
    setOpenDropdowns((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleInputChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>
  ) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handleCheckboxChange = (name: string, value: string, checked: boolean) => {
    const dimOptions = ALL_TARGETING_OPTIONS[name as TargetingDimension];
    const maxAllowed = dimOptions ? Math.floor(dimOptions.length * 0.8) : Infinity;

    const currentArr = Array.isArray(formData[name]) ? (formData[name] as string[]) : [];
    if (checked && !currentArr.includes(value) && currentArr.length >= maxAllowed) {
      const msg = `You can select at most ${maxAllowed} options (80% max) for ${name}.`;
      setCapNotice({ field: name, message: msg });
      setErrorMessage(msg);
      return;
    }

    setCapNotice((prev) => (prev?.field === name ? null : prev));
    setFormData((prev) => {
      const arr = Array.isArray(prev[name]) ? (prev[name] as string[]) : [];
      const updated = checked
        ? arr.includes(value)
          ? arr
          : [...arr, value]
        : arr.filter((v) => v !== value);
      return { ...prev, [name]: updated };
    });
  };

  const validateStep1 = () => {
    setFieldErrors({});
    setTermsError(null);

    const cleanUsername = (formData.username || "").trim().toLowerCase().replace(/^@/, "");
    if (!USERNAME_REGEX.test(cleanUsername)) {
      const msg = "Username must be 3–30 lowercase letters, numbers, underscores, or hyphens.";
      setFieldErrors({ username: msg });
      setErrorMessage(msg);
      return false;
    }

    if (usernameAvailable === false) {
      const msg = usernameStatus || "This username is already taken. Please choose another unique username.";
      setErrorMessage(msg);
      setFieldErrors({ username: usernameStatus || "Already taken" });
      return false;
    }

    const phoneCheck = validatePhoneNumber(formData.phone, formData.country);
    if (!phoneCheck.ok) {
      setFieldErrors({ phone: phoneCheck.error });
      setErrorMessage(phoneCheck.error);
      return false;
    }
    if (phoneCheck.normalized !== formData.phone) {
      setFormData((prev) => ({ ...prev, phone: phoneCheck.normalized }));
    }

    const result = profileSetupStep1Schema.omit({ username: true }).safeParse({
      ...formData,
      phone: phoneCheck.normalized,
    });
    if (!result.success) {
      const errs: Record<string, string> = {};
      result.error.issues.forEach((issue) => {
        const key = issue.path[0] as string;
        if (!errs[key]) errs[key] = issue.message;
      });
      setFieldErrors(errs);
      setErrorMessage(result.error.issues[0]?.message ?? "Please fix the errors below.");
      return false;
    }

    if (!goodwillAgreed) {
      const msg =
        "Please read and review the terms and policies, and tick the box to accept before continuing.";
      setErrorMessage(msg);
      setTermsError(msg);
      return false;
    }

    setErrorMessage(null);
    return true;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // If submitted on Step 1 (e.g. by pressing Enter in an input field), validate Step 1 and move to Step 2
    if (step === 1) {
      if (validateStep1()) {
        setStep(2);
        setErrorMessage(null);
        setFieldErrors({});
      }
      return;
    }

    // On Step 2 (Final submission):
    if (!validateStep1()) {
      setStep(1);
      return;
    }

    if (!goodwillAgreed) {
      const msg =
        "Please read and review the terms and policies, and tick the box to accept before completing setup.";
      setErrorMessage(msg);
      setTermsError(msg);
      return;
    }

    if (!formData.interest || formData.interest.length === 0) {
      const msg = "Select at least one Interest so we can target relevant ads for you.";
      setErrorMessage(msg);
      setFieldErrors({ interest: "Select at least one interest" });
      return;
    }

    for (const dim of Object.keys(ALL_TARGETING_OPTIONS) as TargetingDimension[]) {
      const selected = Array.isArray(formData[dim]) ? (formData[dim] as string[]) : [];
      const maxAllowed = Math.floor(ALL_TARGETING_OPTIONS[dim].length * 0.8);
      if (selected.length > maxAllowed) {
        const msg = `Select at most ${maxAllowed} options (80% max) for ${dim}.`;
        setErrorMessage(msg);
        setCapNotice({ field: dim, message: msg });
        return;
      }
    }

    const phoneCheck = validatePhoneNumber(formData.phone, formData.country);
    if (!phoneCheck.ok) {
      setStep(1);
      setFieldErrors({ phone: phoneCheck.error });
      setErrorMessage(phoneCheck.error);
      return;
    }

    if (submitInFlightRef.current || loading) return;
    submitInFlightRef.current = true;
    setLoading(true);
    setErrorMessage(null);

    try {
      const response = await fetch("/api/update", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          username: formData.username.trim().toLowerCase().replace(/^@/, ""),
          dob: formData.dob,
          phone: phoneCheck.normalized,
          country: formData.country,
          state: formData.state,
          location: formData.location,
          bio: formData.bio,
          gender: formData.gender,
          employment: formData.employment,
          intlTravel: formData.intlTravel,
          localTravel: formData.localTravel,
          industry: formData.industry,
          interest: formData.interest,
          behavior: formData.behavior,
          lifestyle: formData.lifestyle,
          personality: formData.personality,
          businessName: formData.businessName,
          has_updated_profile: true,
        }),
      });

      if (!response.ok) {
        const errData = await response.json();
        setErrorMessage(errData.error || "Failed to update profile.");
        submitInFlightRef.current = false;
        setLoading(false);
        return;
      }

      // Success - Redirect straight to authenticated feed
      try {
        localStorage.removeItem(LEGACY_PROFILE_DRAFT_KEY);
        if (userDraftKey) localStorage.removeItem(userDraftKey);
      } catch {}
      router.replace("/logged-in?view=feed");
    } catch (err: any) {
      console.error("Unexpected error:", err);
      setErrorMessage("An unexpected error occurred. Please try again.");
      submitInFlightRef.current = false;
      setLoading(false);
    }
  };

  const handleClearAll = (name: string) => {
    setCapNotice((prev) => (prev?.field === name ? null : prev));
    setFormData((prev) => ({ ...prev, [name]: [] }));
  };

  if (authLoading) {
    return <FormSkeleton />;
  }

  return (
    <>
      <FairAttentionModal onAccept={() => setGoodwillAgreed(true)} />
      <HeaderJoin />
      <main className={styles.container}>
        <div className={styles.glowBlob}></div>

        <div className={styles.setupCard}>
          <FormStepProgress
            steps={["Profile info", "Targeting traits"]}
            currentStep={step - 1}
            onStepClick={(idx) => {
              if (idx < step - 1) {
                setStep(1);
              }
            }}
          />

          <div className={styles.cardHeader}>
            <h2>Profile Setup</h2>
            <p>Set up your profile and preferences to start earning.</p>
          </div>

          <AnimatePresence>
            {errorMessage && (
              <motion.div
                initial={{ opacity: 0, y: -8, scale: 0.98 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  scale: 1,
                  x: [-6, 6, -4, 4, -2, 2, 0],
                }}
                exit={{ opacity: 0, y: -8, scale: 0.98 }}
                transition={{ duration: 0.4, ease: "easeOut" }}
                className={styles.errorAlert}
              >
                <AlertCircle size={16} className={styles.errorAlertIcon} />
                <span>{errorMessage}</span>
              </motion.div>
            )}
          </AnimatePresence>

          <form onSubmit={handleSubmit} className={styles.form}>
            {step === 1 && (
              <ProfileSetupStep1
                formData={formData}
                setFormData={setFormData}
                fieldErrors={fieldErrors}
                setFieldErrors={setFieldErrors}
                checkingUsername={checkingUsername}
                usernameAvailable={usernameAvailable}
                usernameStatus={usernameStatus}
                goodwillAgreed={goodwillAgreed}
                setGoodwillAgreed={setGoodwillAgreed}
                termsError={termsError}
                setTermsError={setTermsError}
                setErrorMessage={setErrorMessage}
                handleInputChange={handleInputChange}
                onLogout={() => router.push("/user/logout")}
                onNext={() => {
                  if (validateStep1()) {
                    setStep(2);
                    setErrorMessage(null);
                    setFieldErrors({});
                  }
                }}
              />
            )}

            {step === 2 && (
              <ProfileSetupStep2
                formData={formData}
                setFormData={setFormData}
                openDropdowns={openDropdowns}
                toggleDropdown={toggleDropdown}
                handleCheckboxChange={handleCheckboxChange}
                handleClearAll={handleClearAll}
                capNotice={capNotice}
                loading={loading}
                onLogout={() => router.push("/user/logout")}
                onBack={() => {
                  setStep(1);
                  setErrorMessage(null);
                  setFieldErrors({});
                }}
              />
            )}
          </form>
        </div>
      </main>
      <Footer />
    </>
  );
}
