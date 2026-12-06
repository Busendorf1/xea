import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import type { AdvertiserProfile } from "@/types/ads";
import { isHighlightCurrentlyActive, sortHighlightsByBidAndRecency } from "@/lib/highlights/highlightLifecycle";
import { hydratePublisherProfiles } from "@/lib/feed/publisherProfiles";

export function filterAndSortInitialHighlights(cachedHighlights: unknown): any[] | undefined {
  if (!Array.isArray(cachedHighlights) || cachedHighlights.length === 0) {
    return undefined;
  }
  const hlNowMs = Date.now();
  return cachedHighlights
    .filter((h: any) => isHighlightCurrentlyActive(h, hlNowMs))
    .sort(sortHighlightsByBidAndRecency);
}

export async function resolveDeactivatedAdOwners(parsedRawAds: any[]): Promise<Set<string>> {
  const ownerEmails = Array.from(
    new Set(
      parsedRawAds
        .map((ad: any) => (ad?.user_email || ad?.email || "").toLowerCase().trim())
        .filter(Boolean)
    )
  );
  const deactSet = new Set<string>();
  if (ownerEmails.length === 0) return deactSet;

  try {
    if (isRedisReady() && typeof (redisConnection as any).smismember === "function") {
      const flags: number[] = await (redisConnection as any)
        .smismember("deactivated:users", ...ownerEmails)
        .catch(() => []);
      if (Array.isArray(flags) && flags.length === ownerEmails.length) {
        ownerEmails.forEach((em, idx) => {
          if (flags[idx] === 1) deactSet.add(em);
        });
      }
    } else {
      const { data: deactRows } = await supabaseAdmin
        .from("deactivated_users")
        .select("email")
        .in("email", ownerEmails);
      (deactRows || []).forEach((d: any) => {
        if (d?.email) deactSet.add(String(d.email).toLowerCase().trim());
      });
    }
  } catch {}

  return deactSet;
}

export async function hydrateMissingInitialAdProfiles(
  initialAds: any[] | undefined,
  existingProfiles: Record<string, any> | undefined
): Promise<Record<string, any> | undefined> {
  if (!Array.isArray(initialAds) || initialAds.length === 0 || typeof hydratePublisherProfiles !== "function") {
    return existingProfiles;
  }
  const missingAdPubEmails = Array.from(
    new Set(
      initialAds
        .map((ad: any) => (typeof ad?.user_email === "string" ? ad.user_email.trim() : ""))
        .filter((em: string) => Boolean(em) && !existingProfiles?.[em.toLowerCase()])
    )
  );
  if (missingAdPubEmails.length === 0) return existingProfiles;

  const hydratedMap: Record<string, AdvertiserProfile> = { ...(existingProfiles || {}) };
  try {
    await hydratePublisherProfiles(missingAdPubEmails, hydratedMap);
    if (Object.keys(hydratedMap).length > 0) {
      return hydratedMap;
    }
  } catch {}
  return existingProfiles;
}

export async function hydrateInitialHighlightProfiles(
  initialHighlights: any[] | undefined
): Promise<Record<string, AdvertiserProfile> | undefined> {
  if (!Array.isArray(initialHighlights) || initialHighlights.length === 0) {
    return undefined;
  }
  const hlOwnerEmails = Array.from(
    new Set(
      initialHighlights
        .map((h: any) => (typeof h?.user_email === "string" ? h.user_email.trim() : ""))
        .filter(Boolean)
    )
  );
  if (hlOwnerEmails.length === 0 || typeof hydratePublisherProfiles !== "function") {
    return undefined;
  }
  const hlProfilesMap: Record<string, AdvertiserProfile> = {};
  try {
    await hydratePublisherProfiles(hlOwnerEmails, hlProfilesMap);
    if (Object.keys(hlProfilesMap).length > 0) {
      return hlProfilesMap;
    }
  } catch {}
  return undefined;
}
