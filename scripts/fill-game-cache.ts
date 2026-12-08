import { count, inArray } from 'drizzle-orm';
import { db, initLocalDb } from '../src/lib/server/db';
import * as schema from '../src/lib/server/db/schema';
import { getSteamAppids } from '../src/lib/server/kv';
import { fetchGamesInfo } from '../src/lib/server/steam/fetch-game-info';

initLocalDb();

async function fillCacheLocally() {
  try {
    const countResult = await db.select({ count: count() }).from(schema.gameCache);
    let currentCount = countResult[0]?.count ?? 0;

    const TARGET = 20;
    if (currentCount >= TARGET) {
      console.log(`Game cache already has ${currentCount} items. (Target: ${TARGET})`);
      return;
    }

    console.log(`Current cache size: ${currentCount}. Filling to ${TARGET} items...`);

    const appids = await getSteamAppids();
    if (appids.length === 0) {
      throw new Error('No steam appids found. Run games:fetch first.');
    }

    while (currentCount < TARGET) {
      const needed = TARGET - currentCount;
      console.log(`Cache needs ${needed} more games.`);

      const candidateCount = Math.min(50, Math.max(needed * 5, 25));
      const randomAppids: number[] = [];
      const usedAppids = new Set<number>();
      for (let i = 0; i < candidateCount * 2 && randomAppids.length < candidateCount; i++) {
        const appid = appids[Math.floor(Math.random() * appids.length)];
        if (!usedAppids.has(appid)) {
          usedAppids.add(appid);
          randomAppids.push(appid);
        }
      }

      if (randomAppids.length === 0) {
        break;
      }

      const existingCacheEntries = await db
        .select({ appid: schema.gameCache.appid })
        .from(schema.gameCache)
        .where(inArray(schema.gameCache.appid, randomAppids));

      const existingAppids = new Set(existingCacheEntries.map((entry) => entry.appid));
      const candidates = randomAppids.filter((appid) => !existingAppids.has(appid));

      if (candidates.length === 0) {
        continue;
      }

      console.log(`Processing ${candidates.length} candidate apps...`);
      const outcomes = await fetchGamesInfo(candidates, { maxGames: needed });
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
        console.log(`Successfully fetched and queued: ${game.name}`);
      }

      if (gamesToInsert.length > 0) {
        console.log(`Inserting ${gamesToInsert.length} games into local cache...`);
        await db.insert(schema.gameCache).values(gamesToInsert);
        currentCount += gamesToInsert.length;
      }
    }

    console.log(`Done! Cache successfully filled with ${currentCount} items.`);
  } catch (err) {
    console.error('Error filling local game cache:', err);
  }
}

await fillCacheLocally();
process.exit(0);
