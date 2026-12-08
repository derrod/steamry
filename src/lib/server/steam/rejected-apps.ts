import { and, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { db, executeDbBatch } from '../db';
import * as schema from '../db/schema';
import type { FetchGameOutcome } from './fetch-game-info';

const SELECT_CHUNK_SIZE = 80;
const UPSERT_CHUNK_SIZE = 20;

export async function filterActiveRejectedAppids(appids: number[]): Promise<number[]> {
  if (appids.length === 0) {
    return [];
  }

  try {
    const now = new Date();
    const queries = [];

    for (let i = 0; i < appids.length; i += SELECT_CHUNK_SIZE) {
      const chunk = appids.slice(i, i + SELECT_CHUNK_SIZE);
      queries.push(
        db
          .select({ appid: schema.rejectedApps.appid })
          .from(schema.rejectedApps)
          .where(
            and(
              inArray(schema.rejectedApps.appid, chunk),
              or(isNull(schema.rejectedApps.expiresAt), gt(schema.rejectedApps.expiresAt, now)),
            ),
          ),
      );
    }

    const chunkResults = await executeDbBatch(queries);
    const rejectedSet = new Set<number>();
    for (const rows of chunkResults) {
      for (const row of rows) {
        rejectedSet.add(row.appid);
      }
    }

    return rejectedSet.size === 0 ? appids : appids.filter((id) => !rejectedSet.has(id));
  } catch (err) {
    console.warn('Could not check rejected_apps table:', err);
    return appids;
  }
}

export async function recordRejectedApps(outcomes: Map<number, FetchGameOutcome>): Promise<number> {
  const nowMs = Date.now();
  const rows: schema.NewRejectedApp[] = [];

  for (const [appid, outcome] of outcomes.entries()) {
    if (outcome.status !== 'rejected') {
      continue;
    }

    const expiresAt =
      outcome.permanent || outcome.ttlSeconds === null
        ? null
        : new Date(nowMs + outcome.ttlSeconds * 1000);

    rows.push({
      appid,
      reason: outcome.reason,
      expiresAt,
    });
  }

  if (rows.length === 0) {
    return 0;
  }

  try {
    const queries = [];
    for (let i = 0; i < rows.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = rows.slice(i, i + UPSERT_CHUNK_SIZE);
      queries.push(
        db
          .insert(schema.rejectedApps)
          .values(chunk)
          .onConflictDoUpdate({
            target: schema.rejectedApps.appid,
            set: {
              reason: sql`excluded.reason`,
              expiresAt: sql`excluded.expires_at`,
              createdAt: sql`(unixepoch())`,
            },
          }),
      );
    }
    await executeDbBatch(queries);
    return rows.length;
  } catch (err) {
    console.warn('Could not record rejected_apps entries:', err);
    return 0;
  }
}

export async function pruneRejectedFromAppids(
  appids: number[],
): Promise<{ filteredAppids: number[]; prunedCount: number }> {
  if (appids.length === 0) {
    return { filteredAppids: [], prunedCount: 0 };
  }

  try {
    const now = new Date();
    await db
      .delete(schema.rejectedApps)
      .where(
        and(isNotNull(schema.rejectedApps.expiresAt), lte(schema.rejectedApps.expiresAt, now)),
      );

    const activeRejected = await db
      .select({ appid: schema.rejectedApps.appid })
      .from(schema.rejectedApps)
      .where(or(isNull(schema.rejectedApps.expiresAt), gt(schema.rejectedApps.expiresAt, now)));

    if (activeRejected.length === 0) {
      return { filteredAppids: appids, prunedCount: 0 };
    }

    const rejectedSet = new Set(activeRejected.map((row) => row.appid));
    const filteredAppids = appids.filter((id) => !rejectedSet.has(id));
    return {
      filteredAppids,
      prunedCount: appids.length - filteredAppids.length,
    };
  } catch (err) {
    console.warn('Could not prune rejected_apps during app sync:', err);
    return { filteredAppids: appids, prunedCount: 0 };
  }
}
