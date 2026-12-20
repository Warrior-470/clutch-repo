import type { NextRequest } from 'next/server';
import { isWorkersRuntime } from './runtime';

const DEFAULT_RELAY_ORIGINS = ['https://clutch-9s2bbi-preview.freebuff.site'];

function firstHeaderValue(value: string | null): string {
  return (value ?? '').split(',')[0].trim();
}

/**
 * Checks an origin or referer header against this request's site.
 * `next start -H 0.0.0.0` reports nextUrl.origin as http://0.0.0.0:port,
 * and local preview proxies may rewrite Host, so also compare the Host header.
 */
function matchesSite(req: NextRequest, value: string): boolean {
  let actual: URL;
  try {
    actual = new URL(value);
  } catch {
    return false;
  }
  if (actual.origin === req.nextUrl.origin) return true;
  const host = firstHeaderValue(req.headers.get('x-forwarded-host')) || firstHeaderValue(req.headers.get('host'));
  // Reverse proxies may terminate TLS before this server, so compare the host only.
  return Boolean(host) && actual.host.toLowerCase() === host.toLowerCase();
}

/** True when the request comes from a page on this same site. */
export function isSameOriginRequest(req: NextRequest): boolean {
  // Browsers set this header themselves and page scripts cannot change it.
  const site = req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';
  const origin = req.headers.get('origin');
  if (origin) return matchesSite(req, origin);
  const referer = req.headers.get('referer');
  return referer ? matchesSite(req, referer) : false;
}

function relayOrigins(): Set<string> {
  const configured = (process.env.CLUTCH_RELAY_ORIGINS || '')
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set([...DEFAULT_RELAY_ORIGINS, ...configured]);
}

function allowedLocalRelayOrigin(req: NextRequest, origin: string): boolean {
  if (matchesSite(req, origin)) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }
  return relayOrigins().has(parsed.origin);
}

/** True for same-site relay calls, or a same-computer page allowed to use the local Node relay. */
export function isLocalRelayRequest(req: NextRequest): boolean {
  if (isWorkersRuntime()) return isSameOriginRequest(req);
  if (isSameOriginRequest(req)) return true;
  const origin = req.headers.get('origin');
  return Boolean(origin && allowedLocalRelayOrigin(req, origin));
}

/** CORS headers for an allowed cross-origin call to the local Node relay. */
export function relayCorsHeaders(req: NextRequest): Record<string, string> {
  if (isWorkersRuntime()) return {};
  const origin = req.headers.get('origin');
  if (!origin || !allowedLocalRelayOrigin(req, origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

/** Adds local relay CORS headers to a response. Workers responses are unchanged. */
export function withRelayCors(req: NextRequest, response: Response): Response {
  const headers = relayCorsHeaders(req);
  if (Object.keys(headers).length === 0) return response;
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

export function relayOptionsResponse(req: NextRequest): Response {
  const headers = relayCorsHeaders(req);
  if (req.headers.get('origin') && !headers['Access-Control-Allow-Origin']) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, { status: 204, headers });
}
