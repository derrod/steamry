import { ContentDescriptor, MIN_REVIEWS } from '$lib';
import * as schema from '../db/schema';
import { getSteamStoreMetadata, saveSteamStoreMetadata, type SteamStoreMetadata } from '../kv';
import { steamFetch } from './steam-fetch';

const GET_ITEMS_URL = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/';
const GET_TAG_LIST_URL = 'https://api.steampowered.com/IStoreService/GetTagList/v1/';
const GET_CATEGORIES_URL =
  'https://api.steampowered.com/IStoreBrowseService/GetStoreCategories/v1/';
const GET_APP_REVIEWS_URL = 'https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/';
const ASSET_BASE_URL = 'https://shared.fastly.steamstatic.com/store_item_assets/';
const VIDEO_BASE_URL = 'https://video.fastly.steamstatic.com/store_trailers/';

const GET_ITEMS_BATCH_SIZE = 50;

const STEAM_GENRE_TAG_IDS = new Set([
  9, // Strategy
  19, // Action
  21, // Adventure
  113, // Free to Play
  122, // RPG
  128, // Massively Multiplayer
  492, // Indie
  493, // Early Access
  597, // Casual
  599, // Simulation
  699, // Racing
  701, // Sports
]);

const BANNED_TOP_TAGS = new Set(['hentai', 'sexual content']);
const BANNED_TOP_TAG_IDS = new Set([
  9130, // Hentai
  12095, // Sexual Content
]);

const DAY_SECONDS = 60 * 60 * 24;
const TTL_EMPTY_OR_DELISTED_SECONDS = 120 * DAY_SECONDS;
const TTL_UNRELEASED_DEFAULT_SECONDS = 60 * DAY_SECONDS;
const TTL_UNRELEASED_MIN_SECONDS = 30 * DAY_SECONDS;
const TTL_UNRELEASED_MAX_SECONDS = 180 * DAY_SECONDS;
const TTL_LOW_REVIEWS_RECENT_SECONDS = 45 * DAY_SECONDS;
const TTL_LOW_REVIEWS_OLD_SECONDS = 180 * DAY_SECONDS;

export type RejectionReason =
  | 'empty_or_delisted'
  | 'not_a_game'
  | 'nsfw'
  | 'ai_disclosure'
  | 'unreleased'
  | 'low_reviews';

export type FetchGameOutcome =
  | { status: 'ok'; game: schema.NewGameInfoOnly }
  | {
      status: 'rejected';
      reason: RejectionReason;
      permanent: boolean;
      ttlSeconds: number | null;
    };

export class SteamApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'SteamApiError';
    this.status = status;
  }
}

let cachedMetadata: SteamStoreMetadata | null = null;

async function loadStoreMetadata(): Promise<SteamStoreMetadata> {
  if (cachedMetadata) {
    return cachedMetadata;
  }

  const stored = await getSteamStoreMetadata();
  if (stored && Object.keys(stored.tags).length > 0 && Object.keys(stored.categories).length > 0) {
    cachedMetadata = stored;
    return stored;
  }

  const apiKey = process.env.STEAM_API_KEY;
  if (!apiKey) {
    throw new Error('STEAM_API_KEY environment variable is not set');
  }

  const tagUrl = new URL(GET_TAG_LIST_URL);
  tagUrl.searchParams.set('key', apiKey);
  tagUrl.searchParams.set('language', 'english');

  const catUrl = new URL(GET_CATEGORIES_URL);
  catUrl.searchParams.set('key', apiKey);
  catUrl.searchParams.set('language', 'english');

  const tagsResponse = await steamFetch(tagUrl);
  if (!tagsResponse.ok) {
    throw new SteamApiError(
      `GetTagList failed: ${tagsResponse.status} ${tagsResponse.statusText}`,
      tagsResponse.status,
    );
  }

  const categoriesResponse = await steamFetch(catUrl);
  if (!categoriesResponse.ok) {
    throw new SteamApiError(
      `GetStoreCategories failed: ${categoriesResponse.status} ${categoriesResponse.statusText}`,
      categoriesResponse.status,
    );
  }

  const tagsJson = (await tagsResponse.json()) as TagListResponse;
  const categoriesJson = (await categoriesResponse.json()) as StoreCategoriesResponse;

  const tags: Record<string, string> = {};
  for (const tag of tagsJson.response?.tags ?? []) {
    tags[String(tag.tagid)] = tag.name;
  }

  const categories: Record<string, string> = {};
  for (const cat of categoriesJson.response?.categories ?? []) {
    categories[String(cat.categoryid)] = cat.display_name;
  }

  const metadata: SteamStoreMetadata = {
    tags,
    categories,
    updatedAt: Date.now(),
  };

  cachedMetadata = metadata;
  await saveSteamStoreMetadata(metadata);
  return metadata;
}

