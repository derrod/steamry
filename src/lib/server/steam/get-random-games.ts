import { MAX_ERROR_LENGTH } from '$lib';
import * as schema from '../db/schema';
import { saveEventLog } from '../event-logs';
import { getSteamAppids } from '../kv';
import { fetchGamesInfo } from './fetch-game-info';
import { filterActiveRejectedAppids, recordRejectedApps } from './rejected-apps';

const BATCH_SIZE = 50;
const SAMPLE_SIZE = 70;
const MAX_BATCH_ATTEMPTS = 15;

export default async function getRandomGames(
  amount: number,
): Promise<schema.NewGameInfoOnly[] | null> {
  try {
    const appids = await getSteamAppids();
    if (appids.length === 0) {
      throw new Error('No steam appids found');
    }

    const games: schema.NewGameInfoOnly[] = [];
    let batchAttempts = 0;
    const triedAppids = new Set<number>();

    while (games.length < amount) {
      batchAttempts += 1;
      if (batchAttempts > MAX_BATCH_ATTEMPTS) {
        throw new Error(`Exceeded ${MAX_BATCH_ATTEMPTS} batch attempts`);
      }

      const needed = amount - games.length;
      const targetSampleSize = Math.min(SAMPLE_SIZE, appids.length);
      const sampled: number[] = [];

      for (let i = 0; i < targetSampleSize * 3 && sampled.length < targetSampleSize; i++) {
        const appid = appids[Math.floor(Math.random() * appids.length)];
        if (!triedAppids.has(appid)) {
          triedAppids.add(appid);
          sampled.push(appid);
        }
      }

      if (sampled.length === 0) {
        throw new Error('Exhausted available Steam AppIDs');
      }

      const candidates = (await filterActiveRejectedAppids(sampled)).slice(0, BATCH_SIZE);
      if (candidates.length === 0) {
        continue;
      }

      const outcomes = await fetchGamesInfo(candidates, { maxGames: needed });
      await recordRejectedApps(outcomes);

      for (const outcome of outcomes.values()) {
        if (outcome.status === 'ok') {
          games.push(outcome.game);
          if (games.length >= amount) {
            break;
          }
        }
      }
    }

    return games;
  } catch (err) {
    console.error(err);
    try {
      await saveEventLog('get-random-games-failed', {
        message: String(err).substring(0, MAX_ERROR_LENGTH),
      });
    } catch (e) {
      console.error(e);
    }
    return null;
  }
}
