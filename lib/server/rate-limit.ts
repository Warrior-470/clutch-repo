import type { NextRequest } from 'next/server';

const MAX_ATTEMPTS = 8;

export interface RateLimitConfig {
  /** Prefix for all objects in the shared R2 store. Must end with a slash. */
  keyPrefix: string;
  /** Schema version for data keys under the prefix. */
  dataVersion: string;
  windowMs: number;
  ipLimit: number;
  globalLimit: number;
  cleanupIntervalMs: number;
  cleanupPageSize?: number;
  cleanupMaxPages?: number;
}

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

async function bumpStore(
  store: RateStore,
  config: RateLimitConfig,
  dataPrefix: string,
  bucket: string,
  now: number,
): Promise<number | null> {
  const windowId = Math.floor(now / config.windowMs);
  const key = `${dataPrefix}${windowId}/${await hashBucket(bucket)}`;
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

async function cleanupRateLimits(
  store: RateStore,
  config: RateLimitConfig,
  dataPrefix: string,
  cleanupKey: string,
  now: number,
): Promise<void> {
  const windowId = Math.floor(now / config.windowMs);
  const pageSize = config.cleanupPageSize ?? 500;
  const maxPages = config.cleanupMaxPages ?? 10;
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await store.list({
      prefix: config.keyPrefix,
      limit: pageSize,
      ...(cursor ? { cursor } : {}),
    });
    const stale: string[] = [];
    for (const object of page.objects ?? []) {
      if (!object || typeof object.key !== 'string' || object.key === cleanupKey) continue;
      const relative = object.key.startsWith(dataPrefix) ? object.key.slice(dataPrefix.length) : '';
      const match = DATA_KEY_PATTERN.exec(relative);
      if (!match || Number(match[1]) < windowId) stale.push(object.key);
    }
    if (stale.length > 0) await store.delete(stale);
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
}

async function maybeCleanup(
  store: RateStore,
  config: RateLimitConfig,
  dataPrefix: string,
  cleanupKey: string,
  now: number,
): Promise<void> {
  try {
    const marker = await store.get(cleanupKey);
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
    await cleanupRateLimits(store, config, dataPrefix, cleanupKey, now);
    await store.put(cleanupKey, JSON.stringify({ nextCleanupAt: now + config.cleanupIntervalMs }));
  } catch {
    // Cleanup is best effort and must not block the rate-limit check.
  }
}

/** Limits requests per caller and across the whole deployment. */
export async function allowRateLimitedRequest(
  req: NextRequest,
  config: RateLimitConfig,
): Promise<boolean> {
  const now = Date.now();
  const store = await getRateStore();
  if (!store) return false;
  const dataPrefix = `${config.keyPrefix}${config.dataVersion}/`;
  const cleanupKey = `${config.keyPrefix}cleanup`;
  await maybeCleanup(store, config, dataPrefix, cleanupKey, now);
  const ip = (req.headers.get('cf-connecting-ip') || 'unknown').slice(0, 80);
  try {
    const ipCount = await bumpStore(store, config, dataPrefix, `ip:${ip}`, now);
    if (ipCount === null || ipCount > config.ipLimit) return false;
    const globalCount = await bumpStore(store, config, dataPrefix, 'global', now);
    if (globalCount === null) return false;
    return globalCount <= config.globalLimit;
  } catch {
    return false;
  }
}
