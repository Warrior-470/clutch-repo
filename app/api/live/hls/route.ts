import { NextRequest } from 'next/server';
import { TWITCH_USER_AGENT } from '@/lib/server/twitch';
import {
  isLocalRelayRequest,
  relayOptionsResponse,
  withRelayCors,
} from '@/lib/server/request';
import {
  createRelayPath,
  isHostInRelayScope,
  normalizeRelayRange,
  verifyRelayLink,
} from '@/lib/server/relay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 40 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_BATCH_LINKS = 16;
const MAX_BATCH_BYTES = 48 * 1024 * 1024;
const MAX_PULL_HAVE_KEYS = 256;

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
const BYTERANGE_ATTRIBUTE = /\bBYTERANGE\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/i;

interface ByteRange {
  start: number;
  end: number;
}

function parseByteRange(raw: string, fallbackStart: number): ByteRange | null {
  const match = /^(\d+)(?:@(\d+))?$/.exec(raw.trim());
  if (!match) return null;
  const length = Number(match[1]);
  const start = match[2] === undefined ? fallbackStart : Number(match[2]);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_SEGMENT_BYTES) return null;
  if (!Number.isSafeInteger(start) || start < 0) return null;
  const end = start + length - 1;
  if (!Number.isSafeInteger(end)) return null;
  return { start, end };
}

function byteRangeText(range: ByteRange): string {
  return `${range.start}-${range.end}`;
}

function rangeSizeAllowed(range: string): boolean {
  const [start, end] = range.split('-').map(Number);
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end >= start &&
    end - start + 1 <= MAX_SEGMENT_BYTES
  );
}

