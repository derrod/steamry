import type { NewGameInfoOnly } from '../db/schema';
import { fetchGamesInfo } from '../steam/fetch-game-info';
import saveDaily from './save-daily';

export default async function handpickDaily(date: Date, appids: number[][]) {
  try {
    console.log(`\nHand picking daily for ${date.toISOString()}`);

    const flatAppids = appids.flat();
    const outcomes = await fetchGamesInfo(flatAppids);
    const rounds: NewGameInfoOnly[][] = [];

    for (let i = 0; i < appids.length; i++) {
      rounds[i] = [];
      for (let j = 0; j < appids[i].length; j++) {
        const appid = appids[i][j];
        const outcome = outcomes.get(appid);
        if (!outcome || outcome.status !== 'ok') {
          throw new Error(`Could not fetch game info for ${appid}!`);
        }
        rounds[i].push(outcome.game);
      }
    }

    await saveDaily(date, rounds);
    console.log('Done!');
  } catch (err) {
    console.error(err);
  }
}
