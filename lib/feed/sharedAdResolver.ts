import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { Ad, AdvertiserProfile } from "@/types/ads";
import { isAdRowActiveAndAvailable } from "../ads/publicAdResolver";
import {
  cachePublisherBlockedState,
  checkDeactivatedUserStatus,
  checkPublisherBlockedByEmail,
  isAdvertiserAccountBlocked,
  isMissingColumnError,
} from "../ads/publisherBlockStatus";
import { decodeSharedAdParam } from "../utils/adShare";
import {
  AD_DETAIL_TTL_SECONDS,
  AD_SELECT_FIELDS,
  AD_SELECT_FIELDS_FALLBACK,
  l1AdDetailsCache,
  l1PublisherProfilesCache,
} from "./feedCaches";
import { formatPublisherProfile } from "./poolLoader";

const SHARED_AD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveSharedAdForFeed(params: {
  sharedAdId: string | null;
  offset: number;
  pageAds: Ad[];
  profilesMap: Record<string, AdvertiserProfile>;
  viewerEmail?: string | null;
  blockedAdIdsSet?: Set<string>;
  blockedAdvertisersSet?: Set<string>;
}): Promise<{
  pageAds: Ad[];
  profilesMap: Record<string, AdvertiserProfile>;
  sharedAdUnavailable: boolean;
}> {
  const { sharedAdId, offset } = params;
  const viewerEmailLower = String(params.viewerEmail || "").toLowerCase().trim();
  let pageAds = params.pageAds;
  let profilesMap = params.profilesMap;
  let sharedAdUnavailable = false;

  if (!sharedAdId) {
    return { pageAds, profilesMap, sharedAdUnavailable };
  }

  // In single-ad shared mode, pagination offsets beyond 0 never return extra feed ads
  if (offset !== 0) {
    return { pageAds: [], profilesMap: {}, sharedAdUnavailable: false };
  }

  try {
    const cleanSharedId = decodeSharedAdParam(sharedAdId) || String(sharedAdId).trim();
    if (!SHARED_AD_UUID_RE.test(cleanSharedId)) {
      return { pageAds: [], profilesMap: {}, sharedAdUnavailable: true };
    }

    const blockedAdIds = new Set<string>(params.blockedAdIdsSet || []);
    const blockedAdvertisers = new Set<string>(
      Array.from(params.blockedAdvertisersSet || []).map((em) => String(em || "").toLowerCase().trim())
    );
    const shouldFetchViewerBlocks =
      Boolean(viewerEmailLower) &&
      !params.blockedAdIdsSet &&
      !params.blockedAdvertisersSet &&
      isRedisReady() &&
      typeof (redisConnection as any).smembers === "function";

    const l1Shared = l1AdDetailsCache.get(cleanSharedId);
    let sharedAd: Ad | null = l1Shared && Date.now() < l1Shared.expiresAt ? l1Shared.ad : null;
    let isNegCached = false;

    if (isRedisReady()) {
      const [cachedRaw, negRaw, blockedAdsRaw, blockedAdvsRaw] = await Promise.all([
        !sharedAd
          ? redisConnection.get(`ad:detail:${cleanSharedId}`).catch(() => null)
          : Promise.resolve(null),
        !sharedAd
          ? redisConnection.get(`ad:unavailable:${cleanSharedId}`).catch(() => null)
          : Promise.resolve(null),
        shouldFetchViewerBlocks
          ? (redisConnection as any).smembers(`blocked:ads:${viewerEmailLower}`).catch(() => [])
          : Promise.resolve([]),
        shouldFetchViewerBlocks
          ? (redisConnection as any).smembers(`blocked:advertisers:${viewerEmailLower}`).catch(() => [])
          : Promise.resolve([]),
      ]);
      if (cachedRaw) sharedAd = JSON.parse(cachedRaw);
      else if (negRaw === "1") isNegCached = true;
      if (Array.isArray(blockedAdsRaw)) {
        for (const id of blockedAdsRaw) {
          if (id) blockedAdIds.add(String(id).trim());
        }
      }
      if (Array.isArray(blockedAdvsRaw)) {
        for (const em of blockedAdvsRaw) {
          if (em) blockedAdvertisers.add(String(em).toLowerCase().trim());
        }
      }
    }

    if (blockedAdIds.has(cleanSharedId)) {
      return { pageAds: [], profilesMap: {}, sharedAdUnavailable: true };
    }

    const isSharedAdValid = (cand: Ad | null) =>
      Boolean(cand && isAdRowActiveAndAvailable(cand as Record<string, any>));

    if (sharedAd && !isSharedAdValid(sharedAd)) {
      sharedAd = null;
    }

    if (!sharedAd && !isNegCached) {
      const { data: initialSharedDb, error: sharedErr } = await supabaseReadOnly
        .from("addsactive")
        .select(AD_SELECT_FIELDS)
        .eq("id", cleanSharedId)
        .maybeSingle();

      let sharedDb: Record<string, any> | null = initialSharedDb as Record<string, any> | null;
      if (sharedErr) {
        const fbRes = await supabaseReadOnly
          .from("addsactive")
          .select(AD_SELECT_FIELDS_FALLBACK)
          .eq("id", cleanSharedId)
          .maybeSingle();
        sharedDb = fbRes.data as Record<string, any> | null;
      }

      if (sharedDb && isSharedAdValid(sharedDb as Ad)) {
        sharedAd = sharedDb as Ad;
        l1AdDetailsCache.set(sharedAd.id, {
          ad: sharedAd,
          expiresAt: Date.now() + AD_DETAIL_TTL_SECONDS * 1000,
        });
        if (isRedisReady()) {
          redisConnection
            .set(`ad:detail:${sharedAd.id}`, JSON.stringify(sharedAd), "EX", AD_DETAIL_TTL_SECONDS)
            .catch(() => {});
        }
      } else if (isRedisReady()) {
        redisConnection.set(`ad:unavailable:${cleanSharedId}`, "1", "EX", 60).catch(() => {});
      }
    }

    if (sharedAd) {
      const sharedOwnerLower = String(sharedAd.user_email || "").toLowerCase().trim();
      if (
        blockedAdIds.has(String(sharedAd.id || "").trim()) ||
        (sharedOwnerLower && blockedAdvertisers.has(sharedOwnerLower))
      ) {
        return { pageAds: [], profilesMap: {}, sharedAdUnavailable: true };
      }

      // Strictly return ONLY the shared ad (never prepend onto general feed ads)
      pageAds = [sharedAd];

      const sharedPubEmail = sharedAd.user_email;
      const nextProfilesMap: Record<string, AdvertiserProfile> = {};
      let publisherBlocked = false;
      let publisherLookupErrored = false;
      if (sharedPubEmail) {
        const sharedPubLower = sharedPubEmail.toLowerCase().trim();
        const cachedSharedPub = l1PublisherProfilesCache.get(sharedPubLower);
        if (profilesMap[sharedPubLower] || (cachedSharedPub && Date.now() < cachedSharedPub.expiresAt)) {
          publisherBlocked = await checkPublisherBlockedByEmail(sharedPubEmail);
          if (!publisherBlocked) {
            nextProfilesMap[sharedPubLower] =
              profilesMap[sharedPubLower] || cachedSharedPub!.profile;
          }
        } else {
          const deactivatedRes = await checkDeactivatedUserStatus(sharedPubLower);
          publisherBlocked = deactivatedRes.blocked;
          let hadLookupError = deactivatedRes.errored;
          if (!publisherBlocked) {
            const baseCols =
              'email, username, business_name, "firstName", "lastName", "profileImage", gender, bio, location, country, created_at, monetized, is_career, is_affiliate, affiliate_role';
            let usersQuery: any = supabaseReadOnly
              .from("users")
              .select(`${baseCols}, ad_account_status, ad_ban_until`)
              .in("email", [sharedPubEmail, sharedPubLower]);
            let pubRes =
              typeof usersQuery?.limit === "function"
                ? await usersQuery.limit(1).maybeSingle()
                : await usersQuery;
            if (pubRes?.error && isMissingColumnError(pubRes.error)) {
              usersQuery = supabaseReadOnly
                .from("users")
                .select(`${baseCols}, ad_account_status`)
                .in("email", [sharedPubEmail, sharedPubLower]);
              pubRes =
                typeof usersQuery?.limit === "function"
                  ? await usersQuery.limit(1).maybeSingle()
                  : await usersQuery;
            }
            if (pubRes?.error && isMissingColumnError(pubRes.error)) {
              usersQuery = supabaseReadOnly
                .from("users")
                .select(baseCols)
                .in("email", [sharedPubEmail, sharedPubLower]);
              pubRes =
                typeof usersQuery?.limit === "function"
                  ? await usersQuery.limit(1).maybeSingle()
                  : await usersQuery;
            }
            if (pubRes?.error) {
              if (!isMissingColumnError(pubRes.error)) {
                hadLookupError = true;
              }
            } else {
              const sharedPubRow = Array.isArray(pubRes?.data) ? pubRes.data[0] : pubRes?.data;
              if (sharedPubRow) {
                if (isAdvertiserAccountBlocked(sharedPubRow)) {
                  publisherBlocked = true;
                } else if (sharedPubRow.email) {
                  const formatted = formatPublisherProfile(sharedPubRow);
                  nextProfilesMap[sharedPubLower] = formatted;
                  l1PublisherProfilesCache.set(sharedPubLower, {
                    profile: formatted,
                    expiresAt: Date.now() + 5 * 60 * 1000,
                  });
                }
              }
            }
          }
          publisherLookupErrored = hadLookupError;
          // Always cache confirmed blocked state; avoid caching blocked=false across transient DB errors
          if (publisherBlocked || !hadLookupError) {
            cachePublisherBlockedState(sharedPubLower, publisherBlocked);
          }
        }
      }

      if (publisherBlocked) {
        l1AdDetailsCache.delete(sharedAd.id);
        l1AdDetailsCache.delete(cleanSharedId);
        if (isRedisReady()) {
          redisConnection.set(`ad:unavailable:${cleanSharedId}`, "1", "EX", 60).catch(() => {});
        }
        pageAds = [];
        profilesMap = {};
        sharedAdUnavailable = true;
      } else if (publisherLookupErrored) {
        // Fail safely without globally poisoning ad:unavailable:* or evicting healthy L1 cache.
        pageAds = [];
        profilesMap = {};
        sharedAdUnavailable = true;
      } else {
        profilesMap = nextProfilesMap;
      }
    } else {
      pageAds = [];
      profilesMap = {};
      sharedAdUnavailable = true;
    }
  } catch (sErr) {
    console.error("❌ Error resolving shared ad on server:", sErr);
    pageAds = [];
    profilesMap = {};
    sharedAdUnavailable = true;
  }

  return { pageAds, profilesMap, sharedAdUnavailable };
}