async function proxied(
  value: string,
  baseUrl: string,
  scope: string,
  range = '',
): Promise<string | null> {
  if (!value) return null;
  try {
    const url = new URL(value, baseUrl);
    if (!isAllowedStreamUrl(url) || !isHostInRelayScope(url.hostname, scope)) return null;
    return await createRelayPath(url.toString(), scope, undefined, range);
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
  let pendingRange: string | null = null;
  const lastMediaEnd = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = trimmed.slice('#EXT-X-BYTERANGE:'.length).trim();
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      let cursor = 0;
      let rebuilt = '';
      let keep = true;
      const mapRangeMatch = trimmed.startsWith('#EXT-X-MAP:')
        ? BYTERANGE_ATTRIBUTE.exec(line)
        : null;
      const mapRangeSpec = mapRangeMatch?.[1] ?? mapRangeMatch?.[2] ?? mapRangeMatch?.[3] ?? '';
      for (const match of line.matchAll(URI_ATTRIBUTE)) {
        const index = match.index ?? 0;
        const value = match[1] ?? match[2] ?? match[3] ?? '';
        let range = '';
        if (mapRangeSpec) {
          const parsed = parseByteRange(mapRangeSpec, 0);
          if (!parsed) {
            keep = false;
            break;
          }
          range = byteRangeText(parsed);
        }
        const path = await proxied(value, baseUrl, scope, range);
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
      let range = '';
      if (pendingRange !== null) {
        const spec = pendingRange;
        pendingRange = null;
        let absolute: URL;
        try {
          absolute = new URL(trimmed, baseUrl);
        } catch {
          continue;
        }
        const parsed = parseByteRange(spec, lastMediaEnd.get(absolute.href) ?? 0);
        if (!parsed) continue;
        lastMediaEnd.set(absolute.href, parsed.end + 1);
        range = byteRangeText(parsed);
      }
      const path = await proxied(trimmed, baseUrl, scope, range);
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
  range = '',
): Promise<{ response: Response; url: URL } | Response> {
  let current = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const twitch = /(^|\.)(ttvnw\.net|twitch\.tv)$/i.test(current.hostname);
    const headers: Record<string, string> = {
      'User-Agent': TWITCH_USER_AGENT,
      Accept: '*/*',
    };
    if (range) headers.Range = `bytes=${range}`;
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

/** Fetches HLS playlists and media segments through the signed live relay. */
async function handleGet(req: NextRequest) {
  if (!isLocalRelayRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  const params = req.nextUrl.searchParams;
  const raw = params.get('url') || '';
  const rawRange = params.get('range') || '';
  const range = rawRange ? (normalizeRelayRange(rawRange) ?? '') : '';
  if (rawRange && !range) return jsonError('Invalid stream byte range.', 400);
  if (range && !rangeSizeAllowed(range)) {
    return jsonError('This stream range is too large.', 413);
  }
  const scope = await verifyRelayLink({
    url: raw,
    expires: params.get('expires') || '',
    scope: params.get('scope') || '',
    sig: params.get('sig') || '',
    range,
  });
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

  const fetched = await fetchUpstream(target, scope, range);
  if (fetched instanceof Response) return fetched;
  const { response: upstream, url: finalUrl } = fetched;
  if (!upstream.ok) {
    void upstream.body?.cancel().catch(() => {});
    return jsonError(`The live stream returned status ${upstream.status}.`, 502);
  }
  if (range && upstream.status !== 206) {
    void upstream.body?.cancel().catch(() => {});
    return jsonError('The live stream did not honor the byte range.', 502);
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
        // Repeat init and media files are immutable for a shared link and can stay in the browser.
        'Cache-Control': 'private, max-age=3600, immutable',
      },
    });
  } catch {
    return jsonError('Could not read the live stream.', 502);
  }
}

interface RelayTarget {
  target: URL;
  scope: string;
  range: string;
}

async function parseRelayTarget(rawLink: string): Promise<RelayTarget | Response> {
  if (typeof rawLink !== 'string' || rawLink.length > 16_384) {
    return jsonError('Invalid live segment link.', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawLink, 'http://clutch.local');
  } catch {
    return jsonError('Invalid live segment link.', 400);
  }
  if (parsed.origin !== 'http://clutch.local' || parsed.pathname !== '/api/live/hls') {
    return jsonError('Invalid live segment link.', 400);
  }
  const params = parsed.searchParams;
  const raw = params.get('url') || '';
  const rawRange = params.get('range') || '';
  const range = rawRange ? (normalizeRelayRange(rawRange) ?? '') : '';
  if (rawRange && !range) return jsonError('Invalid live segment link.', 400);
  if (range && !rangeSizeAllowed(range)) {
    return jsonError('This live stream range is too large.', 413);
  }
  const scope = await verifyRelayLink({
    url: raw,
    expires: params.get('expires') || '',
    scope: params.get('scope') || '',
    sig: params.get('sig') || '',
    range,
  });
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
  return { target, scope, range };
}

async function fetchBatchSegment(target: RelayTarget): Promise<Uint8Array | null> {
  try {
    const fetched = await fetchUpstream(target.target, target.scope, target.range);
    if (fetched instanceof Response) {
      void fetched.body?.cancel().catch(() => {});
      return null;
    }
    const { response: upstream, url: finalUrl } = fetched;
    if (!upstream.ok || (target.range && upstream.status !== 206)) {
      void upstream.body?.cancel().catch(() => {});
      return null;
    }
    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('mpegurl') || finalUrl.pathname.toLowerCase().endsWith('.m3u8')) {
      void upstream.body?.cancel().catch(() => {});
      return null;
    }
    const body = await readLimited(upstream, MAX_SEGMENT_BYTES);
    if (!body) return null;
    // Never send an unrewritten playlist back to the browser.
    const head = new TextDecoder().decode(body.subarray(0, 16));
    if (head.includes('#EXTM3U')) return null;
    return body;
  } catch {
    return null;
  }
}

async function parseRelayTargets(links: string[]): Promise<RelayTarget[] | Response> {
  const targets: RelayTarget[] = [];
  for (const link of links) {
    const checked = await parseRelayTarget(link);
    if (checked instanceof Response) return checked;
    targets.push(checked);
  }
  return targets;
}

async function fetchRelayTargets(targets: RelayTarget[]): Promise<Array<Uint8Array | null>> {
  const results = new Array<Uint8Array | null>(targets.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const index = cursor;
      cursor += 1;
      const item = targets[index];
      results[index] = await fetchBatchSegment(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()));
  return results;
}

/** Packs each result as [failed byte][uint32 length][data]. */
function encodeFrames(results: Array<Uint8Array | null>): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const result of results) total += 5 + (result?.byteLength ?? 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const result of results) {
    out[offset] = result ? 0 : 1;
    offset += 1;
    const length = result ? result.byteLength : 0;
    view.setUint32(offset, length, false);
    offset += 4;
    if (result) {
      out.set(result, offset);
      offset += result.byteLength;
    }
  }
  return out;
}