export async function fetchGamesInfo(
  appids: number[],
  options: { maxGames?: number; maxRequests?: number } = {},
): Promise<Map<number, FetchGameOutcome>> {
  const results = new Map<number, FetchGameOutcome>();
  const uniqueAppids = Array.from(new Set(appids.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueAppids.length === 0) {
    return results;
  }

  const apiKey = process.env.STEAM_API_KEY;
  if (!apiKey) {
    throw new Error('STEAM_API_KEY environment variable is not set');
  }

  const metadata = await loadStoreMetadata();
  let okCount = 0;
  let requestCount = 0;

  for (let offset = 0; offset < uniqueAppids.length; offset += GET_ITEMS_BATCH_SIZE) {
    if (options.maxGames !== undefined && okCount >= options.maxGames) {
      break;
    }
    if (options.maxRequests !== undefined && requestCount >= options.maxRequests) {
      break;
    }

    const chunk = uniqueAppids.slice(offset, offset + GET_ITEMS_BATCH_SIZE);
    const inputJson = JSON.stringify({
      ids: chunk.map((appid) => ({ appid })),
      context: {
        language: 'english',
        country_code: 'US',
      },
      data_request: {
        include_assets: true,
        include_release: true,
        include_platforms: false,
        include_all_purchase_options: true,
        include_screenshots: true,
        include_trailers: true,
        include_ratings: true,
        include_tag_count: 20,
        include_reviews: true,
        include_basic_info: true,
        include_extra_details: true,
      },
    });

    const itemsUrl = new URL(GET_ITEMS_URL);
    itemsUrl.searchParams.set('key', apiKey);
    itemsUrl.searchParams.set('input_json', inputJson);

    requestCount += 1;
    const itemsResponse = await steamFetch(itemsUrl);
    if (!itemsResponse.ok) {
      throw new SteamApiError(
        `GetItems failed: ${itemsResponse.status} ${itemsResponse.statusText}`,
        itemsResponse.status,
      );
    }

    const itemsData = (await itemsResponse.json()) as GetItemsResponse;
    const itemsByAppid = new Map<number, StoreItem>();
    for (const item of itemsData.response?.store_items ?? []) {
      const id = item.appid || item.id;
      if (id) {
        itemsByAppid.set(id, item);
      }
    }

    const reviewCandidates: { appid: number; item: StoreItem; parsed: PreParsedItem }[] = [];

    for (const appid of chunk) {
      const item = itemsByAppid.get(appid);
      if (!item || item.success !== 1 || !item.visible || !item.appid || !item.name) {
        console.error(`App ${appid} details empty or unavailable`);
        results.set(appid, {
          status: 'rejected',
          reason: 'empty_or_delisted',
          permanent: false,
          ttlSeconds: TTL_EMPTY_OR_DELISTED_SECONDS,
        });
        continue;
      }

      if (item.type !== 0) {
        console.error(`App ${appid} is not a game (type=${item.type})`);
        results.set(appid, {
          status: 'rejected',
          reason: 'not_a_game',
          permanent: true,
          ttlSeconds: null,
        });
        continue;
      }

      const contentDescriptors = (item.content_descriptorids ?? []) as ContentDescriptor[];
      if (
        contentDescriptors.includes(ContentDescriptor.FrequentNudityOrSexualContent) ||
        contentDescriptors.includes(ContentDescriptor.AdultOnlySexualContent)
      ) {
        console.error(`App ${appid} has disallowed adult content descriptor`);
        results.set(appid, {
          status: 'rejected',
          reason: 'nsfw',
          permanent: true,
          ttlSeconds: null,
        });
        continue;
      }

      if (
        item.extra_details?.content_survey_ai_notes?.trim() ||
        item.extra_details?.ai_generation_service?.name
      ) {
        console.error(`App ${appid} has an AI disclosure`);
        results.set(appid, {
          status: 'rejected',
          reason: 'ai_disclosure',
          permanent: true,
          ttlSeconds: null,
        });
        continue;
      }

      const nowUnix = Math.floor(Date.now() / 1000);
      if (
        !item.release ||
        item.release.is_coming_soon ||
        !item.release.steam_release_date ||
        item.release.steam_release_date > nowUnix
      ) {
        console.error(`App ${appid} is not released`);
        const futureRelease = item.release?.steam_release_date;
        const unreleasedTtl =
          futureRelease && futureRelease > nowUnix
            ? Math.min(
                TTL_UNRELEASED_MAX_SECONDS,
                Math.max(TTL_UNRELEASED_MIN_SECONDS, futureRelease - nowUnix + 14 * DAY_SECONDS),
              )
            : TTL_UNRELEASED_DEFAULT_SECONDS;
        results.set(appid, {
          status: 'rejected',
          reason: 'unreleased',
          permanent: false,
          ttlSeconds: unreleasedTtl,
        });
        continue;
      }

      const isOlderThanYear = nowUnix - item.release.steam_release_date > 365 * DAY_SECONDS;
      const lowReviewsTtl = isOlderThanYear
        ? TTL_LOW_REVIEWS_OLD_SECONDS
        : TTL_LOW_REVIEWS_RECENT_SECONDS;

      const sortedTagEntries = item.tags
        ? [...item.tags].sort((a, b) => b.weight - a.weight).map((t) => t.tagid)
        : (item.tagids ?? []);

      const top5TagIds = sortedTagEntries.slice(0, 5);
      const resolvedTags = sortedTagEntries
        .map((tagid) => metadata.tags[String(tagid)])
        .filter((name): name is string => Boolean(name));
      const top5Tags = resolvedTags.slice(0, 5);

      if (
        top5TagIds.some((id) => BANNED_TOP_TAG_IDS.has(id)) ||
        top5Tags.some((tag) => BANNED_TOP_TAGS.has(tag.toLowerCase()))
      ) {
        console.error(`App ${appid} has banned tag in top 5: ${JSON.stringify(top5Tags)}`);
        results.set(appid, {
          status: 'rejected',
          reason: 'nsfw',
          permanent: true,
          ttlSeconds: null,
        });
        continue;
      }

      if (item.reviews) {
        const unfilteredCount = item.reviews.summary_unfiltered?.review_count;
        const filteredCount = item.reviews.summary_filtered?.review_count ?? 0;
        const definitelyBelowMin =
          unfilteredCount !== undefined
            ? unfilteredCount < MIN_REVIEWS
            : item.reviews.counts_all_purchases
              ? filteredCount < MIN_REVIEWS
              : filteredCount < Math.floor(MIN_REVIEWS / 2);

        if (definitelyBelowMin) {
          const approxReviews = unfilteredCount ?? filteredCount;
          console.error(`App ${appid} has less than ${MIN_REVIEWS} reviews (${approxReviews})`);
          results.set(appid, {
            status: 'rejected',
            reason: 'low_reviews',
            permanent: false,
            ttlSeconds: lowReviewsTtl,
          });
          continue;
        }
      }

      const genres = Array.from(
        new Set(
          sortedTagEntries
            .filter((tagid) => STEAM_GENRE_TAG_IDS.has(tagid))
            .map((tagid) => metadata.tags[String(tagid)])
            .filter((name): name is string => Boolean(name)),
        ),
      );

      reviewCandidates.push({
        appid,
        item,
        parsed: {
          contentDescriptors,
          tags: resolvedTags.length > 0 ? resolvedTags : null,
          genres,
        },
      });
    }

    for (const candidate of reviewCandidates) {
      if (options.maxGames !== undefined && okCount >= options.maxGames) {
        break;
      }
      if (options.maxRequests !== undefined && requestCount >= options.maxRequests) {
        break;
      }

      const { appid, item, parsed } = candidate;
      console.log(`\nhttps://store.steampowered.com/app/${appid}`);

      requestCount += 1;
      const reviewsSummary = await fetchReviewSummary(appid, apiKey);
      if (!reviewsSummary) {
        console.error(`App ${appid} reviews payload missing summary`);
        continue;
      }

      if (reviewsSummary.total_negative + reviewsSummary.total_positive < MIN_REVIEWS) {
        const nowUnix = Math.floor(Date.now() / 1000);
        const isOlderThanYear =
          Boolean(item.release?.steam_release_date) &&
          nowUnix - item.release!.steam_release_date! > 365 * DAY_SECONDS;
        console.error(`App ${appid} has less than ${MIN_REVIEWS} reviews`);
        results.set(appid, {
          status: 'rejected',
          reason: 'low_reviews',
          permanent: false,
          ttlSeconds: isOlderThanYear
            ? TTL_LOW_REVIEWS_OLD_SECONDS
            : TTL_LOW_REVIEWS_RECENT_SECONDS,
        });
        continue;
      }

      const game = buildGameInfo(item, reviewsSummary, parsed, metadata);
      results.set(appid, { status: 'ok', game });
      okCount += 1;
    }
  }

  return results;
}

export default async function fetchGameInfo(
  appid: string | number,
): Promise<schema.NewGameInfoOnly | null> {
  const numericId = typeof appid === 'number' ? appid : Number.parseInt(appid, 10);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    return null;
  }

  try {
    const outcomes = await fetchGamesInfo([numericId], { maxGames: 1 });
    const outcome = outcomes.get(numericId);
    return outcome?.status === 'ok' ? outcome.game : null;
  } catch (err) {
    console.error(`Failed to fetch game info for ${numericId}:`, err);
    return null;
  }
}

