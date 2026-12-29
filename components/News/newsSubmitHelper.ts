import supabase from "@/lib/utils/db";
import { resizeImageToMax1080p } from "@/lib/utils/mediaOptimizer";
import { capitalizeFirst } from "./newsUtils";

export async function fetchHighlightDetailsForEdit(targetId: string) {
  const res = await fetch(`/api/highlights/details?id=${encodeURIComponent(targetId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success || !data.highlight) {
    throw new Error(data.error || "Unable to load highlight details for editing.");
  }
  return {
    highlight: data.highlight,
    isDeliveringActive: !!data.isDeliveringActive,
    originalTotalCost: Number(data.originalTotalCost || 0),
  };
}

export async function uploadHighlightCoverImage(mediaFile: File): Promise<{
  finalImageUrl: string;
  uploadedFilename: string | null;
}> {
  const filename = `${Date.now()}_${mediaFile.name.replace(/[^\w.-]/g, "_")}`;
  let optimizedFile: Blob | File = mediaFile;

  if (mediaFile instanceof File) {
    try {
      optimizedFile = await resizeImageToMax1080p(mediaFile);
    } catch (optErr) {
      console.warn("Highlight cover 1080p optimization notice:", optErr);
    }
  }

  const resolvedContentType = mediaFile.type || "image/jpeg";

  try {
    const signRes = await fetch("/api/campaigns/upload-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bucket: "news", fileName: filename }),
    });
    if (signRes.ok) {
      const signJson = await signRes.json().catch(() => null);
      if (signJson?.path && signJson?.token) {
        const { error: signedUpErr } = await supabase.storage
          .from("news")
          .uploadToSignedUrl(signJson.path, signJson.token, optimizedFile, {
            cacheControl: "3600",
            contentType: resolvedContentType,
          });
        if (!signedUpErr && signJson.publicUrl) {
          return {
            uploadedFilename: signJson.path,
            finalImageUrl: signJson.publicUrl,
          };
        }
      }
    }
  } catch {}

  const { error: uploadError } = await supabase.storage
    .from("news")
    .upload(filename, optimizedFile, {
      cacheControl: "3600",
      upsert: false,
      contentType: resolvedContentType,
    });

  if (uploadError) throw uploadError;

  const { data: urlData } = supabase.storage.from("news").getPublicUrl(filename);
  return {
    uploadedFilename: filename,
    finalImageUrl: urlData.publicUrl,
  };
}

export async function removeUploadedHighlightImage(filename: string | null): Promise<void> {
  if (!filename) return;
  await supabase.storage.from("news").remove([filename]).catch(() => {});
}

export async function submitHighlightRequest(params: {
  editingId: string | null;
  title: string;
  content: string;
  imageUrl: string;
  interest: string;
  country: string;
  state: string;
  province: string;
  campaignDays: number;
  highlightType: "status" | "feed";
  dailyRetargetCap: 1 | 2 | 3;
  scheduledStartAt: string;
  isBiddingEnabled: boolean;
  bidPrice: number;
  customSponsorName: string;
  customSponsorHandle: string;
  customSponsorLogo?: string;
  isAiContent: boolean;
}) {
  const safeRetargetCap = params.highlightType === "feed" ? Math.max(1, Math.min(3, params.dailyRetargetCap || 1)) : 1;
  const submitResponse = await fetch("/api/highlights/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      editingId: params.editingId,
      highlightData: {
        title: capitalizeFirst(params.title),
        content: params.content.trim(),
        image_url: params.imageUrl,
        interest: params.interest,
        country: params.country,
        state: params.state || null,
        province: params.province || null,
        campaignDays: params.campaignDays,
        highlightType: params.highlightType,
        highlight_type: params.highlightType,
        dailyRetargetCap: safeRetargetCap,
        daily_retarget_cap: safeRetargetCap,
        scheduledStartAt: params.scheduledStartAt || null,
        isBidded: params.isBiddingEnabled,
        bidPrice: params.isBiddingEnabled ? params.bidPrice : null,
        currency: "NGN",
        customSponsorName: params.customSponsorName || null,
        customBrandName: params.customSponsorName || null,
        customSponsorHandle: params.customSponsorHandle || null,
        customSponsorLogo: params.customSponsorLogo || null,
        customLogoUrl: params.customSponsorLogo || null,
        isAiContent: params.isAiContent,
      },
    }),
  });

  const submitData = await submitResponse.json().catch(() => ({}));
  return { submitResponse, submitData };
}

export function applyHighlightSubmitNavigation(editingId: string | null, highlightId: string | null) {
  sessionStorage.setItem("paayh_active_tab", "myads");
  sessionStorage.setItem("paayh_publications_subtab", "highlights");
  if (editingId) sessionStorage.setItem("paayh_mynews_filter_tab", "pending");
  document.cookie = "paayh_active_tab=myads; path=/; max-age=604800; SameSite=Lax";
  window.dispatchEvent(
    new CustomEvent("paayh_campaign_resubmitted", {
      detail: { id: highlightId || editingId, type: "highlight", wasEditing: !!editingId },
    })
  );
  window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "mynews" } }));
}
