import type { Handle } from '@sveltejs/kit';
import { building } from '$app/environment';
import { initDb } from '$lib/server/db';
import { initKv } from '$lib/server/kv';

export const handle: Handle = async ({ event, resolve }) => {
  try {
    if (!building) {
      if (event.platform?.env?.DB) {
        initDb(event.platform.env.DB);
      }
      if (event.platform?.env?.KV) {
        initKv(event.platform.env.KV);
      }
      if (event.platform?.env?.STEAM_API_KEY) {
        process.env.STEAM_API_KEY = event.platform.env.STEAM_API_KEY;
      }
    }
  } catch {
    // Ignore error when accessing platform bindings in a prerenderable route
  }
  return resolve(event);
};
