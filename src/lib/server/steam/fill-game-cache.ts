import { count, inArray } from 'drizzle-orm';
import { MAX_ERROR_LENGTH } from '$lib';
import { db, executeDbBatch } from '../db';
import * as schema from '../db/schema';
import { saveEventLog } from '../event-logs';
import { getSteamAppids } from '../kv';
import { fetchGamesInfo } from './fetch-game-info';
import { filterActiveRejectedAppids, recordRejectedApps } from './rejected-apps';

const MAX_GAMES_PER_RUN = 25;
const MAX_STEAM_REQUESTS_PER_RUN = 30;
const MAX_CANDIDATE_BATCH = 100;
const INITIAL_SAMPLE_SIZE = 140;
const SELECT_CHUNK_SIZE = 80;
const INSERT_CHUNK_SIZE = 4;

export default async function fillGameCache(): Promise<void> {
  try {
    const countResult = await db.select({ count: count() }).from(schema.gameCache);
    const currentCount = countResult[0]?.count ?? 0;

    if (currentCount >= 100) {
      console.log(`Game cache has ${currentCount} rows. No need to fill.`);
      return;
    }

    const amountNeeded = Math.min(MAX_GAMES_PER_RUN, 100 - currentCount);
    console.log(
      `Game cache has ${currentCount} rows. Fetching up to ${amountNeeded} games to fill cache...`,
    );

    const appids = await getSteamAppids();
    if (appids.length === 0) {
      throw new Error('No steam appids found');
    }

    const randomAppids: number[] = [];
    const usedAppids = new Set<number>();
    const sampleSize = Math.min(INITIAL_SAMPLE_SIZE, appids.length);

    for (let i = 0; i < sampleSize * 2 && randomAppids.length < sampleSize; i++) {
      const appid = appids[Math.floor(Math.random() * appids.length)];
      if (!usedAppids.has(appid)) {
        usedAppids.add(appid);
        randomAppids.push(appid);
      }
    }

    if (randomAppids.length === 0) {
      console.log('No random AppIDs generated.');
      return;
    }

    const cacheCheckQueries = [];
    for (let i = 0; i < randomAppids.length; i += SELECT_CHUNK_SIZE) {
      const chunk = randomAppids.slice(i, i + SELECT_CHUNK_SIZE);
      cacheCheckQueries.push(
        db
          .select({ appid: schema.gameCache.appid })
          .from(schema.gameCache)
          .where(inArray(schema.gameCache.appid, chunk)),
      );
    }

    const existingCacheChunks = await executeDbBatch(cacheCheckQueries);
    const existingAppids = new Set<number>();
    for (const rows of existingCacheChunks) {
      for (const row of rows) {
        existingAppids.add(row.appid);
      }
    }

    const uncachedAppids = randomAppids.filter((appid) => !existingAppids.has(appid));
    const unrejectedAppids = await filterActiveRejectedAppids(uncachedAppids);
    const candidates = unrejectedAppids.slice(0, MAX_CANDIDATE_BATCH);

    console.log(
      `Found ${candidates.length} candidates (${uncachedAppids.length - unrejectedAppids.length} skipped via rejected_apps).`,
    );
    if (candidates.length === 0) {
      return;
    }

    const outcomes = await fetchGamesInfo(candidates, {
      maxGames: amountNeeded,
      maxRequests: MAX_STEAM_REQUESTS_PER_RUN,
    });
    const rejectedRecorded = await recordRejectedApps(outcomes);
    const gamesToInsert: schema.NewGameCache[] = [];

    for (const outcome of outcomes.values()) {
      if (outcome.status !== 'ok') {
        continue;
      }

      const { game } = outcome;
      gamesToInsert.push({
        appid: game.appid,
        name: game.name,
        reviewsPositive: game.reviewsPositive,
        reviewsNegative: game.reviewsNegative,
        description: game.description,
        price: game.price,
        releaseDate: game.releaseDate,
        headerImage: game.headerImage,
        developers: game.developers,
        publishers: game.publishers,
        tags: game.tags,
        categories: game.categories,
        genres: game.genres,
        screenshots: game.screenshots,
        trailers: game.trailers,
        contentDescriptors: game.contentDescriptors,
        requiredAge: game.requiredAge,
        markedAsNsfw: game.markedAsNsfw,
        isHandPicked: game.isHandPicked,
      });
    }

    if (gamesToInsert.length > 0) {
      console.log(`Inserting ${gamesToInsert.length} games into cache...`);
      const insertQueries = [];
      for (let i = 0; i < gamesToInsert.length; i += INSERT_CHUNK_SIZE) {
        const chunk = gamesToInsert.slice(i, i + INSERT_CHUNK_SIZE);
        insertQueries.push(db.insert(schema.gameCache).values(chunk));
      }
      await executeDbBatch(insertQueries);
    }

    await saveEventLog('fill-game-cache-finished', {
      added: gamesToInsert.length,
      rejectedRecorded,
      totalCount: currentCount + gamesToInsert.length,
    });
    console.log(
      `Successfully filled game cache with ${gamesToInsert.length} games (recorded ${rejectedRecorded} rejected AppIDs).`,
    );
  } catch (err) {
    console.error('Error filling game cache:', err);
    try {
      await saveEventLog('fill-game-cache-failed', {
        message: String(err).substring(0, MAX_ERROR_LENGTH),
      });
    } catch (e) {
      console.error(e);
    }
  }
}