async function fetchPlaylistDocument(
  target: URL,
  scope: string,
): Promise<{ text: string; url: URL } | Response> {
  const fetched = await fetchUpstream(target, scope);
  if (fetched instanceof Response) return fetched;
  const { response: upstream, url: finalUrl } = fetched;
  if (!upstream.ok) {
    void upstream.body?.cancel().catch(() => {});
    return jsonError(`The live stream returned status ${upstream.status}.`, 502);
  }
  try {
    const body = await readLimited(upstream, MAX_PLAYLIST_BYTES);
    if (!body) return jsonError('This stream playlist is too large.', 413);
    const text = new TextDecoder().decode(body);
    if (!text.trimStart().startsWith('#EXTM3U')) {
      return jsonError('This link is not an HLS playlist.', 422);
    }
    return { text, url: finalUrl };
  } catch {
    return jsonError('Could not read the live stream playlist.', 502);
  }
}

/** Picks the 720p variant, matching the hosted browser player. */
function pickVariantLink(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const variants: Array<{ url: string; bandwidth: number; height: number }> = [];
  let pending: { bandwidth: number; height: number } | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
      const bandwidth = Number(/BANDWIDTH=(\d+)/i.exec(trimmed)?.[1] ?? 0);
      const height = Number(/RESOLUTION=\d+x(\d+)/i.exec(trimmed)?.[1] ?? 0);
      pending = {
        bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
        height: Number.isFinite(height) ? height : 0,
      };
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (pending) {
      variants.push({ url: trimmed, ...pending });
      pending = null;
    }
  }
  if (variants.length === 0) return null;
  const withHeight = variants.filter((variant) => variant.height > 0);
  if (withHeight.length > 0) {
    return [...withHeight].sort((a, b) => {
      const da = Math.abs(a.height - 720);
      const db = Math.abs(b.height - 720);
      if (da !== db) return da - db;
      return a.bandwidth - b.bandwidth;
    })[0].url;
  }
  return [...variants].sort((a, b) => a.bandwidth - b.bandwidth)[0].url;
}

function mediaPlaylistLinks(text: string): { entries: string[]; mapUrl: string | null } {
  const entries: string[] = [];
  let mapUrl: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXT-X-MAP:')) {
      const uri = /URI="([^"]+)"/.exec(trimmed)?.[1];
      if (uri) mapUrl = uri;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    entries.push(trimmed);
  }
  return { entries, mapUrl };
}

/** Uses the same stable media key as the browser, based on the upstream path. */
function stableKeyForRelayLink(link: string): string | null {
  try {
    const parsed = new URL(link, 'http://clutch.local');
    if (parsed.pathname !== '/api/live/hls') return null;
    const raw = parsed.searchParams.get('url');
    if (!raw) return null;
    const upstream = new URL(raw);
    const range = parsed.searchParams.get('range') || '';
    return `${upstream.origin}${upstream.pathname}${range ? `#range=${range}` : ''}`;
  } catch {
    return null;
  }
}

/**
 * Fetches a signed playlist and its newest missing pieces in one request.
 * The response starts with a JSON header, then one frame per returned piece.
 */
