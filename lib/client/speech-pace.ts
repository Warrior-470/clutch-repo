'use client';

import type { WordTimestamp } from '@/lib/types';

/**
 * Paces speech-to-text requests so a 4-hour VOD stays under the preview's
 * per-caller limit (10 requests per minute). Retries a 429 after the wait the
 * server asks for, and retries temporary 502/503/504 replies with backoff, so a
 * long VOD does not lose captions partway through.
 */
const SPEECH_MIN_INTERVAL_MS = 6500;
export const SPEECH_MAX_ATTEMPTS = 6;
const SPEECH_RETRY_AFTER_MS = 60_000;
const SPEECH_MAX_WAIT_MS = 120_000;
const SPEECH_TIMEOUT_MS = 240_000;
const SPEECH_TEMPORARY_RETRY_MS = 2_000;
const SPEECH_TEMPORARY_MAX_WAIT_MS = 30_000;
const SPEECH_TEMPORARY_STATUSES = new Set([502, 503, 504]);

function temporaryRetryMs(attempt: number, response: Response, now: number): number {
  const asked = retryAfterMs(response.headers.get('retry-after'), now);
  if (asked !== null) return asked;
  return Math.min(
    SPEECH_TEMPORARY_RETRY_MS * 2 ** (attempt - 1),
    SPEECH_TEMPORARY_MAX_WAIT_MS,
  );
}

interface SpeechWordsPayload {
  words?: WordTimestamp[];
  configured?: boolean;
  notice?: string;
  error?: string;
}

interface SpeechClientOptions {
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  minIntervalMs?: number;
  maxAttempts?: number;
}

function abortError(): DOMException {
  return new DOMException('The request was cancelled.', 'AbortError');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Reads Retry-After as seconds or as an HTTP date. Returns null when missing. */
export function retryAfterMs(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), SPEECH_MAX_WAIT_MS);
  }
  const at = Date.parse(text);
  if (Number.isFinite(at)) {
    return Math.min(Math.max(0, at - now), SPEECH_MAX_WAIT_MS);
  }
  return null;
}

async function readPayload(response: Response): Promise<SpeechWordsPayload> {
  try {
    return (await response.json()) as SpeechWordsPayload;
  } catch {
    return {};
  }
}

export function createSpeechClient(options: SpeechClientOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const minIntervalMs = options.minIntervalMs ?? SPEECH_MIN_INTERVAL_MS;
  const maxAttempts = options.maxAttempts ?? SPEECH_MAX_ATTEMPTS;
  let lastStart = Number.NEGATIVE_INFINITY;

  async function pace(signal?: AbortSignal): Promise<void> {
    if (!Number.isFinite(lastStart)) return;
    const waitMs = lastStart + minIntervalMs - now();
    if (waitMs > 0) await sleep(waitMs, signal);
  }

  async function transcribe(wav: Uint8Array, signal?: AbortSignal): Promise<SpeechWordsPayload> {
    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted) throw abortError();
      await pace(signal);
      lastStart = now();
      const timeout = AbortSignal.timeout(SPEECH_TIMEOUT_MS);
      const requestSignal = signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, timeout])
        : signal ?? timeout;
      const response = await fetchImpl('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Blob([wav as unknown as BlobPart], { type: 'audio/wav' }),
        signal: requestSignal,
      });
      const payload = await readPayload(response);
      if (response.status === 429) {
        if (attempt >= maxAttempts) {
          throw new Error(
            payload.error || 'Too many transcription requests. Wait a minute and try again.',
          );
        }
        const waitMs =
          retryAfterMs(response.headers.get('retry-after'), now()) ?? SPEECH_RETRY_AFTER_MS;
        await sleep(waitMs, signal);
        continue;
      }
      if (SPEECH_TEMPORARY_STATUSES.has(response.status)) {
        if (attempt >= maxAttempts) {
          throw new Error(payload.error || `Speech-to-text failed (status ${response.status}).`);
        }
        await sleep(temporaryRetryMs(attempt, response, now()), signal);
        continue;
      }
      if (!response.ok) {
        throw new Error(payload.error || `Speech-to-text failed (status ${response.status}).`);
      }
      return payload;
    }
  }

  return { transcribe };
}
