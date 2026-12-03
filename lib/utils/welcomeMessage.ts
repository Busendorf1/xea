import { getUserCurrency, type PlatformCurrency } from "./currency";

export const WELCOME_NOTIFICATION_TITLE = "Welcome to Paayh";

export interface WelcomeMessageContent {
  currency: PlatformCurrency;
  entryPriceLabel: string;
  notificationTitle: string;
  notificationBody: string;
  feedBody: string;
  feedBusinessLine: string;
  ctaLabel: string;
}

/**
 * Returns localized, concise, zero-emoji welcome copy.
 * - Nigeria -> Naira (₦1,500)
 * - Outside Nigeria -> Dollar ($1)
 */
export function getLocalizedWelcomeMessage(country?: string | null): WelcomeMessageContent {
  const currency = getUserCurrency(country);
  const entryPriceLabel = currency === "USD" ? "$1" : "₦1,500";

  const feedBody =
    "Hold tight. When offers matched to your interests and location go live, you'll be among the first to see them.";
  const feedBusinessLine = `Own a business? Reach your first 100 people from ${entryPriceLabel} to start selling.`;

  return {
    currency,
    entryPriceLabel,
    notificationTitle: WELCOME_NOTIFICATION_TITLE,
    notificationBody: `${feedBody} ${feedBusinessLine}`,
    feedBody,
    feedBusinessLine,
    ctaLabel: "Start Campaign",
  };
}

export function getFirstFeedSeenStorageKey(email?: string | null): string {
  const clean = String(email || "guest").trim().toLowerCase();
  return `paayh_seen_first_feed_item_v1:${clean}`;
}
