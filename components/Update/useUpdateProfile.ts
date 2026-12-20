"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import supabase from "@/lib/utils/db";
import { MANUAL_LOCATION_PENDING_KEY } from "@/lib/utils/locationHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import {
  isMaskedPhoneNumber,
  validatePhoneNumber,
} from "@/lib/utils/phoneFormat";
import { getProfileEditCooldownState } from "@/lib/utils/profileCooldown";
import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";
import { ALL_TARGETING_OPTIONS, TargetingDimension } from "@/lib/categoryTargetingMap";

export interface UserProfileData {
  id: string;
  email: string;
  username: string;
  dob: string;
  country: string;
  state: string;
  location: string;
  industry: string[];
  interest: string[];
  behavior: string[];
  lifestyle: string[];
  personality: string[];
  gender: string;
  employment: string;
  phone: string;
  intlTravel: string;
  localTravel: string;
  firstName: string;
  lastName: string;
  bio: string;
  profileImage: string;
  lastUpdated: string;
  business_name?: string;
  has_updated_profile?: boolean;
  is_admin?: boolean;
}

export const UPDATE_STEPS = [
  "Personal",
  "Demographics",
  "Targeting",
  "Review and Submit",
];

export function useUpdateProfile(email: string) {
  const [currentStep, setCurrentStep] = useState(0);
  const [dbProfile, setDbProfile] = useState<UserProfileData | null>(null);
  const isAdmin = Boolean(dbProfile?.is_admin || isAdminEmail(email));
  const [formData, setFormData] = useState<Partial<UserProfileData>>({});
  const [loading, setLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);
  const [status, setStatus] = useState<string | null>(null);
  const [openDropdowns, setOpenDropdowns] = useState({
    industry: false,
    interest: false,
    behavior: false,
    lifestyle: false,
    personality: false,
  });
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [nextAvailableMs, setNextAvailableMs] = useState<number | null>(null);
  const [timeRemaining, setTimeRemaining] = useState<number | null>(null);
  const [goodwillAgreed, setGoodwillAgreed] = useState<boolean>(false);
  const [termsError, setTermsError] = useState<string | null>(null);
  const [showProofOfLocationModal, setShowProofOfLocationModal] = useState<boolean>(false);
  const [capNotice, setCapNotice] = useState<{ field: string; message: string } | null>(null);
  const router = useRouter();

  const toggleDropdown = (key: keyof typeof openDropdowns) => {
    setOpenDropdowns((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const validateStep = (stepIdx: number): boolean => {
    setStatus(null);
    if (!dbProfile) return false;

    if (stepIdx === 0) {
      const candidateUsername = String(formData.username ?? dbProfile.username ?? "").trim();
      const cleanedCandidate = candidateUsername.toLowerCase().replace(/^@+/, "");
      if (cleanedCandidate && !/^[a-z0-9_-]{3,30}$/.test(cleanedCandidate)) {
        setStatus(
          "Username must be 3–30 characters using only letters, numbers, underscores, or hyphens."
        );
        return false;
      }
      const resolvedCountry = formData.country ? formData.country : dbProfile.country;
      const resolvedState = formData.state ? formData.state : dbProfile.state;
      const resolvedLocation = formData.location ? formData.location : dbProfile.location;
      if (!resolvedCountry || !resolvedState || !resolvedLocation) {
        setStatus(
          "Location is required. Please use 'Auto-detect location' to set your country, state, and city."
        );
        return false;
      }
      if (typeof formData.phone === "string" && formData.phone.trim()) {
        const phoneCheck = validatePhoneNumber(formData.phone, resolvedCountry);
        if (!phoneCheck.ok) {
          setStatus(phoneCheck.error);
          return false;
        }
        if (phoneCheck.normalized !== formData.phone) {
          setFormData((prev) => ({ ...prev, phone: phoneCheck.normalized }));
        }
      }
      return true;
    }

    if (stepIdx === 2) {
      const resolvedInterest = Array.isArray(formData.interest)
        ? formData.interest
        : dbProfile.interest || [];
      const resolvedIndustry = Array.isArray(formData.industry)
        ? formData.industry
        : dbProfile.industry || [];

      if (!resolvedInterest || resolvedInterest.length === 0) {
        setStatus(
          "At least one Interest must be selected so we can target relevant ads for you."
        );
        return false;
      }

      if (!resolvedIndustry || resolvedIndustry.length === 0) {
        setStatus(
          "At least one Industry must be selected so we can target relevant ads for you."
        );
        return false;
      }

      for (const dim of Object.keys(ALL_TARGETING_OPTIONS) as TargetingDimension[]) {
        const selected = Array.isArray((formData as any)[dim])
          ? ((formData as any)[dim] as string[])
          : Array.isArray((dbProfile as any)[dim])
          ? ((dbProfile as any)[dim] as string[])
          : [];
        const maxAllowed = Math.floor(ALL_TARGETING_OPTIONS[dim].length * 0.8);
        if (selected.length > maxAllowed) {
          const msg = `Select at most ${maxAllowed} options (80% max) for ${dim}.`;
          setStatus(msg);
          setCapNotice({ field: dim, message: msg });
          return false;
        }
      }
      return true;
    }

    return true;
  };

  const handleNextStep = () => {
    if (isSaving) return;
    if (validateStep(currentStep)) {
      if (
        currentStep === 0 &&
        typeof window !== "undefined" &&
        localStorage.getItem(MANUAL_LOCATION_PENDING_KEY) === "true"
      ) {
        setShowProofOfLocationModal(true);
        return;
      }
      setCurrentStep((prev) => Math.min(UPDATE_STEPS.length - 1, prev + 1));
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handlePrevStep = () => {
    if (isSaving) return;
    setStatus(null);
    setCurrentStep((prev) => Math.max(0, prev - 1));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const fetchProfile = useCallback(async () => {
    setLoading(true);
    setStatus(null);
    try {
      const res = await fetch("/api/profile");
      if (!res.ok) {
        const errPayload = await res.json().catch(() => null);
        setStatus(toClientFriendlyApiError(res.status, errPayload, "Failed to fetch profile."));
        setLoading(false);
        return;
      }
      const data = await res.json();

      const arrayFields = ["industry", "interest", "behavior", "lifestyle", "personality"];
      arrayFields.forEach((field) => {
        if (typeof data[field] === "string") {
          data[field] = data[field]?.split(",").map((v: string) => v.trim());
        } else if (!Array.isArray(data[field])) {
          data[field] = [];
        }
      });

      setDbProfile(data);
      setFormData({
        industry: data.industry || [],
        interest: data.interest || [],
        behavior: data.behavior || [],
        lifestyle: data.lifestyle || [],
        personality: data.personality || [],
        gender: data.gender || "",
        employment: data.employment || "",
        intlTravel: data.intl_travel === true || data.intl_travel === "yes" ? "yes" : "no",
        localTravel: data.local_travel === true || data.local_travel === "yes" ? "yes" : "no",
        dob: data.dob || "",
      });
    } catch (e) {
      console.error("Error fetching profile:", e);
      setStatus(toClientFriendlyError(e, "Failed to fetch profile."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchProfile();
  }, [email, fetchProfile]);

  useEffect(() => {
    const cooldown = getProfileEditCooldownState({
      hasUpdatedProfile: dbProfile?.has_updated_profile,
      lastUpdated: dbProfile?.lastUpdated,
      isAdmin,
    });

    if (!cooldown.isLocked || !cooldown.nextAvailableMs) {
      setTimeRemaining(null);
      setNextAvailableMs(null);
    } else {
      setTimeRemaining(cooldown.msRemaining);
      setNextAvailableMs(cooldown.nextAvailableMs);
    }
  }, [dbProfile, isAdmin]);

  const handleCooldownExpire = useCallback(() => {
    setTimeRemaining(null);
    setNextAvailableMs(null);
  }, []);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>
  ) => {
    const { name, value, type } = e.target;

    if (type === "checkbox") {
      const checked = (e.target as HTMLInputElement).checked;
      const current: string[] = Array.isArray((formData as any)[name])
        ? (formData as any)[name]
        : [];
      const dimOptions = ALL_TARGETING_OPTIONS[name as TargetingDimension];
      const maxAllowed = dimOptions ? Math.floor(dimOptions.length * 0.8) : Infinity;

      if (checked && !current.includes(value) && current.length >= maxAllowed) {
        const msg = `You can select at most ${maxAllowed} options (80% max) for ${name}.`;
        setCapNotice({ field: name, message: msg });
        setStatus(msg);
        return;
      }

      setCapNotice((prev) => (prev?.field === name ? null : prev));
      const updated = checked
        ? current.includes(value)
          ? current
          : [...current, value]
        : current.filter((v: string) => v !== value);
      setFormData((prev) => ({ ...prev, [name]: updated }));
    } else {
      setFormData((prev) => ({ ...prev, [name]: value }));
    }
  };

  const handleUpdate = async () => {
    if (isSavingRef.current || isSaving) return;

    if (!goodwillAgreed) {
      const msg =
        "Please read and review the terms and policies, and tick the box to accept before saving your profile.";
      setTermsError(msg);
      setStatus(msg);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (!dbProfile) return;

    const resolvedUsernameRaw = (
      formData.username?.trim() ? formData.username.trim() : dbProfile.username || ""
    ).trim();
    const resolvedUsernameClean = resolvedUsernameRaw.toLowerCase().replace(/^@+/, "");
    if (resolvedUsernameClean && !/^[a-z0-9_-]{3,30}$/.test(resolvedUsernameClean)) {
      setStatus(
        "Username must be 3–30 characters using only letters, numbers, underscores, or hyphens."
      );
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    const resolvedCountry = formData.country ? formData.country : dbProfile.country;
    const resolvedState = formData.state ? formData.state : dbProfile.state;
    const resolvedLocation = formData.location ? formData.location : dbProfile.location;
    if (!resolvedCountry || !resolvedState || !resolvedLocation) {
      setStatus(
        "Location is required. Please enable 'Auto-detect location' to detect your country, state, and city via GPS."
      );
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    const resolvedInterest = Array.isArray(formData.interest)
      ? formData.interest
      : dbProfile.interest || [];
    const resolvedIndustry = Array.isArray(formData.industry)
      ? formData.industry
      : dbProfile.industry || [];

    if (!resolvedInterest || resolvedInterest.length === 0) {
      setStatus(
        "At least one Interest must be selected so we can target relevant ads for you."
      );
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    if (!resolvedIndustry || resolvedIndustry.length === 0) {
      setStatus(
        "At least one Industry must be selected so we can target relevant ads for you."
      );
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    for (const dim of Object.keys(ALL_TARGETING_OPTIONS) as TargetingDimension[]) {
      const selected = Array.isArray((formData as any)[dim])
        ? ((formData as any)[dim] as string[])
        : Array.isArray((dbProfile as any)[dim])
        ? ((dbProfile as any)[dim] as string[])
        : [];
      const maxAllowed = Math.floor(ALL_TARGETING_OPTIONS[dim].length * 0.8);
      if (selected.length > maxAllowed) {
        const msg = `Select at most ${maxAllowed} options (80% max) for ${dim}.`;
        setStatus(msg);
        setCapNotice({ field: dim, message: msg });
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
    }

    if (!isAdmin && timeRemaining !== null && timeRemaining > 0) {
      setStatus("You can only update your profile once every 15 days.");
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    setStatus("Checking update eligibility...");

    try {
      let latestUser;
      try {
        const resUser = await fetch("/api/profile");
        if (!resUser.ok) {
          const errPayload = await resUser.json().catch(() => null);
          throw new Error(toClientFriendlyApiError(resUser.status, errPayload, "Try again later"));
        }
        latestUser = await resUser.json();
      } catch (fetchErr: any) {
        console.error("Failed to check timestamp:", fetchErr?.message);
        setStatus(toClientFriendlyError(fetchErr, "Try again later"));
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      const latestCooldown = getProfileEditCooldownState({
        hasUpdatedProfile: latestUser?.has_updated_profile,
        lastUpdated: latestUser?.lastUpdated,
        isAdmin,
      });
      if (latestCooldown.isLocked) {
        setStatus(
          `Profile edit locked (${latestCooldown.detailedLabel || "wait for cooldown"}).`
        );
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      let imageUrl = dbProfile.profileImage;

      if (imageFile) {
        const fileExt = imageFile.name.split(".").pop();
        const fileName = `${Date.now()}-${dbProfile.email}.${fileExt}`;
        const filePath = `public/${fileName}`;

        if (dbProfile.profileImage?.includes("storage.supabase")) {
          try {
            const parts = dbProfile.profileImage.split("/");
            const existingPath = `${parts.at(-2)}/${parts.at(-1)}`;
            await supabase.storage.from("dp").remove([existingPath]);
          } catch {}
        }

        const { error: uploadError } = await supabase.storage
          .from("dp")
          .upload(filePath, imageFile, {
            cacheControl: "3600",
            upsert: true,
          });

        if (uploadError) {
          console.error("Image upload failed:", uploadError.message);
          setStatus("Failed to upload profile image.");
          window.scrollTo({ top: 0, behavior: "smooth" });
          return;
        }

        const { data: publicUrlData } = supabase.storage.from("dp").getPublicUrl(filePath);
        imageUrl = publicUrlData?.publicUrl || imageUrl;
      }

      const resolvedCountry = formData.country ? formData.country : dbProfile.country;
      const incomingPhone = typeof formData.phone === "string" ? formData.phone.trim() : "";
      let phoneToSend: string | undefined;
      if (incomingPhone && !isMaskedPhoneNumber(incomingPhone)) {
        const phoneCheck = validatePhoneNumber(incomingPhone, resolvedCountry);
        if (!phoneCheck.ok) {
          setStatus(phoneCheck.error);
          window.scrollTo({ top: 0, behavior: "smooth" });
          return;
        }
        phoneToSend = phoneCheck.normalized;
      }

      const payload: Record<string, any> = {
        ...dbProfile,
        ...formData,
        username: formData.username?.trim() ? formData.username.trim() : dbProfile.username,
        firstName: formData.firstName?.trim() ? formData.firstName.trim() : dbProfile.firstName,
        lastName: formData.lastName?.trim() ? formData.lastName.trim() : dbProfile.lastName,
        business_name: formData.business_name?.trim()
          ? formData.business_name.trim()
          : dbProfile.business_name,
        email: formData.email?.trim() ? formData.email.trim() : dbProfile.email,
        dob: formData.dob || dbProfile.dob,
        bio: formData.bio !== undefined ? formData.bio.trim() : dbProfile.bio,
        country: resolvedCountry,
        state: formData.state ? formData.state : dbProfile.state,
        location: formData.location ? formData.location : dbProfile.location,
        profileImage: imageUrl,
        has_updated_profile: true,
      };
      // Never send masked asterisks or clear the saved DB phone when the user didn't change it
      if (phoneToSend) {
        payload.phone = phoneToSend;
      } else {
        delete payload.phone;
      }
      delete payload.phone_masked;

      if ("passphrase" in payload) {
        delete (payload as any).passphrase;
      }

      try {
        const response = await fetch("/api/update", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => null);
          throw new Error(toClientFriendlyApiError(response.status, errData, "Try again later"));
        }
      } catch (updateError: any) {
        console.error("Update failed:", updateError?.message);
        setStatus(toClientFriendlyError(updateError, "Try again later"));
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      const updatedIso = new Date().toISOString();
      setDbProfile((prev) =>
        prev ? { ...prev, lastUpdated: updatedIso, has_updated_profile: true } : prev
      );
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("paayh:profile-updated", {
            detail: { lastUpdated: updatedIso, has_updated_profile: true },
          })
        );
      }
      setStatus("Successful.");
      setImageFile(null);
      window.scrollTo({ top: 0, behavior: "smooth" });

      setTimeout(() => {
        router.push("/");
      }, 1500);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleClearAll = (
    name: "industry" | "interest" | "behavior" | "lifestyle" | "personality"
  ) => {
    setCapNotice((prev) => (prev?.field === name ? null : prev));
    setFormData((prev) => ({ ...prev, [name]: [] }));
  };

  return {
    isAdmin,
    currentStep,
    setCurrentStep,
    dbProfile,
    formData,
    setFormData,
    loading,
    isSaving,
    status,
    setStatus,
    openDropdowns,
    toggleDropdown,
    imageFile,
    setImageFile,
    nextAvailableMs,
    timeRemaining,
    goodwillAgreed,
    setGoodwillAgreed,
    termsError,
    setTermsError,
    showProofOfLocationModal,
    setShowProofOfLocationModal,
    capNotice,
    validateStep,
    handleNextStep,
    handlePrevStep,
    fetchProfile,
    handleCooldownExpire,
    handleChange,
    handleUpdate,
    handleClearAll,
  };
}
