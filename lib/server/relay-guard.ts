import type { NextRequest } from 'next/server';
import { allowRateLimitedRequest, type RateLimitConfig } from './rate-limit';

const LIVE_GRANT_LIMIT: RateLimitConfig = {
  keyPrefix: 'clutch-live-grant-limits/',
  dataVersion: 'v1',
  windowMs: 10 * 60_000,
  ipLimit: 30,
  globalLimit: 300,
  cleanupIntervalMs: 10 * 60_000,
  cleanupPageSize: 500,
  cleanupMaxPages: 4,
};

/** Limits how often one caller can mint signed live relay links. */
export function allowLiveGrantRequest(req: NextRequest): Promise<boolean> {
  return allowRateLimitedRequest(req, LIVE_GRANT_LIMIT);
}