async function fetchReviewSummary(
  appid: number,
  apiKey: string,
): Promise<AppReviewsQuerySummary | null> {
  const reviewsUrl = new URL(GET_APP_REVIEWS_URL);
  reviewsUrl.searchParams.set('key', apiKey);
  reviewsUrl.searchParams.set(
    'input_json',
    JSON.stringify({
      appid,
      languages: ['all'],
      purchase_type: 1, // All purchase types (Steam store + key activations)
      num_per_page: 1,
    }),
  );

  const response = await steamFetch(reviewsUrl);
  if (!response.ok) {
    throw new SteamApiError(
      `App ${appid} reviews failed: ${response.status} ${response.statusText}`,
      response.status,
    );
  }

  const reviewsResult = (await response.json()) as AppReviewsResponse;
  return reviewsResult.response?.query_summary ?? null;
}

function buildGameInfo(
  item: StoreItem,
  reviewsSummary: AppReviewsQuerySummary,
  parsed: PreParsedItem,
  metadata: SteamStoreMetadata,
): schema.NewGameInfoOnly {
  const appid = item.appid!;

  const releaseDate = item.release?.steam_release_date
    ? new Date(item.release.steam_release_date * 1000).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : '';

  const headerImage =
    item.assets?.asset_url_format && item.assets.header
      ? `${ASSET_BASE_URL}${item.assets.asset_url_format.replace('${FILENAME}', item.assets.header)}`
      : `${ASSET_BASE_URL}steam/apps/${appid}/header.jpg`;

  const allCategoryIds = [
    ...(item.categories?.supported_player_categoryids ?? []),
    ...(item.categories?.feature_categoryids ?? []),
    ...(item.categories?.controller_categoryids ?? []),
  ].toSorted((a, b) => a - b);

  const categories = Array.from(
    new Set(
      allCategoryIds
        .map((id) => metadata.categories[String(id)])
        .filter((name): name is string => Boolean(name)),
    ),
  );

  const rawScreenshots = [
    ...(item.screenshots?.all_ages_screenshots ?? []),
    ...(item.screenshots?.mature_content_screenshots ?? []),
  ].toSorted((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));

  const screenshots = rawScreenshots.map((shot) => ({
    thumbnail: `${ASSET_BASE_URL}${shot.filename.replace(/\.jpg(\?|$)/i, '.600x338.jpg$1')}`,
    src: `${ASSET_BASE_URL}${shot.filename.replace(/\.jpg(\?|$)/i, '.1920x1080.jpg$1')}`,
  }));

  const rawTrailers = [
    ...(item.trailers?.highlights ?? []),
    ...(item.trailers?.other_trailers ?? []),
  ];

  const trailers: schema.NewGameInfoOnly['trailers'] = [];
  for (const t of rawTrailers) {
    const progressiveSources = t.trailer_max ?? t.trailer_480p;
    if (!progressiveSources || progressiveSources.length === 0) {
      continue;
    }

    const thumbPath = t.screenshot_medium || t.screenshot_full;
    if (!thumbPath) {
      continue;
    }

    const thumbnail = t.trailer_url_format
      ? `${ASSET_BASE_URL}${t.trailer_url_format.replace('${FILENAME}', thumbPath)}`
      : `${ASSET_BASE_URL}${thumbPath}`;

    const trailer: schema.NewGameInfoOnly['trailers'][number] = { thumbnail };
    for (const source of progressiveSources) {
      if (source.type === 'video/webm' && !trailer.webm) {
        trailer.webm = `${VIDEO_BASE_URL}${source.filename}`;
      } else if (source.type === 'video/mp4' && !trailer.mp4) {
        trailer.mp4 = `${VIDEO_BASE_URL}${source.filename}`;
      }
    }

    if (trailer.webm || trailer.mp4) {
      trailers.push(trailer);
    }
  }

  const requiredAgeRaw = item.game_rating?.required_age;
  const requiredAge =
    typeof requiredAgeRaw === 'number'
      ? requiredAgeRaw
      : requiredAgeRaw && Number.isInteger(Number(requiredAgeRaw))
        ? Number.parseInt(String(requiredAgeRaw), 10)
        : 0;

  return {
    appid,
    name: item.name!,
    reviewsPositive: reviewsSummary.total_positive,
    reviewsNegative: reviewsSummary.total_negative,
    description: item.basic_info?.short_description ?? '',
    price:
      item.is_free || !item.best_purchase_option
        ? null
        : item.best_purchase_option.formatted_original_price ||
          item.best_purchase_option.formatted_final_price ||
          null,
    releaseDate,
    headerImage,
    developers: (item.basic_info?.developers ?? []).map((d) => d.name).filter(Boolean),
    publishers: (item.basic_info?.publishers ?? []).map((p) => p.name).filter(Boolean),
    tags: parsed.tags,
    categories,
    genres: parsed.genres,
    screenshots,
    trailers,
    contentDescriptors: parsed.contentDescriptors,
    requiredAge,
  };
}

