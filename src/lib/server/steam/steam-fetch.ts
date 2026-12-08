// Valve's Steam Web API Terms of Use document a 100,000 calls/day cap per key (~69 req/min average)
// alongside undocumented per-IP burst protection. Serializing requests with a >=350ms gap keeps peak
// rate under ~2.85 req/s with zero concurrent bursts while staying fast inside Worker cron runs.
const MIN_REQUEST_INTERVAL_MS = 350;

const DEFAULT_HEADERS: Record<string, string> = {
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

let lastRequestStartMs = 0;
let requestChain: Promise<void> = Promise.resolve();

export async function steamFetch(input: URL | string, init?: RequestInit): Promise<Response> {
  let releaseTurn!: () => void;
  const previousTurn = requestChain;
  requestChain = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });

  await previousTurn;
  try {
    const now = Date.now();
    const waitMs = lastRequestStartMs + MIN_REQUEST_INTERVAL_MS - now;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    lastRequestStartMs = Date.now();

    return await fetch(input, {
      ...init,
      headers: {
        ...DEFAULT_HEADERS,
        ...(init?.headers ?? {}),
      },
    });
  } finally {
    releaseTurn();
  }
}
