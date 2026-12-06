export type ModalSectionTab = "details" | "audience";
export type AudienceSubTab = "viewers" | "clickers" | "time" | "earners";

export const AUDIENCE_PAGE_LIMIT = 25;

export const CLICK_CHANNEL_LABELS: Record<string, string> = {
  phone: "Phone",
  whatsapp: "WhatsApp",
  website: "Website",
  email: "Email",
  product_cta: "Product CTA",
  ios: "iOS",
  android: "Android",
  watch_now: "Watch Now",
  read_more: "Read More",
  poll: "Poll Vote",
};

export function formatTargetingList(val: unknown): string {
  if (!val) return "";
  if (Array.isArray(val)) {
    return val.map((item) => String(item || "").trim()).filter(Boolean).join(", ");
  }
  return String(val).trim();
}

export function formatStatusLabel(status?: string | null): string {
  if (status === "active") return "Running";
  if (status === "paused") return "Paused";
  if (status === "pending") return "Pending Approval";
  return "Concluded";
}

export function formatDurationCompact(totalSeconds: number): string {
  const secs = Math.max(0, Math.round(totalSeconds || 0));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatDateTimeShort(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