async function handlePull(body: Record<string, unknown>): Promise<Response> {
  const playlistInput = body.playlist;
  if (typeof playlistInput !== 'string' || !playlistInput) {
    return jsonError('Invalid live stream request.', 400);
  }
  const initial = await parseRelayTarget(playlistInput);
  if (initial instanceof Response) return initial;

  const haveRaw = body.have === undefined ? [] : body.have;
  if (
    !Array.isArray(haveRaw) ||
    haveRaw.length > MAX_PULL_HAVE_KEYS ||
    haveRaw.some((key) => typeof key !== 'string' || key.length === 0 || key.length > 2048)
  ) {
    return jsonError('Invalid live stream request.', 400);
  }
  const have = new Set(haveRaw as string[]);
  const rawLimit = body.limit === undefined ? 8 : body.limit;
  if (
    typeof rawLimit !== 'number' ||
    !Number.isInteger(rawLimit) ||
    rawLimit < 1 ||
    rawLimit > MAX_BATCH_LINKS
  ) {
    return jsonError('Invalid live stream request.', 400);
  }

  const playlistPath = new URL(playlistInput, 'http://clutch.local');
  let mediaLink = `${playlistPath.pathname}${playlistPath.search}`;
  const scope = initial.scope;
  let doc = await fetchPlaylistDocument(initial.target, scope);
  if (doc instanceof Response) return doc;
  let rewritten = await rewritePlaylist(doc.text, doc.url.toString(), scope);
  if (rewritten === null) return jsonError('This stream playlist has no allowed links.', 422);

  if (rewritten.includes('#EXT-X-STREAM-INF:')) {
    const variantLink = pickVariantLink(rewritten);
    if (!variantLink) return jsonError('This live stream has no playable video.', 422);
    const variant = await parseRelayTarget(variantLink);
    if (variant instanceof Response) return variant;
    const mediaDoc = await fetchPlaylistDocument(variant.target, variant.scope);
    if (mediaDoc instanceof Response) return mediaDoc;
    const mediaRewritten = await rewritePlaylist(mediaDoc.text, mediaDoc.url.toString(), variant.scope);
    if (mediaRewritten === null) return jsonError('This stream playlist has no allowed links.', 422);
    if (mediaRewritten.includes('#EXT-X-STREAM-INF:')) {
      return jsonError('This live stream has no playable video.', 422);
    }
    rewritten = mediaRewritten;
    mediaLink = variantLink;
  }

  const { entries, mapUrl } = mediaPlaylistLinks(rewritten);
  const targets: Array<{ link: string; key: string }> = [];
  const seen = new Set<string>();
  const addMissing = (link: string): boolean => {
    const key = stableKeyForRelayLink(link);
    if (!key || seen.has(key) || have.has(key)) return false;
    seen.add(key);
    targets.push({ link, key });
    return true;
  };
  if (mapUrl) addMissing(mapUrl);
  let mediaAdded = 0;
  for (let i = entries.length - 1; i >= 0 && mediaAdded < rawLimit; i -= 1) {
    if (addMissing(entries[i])) mediaAdded += 1;
  }

  const relayTargets = await parseRelayTargets(targets.map((item) => item.link));
  if (relayTargets instanceof Response) return relayTargets;
  const results = await fetchRelayTargets(relayTargets);
  const frames = encodeFrames(results);
  if (frames.byteLength > MAX_BATCH_BYTES) {
    return jsonError('This live stream response is too large.', 413);
  }

  const headerBytes = new TextEncoder().encode(
    JSON.stringify({
      playlistUrl: mediaLink,
      playlist: rewritten,
      keys: targets.map((item) => item.key),
    }),
  );
  const out = new Uint8Array(8 + headerBytes.byteLength + frames.byteLength);
  const view = new DataView(out.buffer);
  out.set([0x43, 0x4c, 0x42, 0x32], 0);
  view.setUint32(4, headerBytes.byteLength, false);
  out.set(headerBytes, 8);
  out.set(frames, 8 + headerBytes.byteLength);
  return new Response(out.buffer, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
    },
  });
}

/** Fetches several signed segments, or a playlist and its new segments, in one request. */
async function handlePost(req: NextRequest): Promise<Response> {
  if (!isLocalRelayRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid live segment request.', 400);
  }
  if (!body || typeof body !== 'object') {
    return jsonError('Invalid live segment request.', 400);
  }
  const payload = body as Record<string, unknown>;
  if (typeof payload.playlist === 'string') {
    return handlePull(payload);
  }
  const links = payload.links;
  if (
    !Array.isArray(links) ||
    links.length === 0 ||
    links.length > MAX_BATCH_LINKS ||
    links.some((link) => typeof link !== 'string')
  ) {
    return jsonError('Invalid live segment request.', 400);
  }
  const targets = await parseRelayTargets(links as string[]);
  if (targets instanceof Response) return targets;
  return streamSegmentFrames(targets);
}

/**
 * Streams segment frames as they arrive. Holding a whole batch in memory
 * made the Worker fail on large VOD chunks, so keep only two fetches in
 * flight and send each frame at once.
 */
function streamSegmentFrames(targets: RelayTarget[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const header = new Uint8Array(8);
      header.set([0x43, 0x4c, 0x42, 0x31], 0);
      new DataView(header.buffer).setUint32(4, targets.length, false);
      controller.enqueue(header);
      const pending = new Map<number, Promise<Uint8Array | null>>();
      const startFetch = (index: number) => {
        if (index < targets.length && !pending.has(index)) {
          pending.set(index, fetchBatchSegment(targets[index]));
        }
      };
      try {
        for (let i = 0; i < targets.length; i += 1) {
          startFetch(i);
          startFetch(i + 1);
          const body = await pending.get(i);
          pending.delete(i);
          const frameHeader = new Uint8Array(5);
          frameHeader[0] = body ? 0 : 1;
          new DataView(frameHeader.buffer).setUint32(1, body ? body.byteLength : 0, false);
          controller.enqueue(frameHeader);
          if (body) controller.enqueue(body);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
    },
  });
}

export async function GET(req: NextRequest) {
  return withRelayCors(req, await handleGet(req));
}

export async function POST(req: NextRequest) {
  return withRelayCors(req, await handlePost(req));
}

export function OPTIONS(req: NextRequest) {
  return relayOptionsResponse(req);
}
