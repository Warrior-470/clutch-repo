import { NextRequest } from 'next/server';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { TWITCH_USER_AGENT } from '@/lib/server/twitch';
import { isSameOriginRequest } from '@/lib/server/request';
import {
  createRelayPath,
  isHostInRelayScope,
  normalizeRelayScope,
  verifyRelayLink,
} from '@/lib/server/relay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 40 * 1024 * 1024;
const MAX_REDIRECTS = 4;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  // Block IPv6 literals, including loopback, unique-local, link-local and mapped forms.
  if (host.includes(':')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  return false;
}

function isAllowedStreamUrl(url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') && !isPrivateHost(url.hostname)
  );
}

const URI_ATTRIBUTE = /\buri\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,"']*))/gi;

async function proxied(value: string, baseUrl: string, scope: string): Promise<string | null> {
  if (!value) return null;
  try {
    const url = new URL(value, baseUrl);
    if (!isAllowedStreamUrl(url) || !isHostInRelayScope(url.hostname, scope)) return null;
    return await createRelayPath(url.toString(), scope);
  } catch {
    return null;
  }
}

async function rewritePlaylist(
  text: string,
  baseUrl: string,
  scope: string,
): Promise<string | null> {
  const out: string[] = [];
  let entries = 0;
  let kept = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      let cursor = 0;
      let rebuilt = '';
      let keep = true;
      for (const match of line.matchAll(URI_ATTRIBUTE)) {
        const index = match.index ?? 0;
        const value = match[1] ?? match[2] ?? match[3] ?? '';
        const path = await proxied(value, baseUrl, scope);
        if (!path) {
          keep = false;
          break;
        }
        rebuilt += line.slice(cursor, index) + `URI="${path}"`;
        cursor = index + match[0].length;
      }
      // Drop the whole tag if any of its URIs is not allowed or does not parse.
      if (keep) out.push(rebuilt + line.slice(cursor));
    } else {
      entries += 1;
      const path = await proxied(trimmed, baseUrl, scope);
      if (path) {
        kept += 1;
        out.push(path);
      }
    }
  }
  // Drop the playlist when every entry was rejected.
  if (entries > 0 && kept === 0) return null;
  return out.join('\n');
}

async function fetchUpstream(
  start: URL,
  scope: string,
): Promise<{ response: Response; url: URL } | Response> {
  let current = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const twitch = /(^|\.)(ttvnw\.net|twitch\.tv)$/i.test(current.hostname);
    const headers: Record<string, string> = {
      'User-Agent': TWITCH_USER_AGENT,
      Accept: '*/*',
    };
    if (twitch) {
      headers.Referer = 'https://player.twitch.tv/';
      headers.Origin = 'https://player.twitch.tv';
    }
    let response: Response;
    try {
      response = await fetch(current.toString(), {
        headers,
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      return jsonError('Could not reach the live stream.', 504);
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get('location');
      void response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        return jsonError('The live stream redirected too many times.', 502);
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return jsonError('The live stream redirected to an invalid address.', 502);
      }
      if (!isAllowedStreamUrl(next)) {
        return jsonError(
          next.protocol === 'http:' || next.protocol === 'https:'
            ? 'This stream address is not allowed.'
            : 'Only http(s) HLS links are supported in the hosted preview.',
          next.protocol === 'http:' || next.protocol === 'https:' ? 403 : 422,
        );
      }
      if (!isHostInRelayScope(next.hostname, scope)) {
        return jsonError('This stream address is not allowed.', 403);
      }
      current = next;
      continue;
    }
    return { response, url: current };
  }
  return jsonError('The live stream redirected too many times.', 502);
}

async function readLimited(
  response: Response,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Fetches HLS playlists and media segments for a started session in the hosted preview. */
export async function GET(req: NextRequest) {
  if (!isWorkersRuntime()) {
    return jsonError('Live capture is handled by FFmpeg on this server.', 404);
  }
  if (!isSameOriginRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  const params = req.nextUrl.searchParams;
  const raw = params.get('url') || '';
  const scopeRaw = params.get('scope') || '';
  const expires = params.get('expires') || '';
  const sig = params.get('sig') || '';
  const verified = await verifyRelayLink({ url: raw, expires, scope: scopeRaw, sig });
  if (!verified) {
    return jsonError('This live stream link is missing, changed, or expired.', 403);
  }
  const scope = normalizeRelayScope(scopeRaw);
  if (!scope) {
    return jsonError('This live stream link is missing, changed, or expired.', 403);
  }
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return jsonError('Invalid stream URL.', 400);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return jsonError('Only http(s) HLS links are supported in the hosted preview.', 422);
  }
  if (isPrivateHost(target.hostname) || !isHostInRelayScope(target.hostname, scope)) {
    return jsonError('This stream address is not allowed.', 403);
  }

  const fetched = await fetchUpstream(target, scope);
  if (fetched instanceof Response) return fetched;
  const { response: upstream, url: finalUrl } = fetched;
  if (!upstream.ok) {
    void upstream.body?.cancel().catch(() => {});
    return jsonError(`The live stream returned status ${upstream.status}.`, 502);
  }

  const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
  const looksPlaylist =
    contentType.includes('mpegurl') || finalUrl.pathname.toLowerCase().endsWith('.m3u8');
  try {
    const body = await readLimited(
      upstream,
      looksPlaylist ? MAX_PLAYLIST_BYTES : MAX_SEGMENT_BYTES,
    );
    if (!body) return jsonError('This stream response is too large.', 413);
    // Some servers omit the HLS content type, so check the first line here too.
    const head = new TextDecoder().decode(body.subarray(0, 16));
    if (looksPlaylist || head.includes('#EXTM3U')) {
      const text = new TextDecoder().decode(body);
      if (!text.trimStart().startsWith('#EXTM3U')) {
        return jsonError('This link is not an HLS playlist.', 422);
      }
      const rewritten = await rewritePlaylist(text, finalUrl.toString(), scope);
      if (rewritten === null) {
        return jsonError('This stream playlist has no allowed links.', 422);
      }
      return new Response(rewritten, {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store',
        },
      });
    }
    return new Response(body.buffer, {
      status: 200,
      headers: {
        'Content-Type': contentType || 'video/mp2t',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return jsonError('Could not read the live stream.', 502);
  }
}
