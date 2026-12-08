import { MAX_ERROR_LENGTH } from '$lib';
import * as schema from '../db/schema';
import { saveEventLog } from '../event-logs';
import { getSteamAppids } from '../kv';
import { fetchGamesInfo } from './fetch-game-info';

const BATCH_SIZE = 50;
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
      const targetBatchSize = Math.min(BATCH_SIZE, Math.max(needed * 5, 25));
      const candidates: number[] = [];

      for (let i = 0; i < targetBatchSize * 3 && candidates.length < targetBatchSize; i++) {
        const appid = appids[Math.floor(Math.random() * appids.length)];
        if (!triedAppids.has(appid)) {
          triedAppids.add(appid);
          candidates.push(appid);
        }
      }

      if (candidates.length === 0) {
        throw new Error('Exhausted available Steam AppIDs');
      }

      const outcomes = await fetchGamesInfo(candidates, { maxGames: needed });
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
