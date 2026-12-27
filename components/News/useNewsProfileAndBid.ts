"use client";

import { useState, useEffect, useRef, MutableRefObject } from "react";
import type { ProfileDisplayLike } from "@/lib/utils/profileDisplay";
import { getHighlightDailyFloorRateNgn } from "@/lib/highlights/highlightLifecycle";
import type { AdAccountRestriction } from "./newsUtils";
import { normalizeInitialNewsProfile } from "./newsComposerTypes";

export function useNewsProfileStatus(
  effectiveEmail: string | null,
  initialProfile?: ProfileDisplayLike | null
) {
  const [userProfile, setUserProfile] = useState<ProfileDisplayLike | null>(() =>
    normalizeInitialNewsProfile(initialProfile, effectiveEmail)
  );
  const [adAccountRestriction, setAdAccountRestriction] = useState<AdAccountRestriction>({
    restricted: false,
    status: "",
    reason: "",
    until: null,
  });

  useEffect(() => {
    const fetchProfileStatus = async () => {
      if (!effectiveEmail) return;
      try {
        const res = await fetch("/api/profile");
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        setUserProfile((prev) => ({
          ...(prev || {}),
          profileImage: data.profileImage ?? prev?.profileImage ?? null,
          logo: data.logo ?? prev?.logo ?? null,
          avatar_url: data.avatar_url ?? prev?.avatar_url ?? null,
          firstName: data.firstName ?? prev?.firstName ?? null,
          lastName: data.lastName ?? prev?.lastName ?? null,
          username: data.username ?? prev?.username ?? null,
          business_name: data.business_name ?? prev?.business_name ?? null,
          monetized: data.monetized ?? prev?.monetized ?? false,
          monetization_clicks: data.monetization_clicks ?? prev?.monetization_clicks,
          has_cancelled_monetization:
            data.has_cancelled_monetization ?? prev?.has_cancelled_monetization,
          is_career: data.is_career ?? prev?.is_career,
          is_affiliate: data.is_affiliate ?? prev?.is_affiliate,
          affiliate_role: data.affiliate_role ?? prev?.affiliate_role,
          isExemptFromBarriersAndInactivity:
            data.isExemptFromBarriersAndInactivity ?? prev?.isExemptFromBarriersAndInactivity,
          gender: data.gender ?? prev?.gender ?? null,
          country: data.country ?? prev?.country ?? null,
          email: data.email ?? effectiveEmail ?? null,
        }));
        const status = data.ad_account_status;
        const until = data.ad_ban_until;
        const reason = data.ad_ban_reason || "";
        const isTempBanned = status === "temp_banned" && until && new Date(until).getTime() > Date.now();
        const isPermBanned = status === "perm_banned";
        const isDeactivated = status === "deactivated";

        if (isTempBanned || isPermBanned || isDeactivated) {
          setAdAccountRestriction({
            restricted: true,
            status: isTempBanned ? "temp_banned" : isPermBanned ? "perm_banned" : "deactivated",
            reason,
            until,
          });
        }
      } catch (e) {
        console.error("Failed to fetch profile balance:", e);
      }
    };
    fetchProfileStatus();
  }, [effectiveEmail]);

  return { userProfile, adAccountRestriction };
}

export function useHighestBidSync(
  interest: string,
  preservedBidInterestRef: MutableRefObject<string | null>,
  setBidPrice: React.Dispatch<React.SetStateAction<number>>,
  highlightType: "status" | "feed" = "status",
  billingCountry?: string | null
) {
  const defaultFloor = getHighlightDailyFloorRateNgn(highlightType, billingCountry);
  const [highestBid, setHighestBid] = useState<number>(defaultFloor);
  const setBidPriceRef = useRef(setBidPrice);
  setBidPriceRef.current = setBidPrice;
  const preservedRef = useRef(preservedBidInterestRef);
  preservedRef.current = preservedBidInterestRef;

  useEffect(() => {
    setHighestBid(defaultFloor);
    setBidPriceRef.current((prev) => (prev < defaultFloor ? defaultFloor : prev));
  }, [defaultFloor]);

  useEffect(() => {
    if (!interest) return;
    const preserveBid = preservedRef.current.current === interest;
    if (!preserveBid) {
      preservedRef.current.current = null;
    }
    let cancelled = false;
    const fetchTopBid = async () => {
      try {
        const countryParam =
          billingCountry && billingCountry.trim()
            ? `&country=${encodeURIComponent(billingCountry.trim())}`
            : "";
        const res = await fetch(
          `/api/highlights?highestBid=true&highlightType=${highlightType}&interest=${encodeURIComponent(interest)}${countryParam}`
        );
        if (res.ok && !cancelled) {
          const data = await res.json().catch(() => ({}));
          const top = Math.max(defaultFloor, Number(data.highestBid || defaultFloor));
          setHighestBid(top);
          if (!preserveBid) {
            setBidPriceRef.current((prev) => (top >= prev ? top + (highlightType === "feed" ? 2500 : 200) : prev));
          }
        }
      } catch {}
    };
    fetchTopBid();
    return () => {
      cancelled = true;
    };
  }, [interest, highlightType, defaultFloor, billingCountry]);

  return highestBid;
}

export function usePendingHighlightLimit(editingId: string | null) {
  const [pendingLimitReached, setPendingLimitReached] = useState(false);

  useEffect(() => {
    if (editingId) return;
    fetch("/api/campaigns")
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json().catch(() => null);
      })
      .then((data) => {
        const queueList = data?.highlightsQueue;
        if (queueList && Array.isArray(queueList)) {
          const unexpired = queueList.filter((hl: any) => {
            if (hl.admin_statement?.startsWith("APPROVED:")) {
              const parts = hl.admin_statement.split("APPROVED:");
              if (parts[1]) {
                const approvedTime = new Date(parts[1].trim()).getTime();
                if (!isNaN(approvedTime) && Date.now() - approvedTime > 72 * 60 * 60 * 1000) {
                  return false;
                }
              }
            }
            return true;
          });
          const approvedUnpaidCount = unexpired.filter((hl: any) =>
            hl.admin_statement?.startsWith("APPROVED:")
          ).length;
          const inReviewCount = unexpired.length - approvedUnpaidCount;
          if (approvedUnpaidCount >= 2 || inReviewCount >= 3 || unexpired.length >= 3) {
            setPendingLimitReached(true);
          }
        }
      })
      .catch(() => {});
  }, [editingId]);

  return { pendingLimitReached, setPendingLimitReached };
}
