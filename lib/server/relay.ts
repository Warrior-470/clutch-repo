import { isWorkersRuntime } from './runtime';
import { getDeepgramApiKey } from './deepgram';

const encoder = new TextEncoder();
const PAYLOAD_VERSION = 'clutch-live-relay-v1';
const MAX_SCOPE_ENTRIES = 5;
const SCOPE_ENTRY_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Signed relay links last at most this long. Playlist entries get a fresh link on each poll. */
export const RELAY_TTL_MS = 12 * 60 * 60 * 1000;
/** Links share an expiry slot so viewers get the same signed link for the same stream. */
export const RELAY_EXPIRY_BUCKET_MS = 60 * 60 * 1000;
/** Twitch playlists and segments use several subdomains under these hosts. */
export const TWITCH_RELAY_SCOPE = 'ttvnw.net,twitch.tv,jtvnw.net';

const LOCAL_SECRET_KEY = '__clutchLocalRelaySecret';

function localRelaySecret(): string {
  const host = globalThis as unknown as Record<string, string | undefined>;
  if (!host[LOCAL_SECRET_KEY]) host[LOCAL_SECRET_KEY] = crypto.randomUUID();
  return host[LOCAL_SECRET_KEY] as string;
}

function relaySecret(): string | null {
  const custom = process.env.CLUTCH_RELAY_SECRET?.trim();
  if (custom) return custom;
  const fallback = getDeepgramApiKey();
  if (fallback) return fallback;
  // The local Node relay still signs and checks its links when no shared secret is set.
  return isWorkersRuntime() ? null : localRelaySecret();
}

export function isRelayConfigured(): boolean {
  return relaySecret() !== null;
}

let cachedKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function getRelayKey(): Promise<CryptoKey> | null {
  const secret = relaySecret();
  if (!secret) return null;
  if (!cachedKey || cachedKey.secret !== secret) {
    const key = crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    cachedKey = { secret, key };
  }
  return cachedKey.key;
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function signRelay(
  expires: number,
  scope: string,
  targetUrl: string,
  range = '',
): Promise<string | null> {
  const keyPromise = getRelayKey();
  if (!keyPromise) return null;
  try {
    const key = await keyPromise;
    const target = range
      ? `${PAYLOAD_VERSION}\n${expires}\n${scope}\nrange:${range}\n${targetUrl}`
      : `${PAYLOAD_VERSION}\n${expires}\n${scope}\n${targetUrl}`;
    const payload = encoder.encode(target);
    const signature = await crypto.subtle.sign('HMAC', key, payload);
    return toHex(signature);
  } catch {
    return null;
  }
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Normalizes a comma-separated host scope. Each entry allows itself and its subdomains. */
export function normalizeRelayScope(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length > 600) return null;
  const entries = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0 || entries.length > MAX_SCOPE_ENTRIES) return null;
  const unique = [...new Set(entries)];
  if (unique.some((entry) => !SCOPE_ENTRY_PATTERN.test(entry))) return null;
  return unique.join(',');
}

export function relayScopeForUrl(rawUrl: string): string | null {
  try {
    return normalizeRelayScope(new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, ''));
  } catch {
    return null;
  }
}

export function isHostInRelayScope(hostname: string, rawScope: string): boolean {
  const scope = normalizeRelayScope(rawScope);
  if (!scope) return false;
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return scope
    .split(',')
    .some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/** Normalizes an inclusive byte range like "0-719". Returns null when invalid. */
export function normalizeRelayRange(raw: unknown): string | null {
  if (typeof raw !== 'string' || !/^\d{1,15}-\d{1,15}$/.test(raw)) return null;
  const [start, end] = raw.split('-').map(Number);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start < 0 || end < start) return null;
  return `${start}-${end}`;
}

/** Creates a signed proxy path for one exact stream URL and optional byte range. */
export async function createRelayPath(
  targetUrl: string,
  rawScope: string,
  ttlMs = RELAY_TTL_MS,
  rawRange = '',
): Promise<string | null> {
  const scope = normalizeRelayScope(rawScope);
  if (!scope) return null;
  const range = rawRange ? (normalizeRelayRange(rawRange) ?? '') : '';
  if (rawRange && !range) return null;
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return null;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
  const normalizedUrl = target.toString();
  if (!isHostInRelayScope(target.hostname, scope)) return null;
  const safeTtl =
    Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, RELAY_TTL_MS) : RELAY_TTL_MS;
  const now = Date.now();
  const bucketed = Math.floor((now + safeTtl) / RELAY_EXPIRY_BUCKET_MS) * RELAY_EXPIRY_BUCKET_MS;
  // Fall back to a normal expiry when a very short custom TTL crosses the bucket edge.
  const expires = bucketed > now ? bucketed : now + safeTtl;
  const sig = await signRelay(expires, scope, normalizedUrl, range);
  if (!sig) return null;
  const rangeQuery = range ? `&range=${range}` : '';
  return `/api/live/hls?url=${encodeURIComponent(normalizedUrl)}&expires=${expires}&scope=${encodeURIComponent(scope)}${rangeQuery}&sig=${sig}`;
}

export interface RelayLinkParams {
  url: string;
  expires: string;
  scope: string;
  sig: string;
  range?: string;
}

/**
 * Checks the HMAC, expiry, and scope shape of a relay link.
 * Returns the normalized scope, or null when the link is not valid.
 * Host matching is separate.
 */
export async function verifyRelayLink(
  params: RelayLinkParams,
  now = Date.now(),
): Promise<string | null> {
  const expires = Number(params.expires);
  if (
    !Number.isInteger(expires) ||
    expires <= now ||
    expires > now + RELAY_TTL_MS + 60_000
  ) {
    return null;
  }
  const scope = normalizeRelayScope(params.scope);
  if (!scope || !/^[0-9a-f]{64}$/i.test(params.sig)) return null;
  let range = '';
  if (params.range) {
    const normalized = normalizeRelayRange(params.range);
    if (!normalized) return null;
    range = normalized;
  }
  const expected = await signRelay(expires, scope, params.url, range);
  if (!expected) return null;
  return timingSafeEqualHex(expected, params.sig.toLowerCase()) ? scope : null;
}
