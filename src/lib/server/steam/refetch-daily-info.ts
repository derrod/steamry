import { and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as schema from '$lib/server/db/schema';
import { fetchGamesInfo } from '$lib/server/steam/fetch-game-info';

export async function refetchDailyInfo(games: schema.Game[]) {
  try {
    console.log(`\nRefetching game info...`);

    const outcomes = await fetchGamesInfo(games.map((g) => g.appid));
    const updates = [];

    for (let i = 0; i < games.length; i++) {
      const outcome = outcomes.get(games[i].appid);
      if (!outcome || outcome.status !== 'ok') {
        throw new Error(`Could not fetch ${games[i].appid}`);
      }

      updates.push(
        db
          .update(schema.games)
          .set(outcome.game)
          .where(
            and(eq(schema.games.appid, games[i].appid), eq(schema.games.dailyId, games[i].dailyId)),
          ),
      );
    }

    if (updates.length > 0) {
      // Execute all updates in a single batch query (1 subrequest)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await db.batch(updates as any);
    }
    console.log('Done!');
  } catch (err) {
    console.error(err);
  }
}
