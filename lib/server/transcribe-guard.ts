import type { NextRequest } from 'next/server';
import { allowRateLimitedRequest, type RateLimitConfig } from './rate-limit';

const TRANSCRIBE_LIMIT: RateLimitConfig = {
  keyPrefix: 'clutch-transcribe-limits/',
  dataVersion: 'v2',
  windowMs: 60_000,
  ipLimit: 10,
  globalLimit: 40,
  cleanupIntervalMs: 10 * 60_000,
  cleanupPageSize: 500,
  cleanupMaxPages: 10,
};

/** Limits Deepgram calls per caller and across the whole preview. */
export function allowTranscribeRequest(req: NextRequest): Promise<boolean> {
  return allowRateLimitedRequest(req, TRANSCRIBE_LIMIT);
}
