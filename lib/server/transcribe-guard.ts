import type { NextRequest } from 'next/server';

const RATE_WINDOW_MS = 60_000;
const IP_LIMIT = 10;
const GLOBAL_LIMIT = 40;
const KEY_PREFIX = 'clutch-transcribe-limits/';
const DATA_PREFIX = `${KEY_PREFIX}v2/`;
const CLEANUP_KEY = `${KEY_PREFIX}cleanup`;
const CLEANUP_INTERVAL_MS = 10 * 60_000;
const CLEANUP_PAGE_SIZE = 500;
const CLEANUP_MAX_PAGES = 10;
const MAX_ATTEMPTS = 8;

interface RateObject {
  etag: string;
  text(): Promise<string>;
}

interface RatePutOptions {
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
}

interface RateListResult {
  objects?: Array<{ key: string }>;
  truncated?: boolean;
  cursor?: string;
}

interface RateStore {
  get(key: string): Promise<RateObject | null>;
  put(key: string, value: string, options?: RatePutOptions): Promise<unknown | null>;
  delete(keys: string[]): Promise<unknown>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<RateListResult>;
}

const DATA_KEY_PATTERN = /^(\d+)\/[0-9a-f]+$/;

async function getRateStore(): Promise<RateStore | null> {
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const context = await getCloudflareContext({ async: true });
    const store = (context.env as unknown as { NEXT_INC_CACHE_R2_BUCKET?: RateStore })
      .NEXT_INC_CACHE_R2_BUCKET;
    return store ?? null;
  } catch {
    return null;
  }
}

async function hashBucket(bucket: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bucket));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function bumpStore(store: RateStore, bucket: string, now: number): Promise<number | null> {
  const windowId = Math.floor(now / RATE_WINDOW_MS);
  const key = `${DATA_PREFIX}${windowId}/${await hashBucket(bucket)}`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const object = await store.get(key);
    let nextCount = 1;
    let condition: RatePutOptions = { onlyIf: { etagDoesNotMatch: '*' } };
    if (object) {
      const previous = Number(await object.text());
      nextCount = Number.isFinite(previous) && previous >= 0 ? Math.floor(previous) + 1 : 1;
      condition = { onlyIf: { etagMatches: object.etag } };
    }
    const written = await store.put(key, String(nextCount), condition);
    if (written !== null) return nextCount;
  }
  return null;
}

async function cleanupRateLimits(store: RateStore, now: number): Promise<void> {
  const windowId = Math.floor(now / RATE_WINDOW_MS);
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < CLEANUP_MAX_PAGES; pageIndex++) {
    const page = await store.list({
      prefix: KEY_PREFIX,
      limit: CLEANUP_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    const stale: string[] = [];
    for (const object of page.objects ?? []) {
      if (!object || typeof object.key !== 'string' || object.key === CLEANUP_KEY) continue;
      const relative = object.key.startsWith(DATA_PREFIX) ? object.key.slice(DATA_PREFIX.length) : '';
      const match = DATA_KEY_PATTERN.exec(relative);
      if (!match || Number(match[1]) < windowId) stale.push(object.key);
    }
    if (stale.length > 0) await store.delete(stale);
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
}

async function maybeCleanup(store: RateStore, now: number): Promise<void> {
  try {
    const marker = await store.get(CLEANUP_KEY);
    let nextCleanupAt = 0;
    if (marker) {
      try {
        const parsed = JSON.parse(await marker.text()) as { nextCleanupAt?: unknown };
        if (typeof parsed.nextCleanupAt === 'number' && Number.isFinite(parsed.nextCleanupAt)) {
          nextCleanupAt = parsed.nextCleanupAt;
        }
      } catch {
        nextCleanupAt = 0;
      }
    }
    if (nextCleanupAt > now) return;
    await cleanupRateLimits(store, now);
    await store.put(CLEANUP_KEY, JSON.stringify({ nextCleanupAt: now + CLEANUP_INTERVAL_MS }));
  } catch {
    // Cleanup is best effort and must not block the rate-limit check.
  }
}

/** Limits Deepgram calls per caller and across the whole preview. */
export async function allowTranscribeRequest(req: NextRequest): Promise<boolean> {
  const now = Date.now();
  const store = await getRateStore();
  if (!store) return false;
  await maybeCleanup(store, now);
  const ip = (req.headers.get('cf-connecting-ip') || 'unknown').slice(0, 80);
  try {
    const ipCount = await bumpStore(store, `ip:${ip}`, now);
    if (ipCount === null || ipCount > IP_LIMIT) return false;
    const globalCount = await bumpStore(store, 'global', now);
    if (globalCount === null) return false;
    return globalCount <= GLOBAL_LIMIT;
  } catch {
    return false;
  }
}