type PreParsedItem = {
  contentDescriptors: ContentDescriptor[];
  tags: string[] | null;
  genres: string[];
};

type TagListResponse = {
  response?: {
    tags?: { tagid: number; name: string }[];
  };
};

type StoreCategoriesResponse = {
  response?: {
    categories?: { categoryid: number; display_name: string }[];
  };
};

type GetItemsResponse = {
  response?: {
    store_items?: StoreItem[];
  };
};

type StoreItem = {
  id?: number;
  appid?: number;
  success?: number;
  visible?: boolean;
  name?: string;
  type?: number;
  is_free?: boolean;
  content_descriptorids?: number[];
  tagids?: number[];
  tags?: { tagid: number; weight: number }[];
  categories?: {
    supported_player_categoryids?: number[];
    feature_categoryids?: number[];
    controller_categoryids?: number[];
  };
  reviews?: {
    counts_all_purchases?: boolean;
    summary_filtered?: { review_count?: number; percent_positive?: number };
    summary_unfiltered?: { review_count?: number; percent_positive?: number };
  };
  basic_info?: {
    short_description?: string;
    developers?: { name: string }[];
    publishers?: { name: string }[];
  };
  assets?: {
    asset_url_format?: string;
    header?: string;
  };
  release?: {
    steam_release_date?: number;
    is_coming_soon?: boolean;
  };
  game_rating?: {
    required_age?: number | string;
  };
  best_purchase_option?: {
    formatted_final_price?: string;
    formatted_original_price?: string;
  };
  screenshots?: {
    all_ages_screenshots?: { filename: string; ordinal?: number }[];
    mature_content_screenshots?: { filename: string; ordinal?: number }[];
  };
  trailers?: {
    highlights?: StoreTrailer[];
    other_trailers?: StoreTrailer[];
  };
  extra_details?: {
    content_survey_ai_notes?: string;
    ai_generation_service?: { name?: string; url?: string };
  };
};

type StoreTrailer = {
  trailer_url_format?: string;
  screenshot_medium?: string;
  screenshot_full?: string;
  trailer_max?: { filename: string; type: string }[];
  trailer_480p?: { filename: string; type: string }[];
};

type AppReviewsQuerySummary = {
  review_score_desc: string;
  total_positive: number;
  total_negative: number;
  total_reviews: number;
};

type AppReviewsResponse = {
  response?: {
    query_summary?: AppReviewsQuerySummary;
  };
};
