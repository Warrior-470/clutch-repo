import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { TWITCH_USER_AGENT } from './twitch';

/**
 * The bundled FFmpeg builds crash when they open HTTPS streams directly.
 * This tiny loopback-only proxy fetches Twitch HLS over Node's HTTPS client
 * and rewrites playlists so FFmpeg only talks plain HTTP to 127.0.0.1.
 */

const PROXY_KEY = '__clutchTwitchProxy';
const UPSTREAM_TIMEOUT_MS = 20_000;
const ALLOWED_HOST_SUFFIXES = ['ttvnw.net', 'twitch.tv', 'live-video.net', 'twitchcdn.net'];

interface Variant {
  url: string;
  bandwidth: number;
  width: number;
  height: number;
  codecs?: string;
}

function allowedUpstream(raw: string | null): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.toLowerCase();
    if (!ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function upstreamHeaders(): Record<string, string> {
  return {
    'User-Agent': TWITCH_USER_AGENT,
    Referer: 'https://player.twitch.tv/',
    Origin: 'https://player.twitch.tv',
  };
}

function parseMaster(text: string, base: URL): Variant[] {
  const lines = text.split(/\r?\n/);
  const variants: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(attrs)?.[1] ?? 0);
    const resolution = /RESOLUTION=(\d+)x(\d+)/.exec(attrs);
    const codecs = /CODECS="([^"]+)"/.exec(attrs)?.[1];
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
    const uri = lines[j]?.trim();
    if (!uri || uri.startsWith('#')) continue;
    try {
      variants.push({
        url: new URL(uri, base).toString(),
        bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
        width: resolution ? Number(resolution[1]) : 0,
        height: resolution ? Number(resolution[2]) : 0,
        codecs,
      });
    } catch {
      // Skip a variant with an unreadable URL.
    }
  }
  return variants;
}

/** Picks the best variant at 720p or lower to keep ingest light. */
function pickVariant(variants: Variant[]): Variant | null {
  if (variants.length === 0) return null;
  const withVideo = variants.filter((variant) => variant.height > 0);
  const capped = withVideo.filter((variant) => variant.height <= 720);
  if (capped.length > 0) {
    return [...capped].sort((a, b) => a.bandwidth - b.bandwidth)[capped.length - 1];
  }
  const pool = withVideo.length > 0 ? withVideo : variants;
  return [...pool].sort((a, b) => a.bandwidth - b.bandwidth)[0];
}

function proxyUrl(base: string, kind: 'media' | 'seg', upstream: string): string {
  return `${base}/${kind}?url=${encodeURIComponent(upstream)}`;
}

function rewriteMediaPlaylist(text: string, playlistUrl: URL, base: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      out.push('');
      continue;
    }
    if (line.startsWith('#')) {
      // Rewrite URI="..." attributes (keys, init maps, alternate media).
      const kind = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF)/i.test(line) ? 'media' : 'seg';
      out.push(
        rawLine.replace(/URI="([^"]+)"/g, (match, uri: string) => {
          try {
            const resolved = new URL(uri, playlistUrl);
            if (!allowedUpstream(resolved.toString())) return match;
            return `URI="${proxyUrl(base, kind, resolved.toString())}"`;
          } catch {
            return match;
          }
        }),
      );
      continue;
    }
    try {
      const resolved = new URL(line, playlistUrl);
      if (allowedUpstream(resolved.toString())) {
        out.push(proxyUrl(base, 'seg', resolved.toString()));
      } else {
        out.push(line);
      }
    } catch {
      out.push(line);
    }
  }
  return out.join('\n');
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  port: number,
): Promise<void> {
  const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  const prefix = `/p/${token}/`;
  if (!requestUrl.pathname.startsWith(prefix)) {
    res.writeHead(404).end();
    return;
  }
  const kind = requestUrl.pathname.slice(prefix.length);
  const upstream = allowedUpstream(requestUrl.searchParams.get('url'));
  if (!upstream || (kind !== 'master' && kind !== 'media' && kind !== 'seg')) {
    res.writeHead(400).end();
    return;
  }

  const base = `http://127.0.0.1:${port}/p/${token}`;
  const controller = new AbortController();
  req.on('close', () => controller.abort());
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const response = await fetch(upstream, {
      headers: upstreamHeaders(),
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      res.writeHead(502).end();
      return;
    }

    if (kind === 'master') {
      const text = await response.text();
      const chosen = pickVariant(parseMaster(text, upstream));
      if (!chosen) {
        res.writeHead(502).end();
        return;
      }
      const resolution = chosen.width > 0 && chosen.height > 0 ? `,RESOLUTION=${chosen.width}x${chosen.height}` : '';
      const codecs = chosen.codecs ? `,CODECS="${chosen.codecs}"` : '';
      const body = [
        '#EXTM3U',
        `#EXT-X-STREAM-INF:BANDWIDTH=${chosen.bandwidth}${resolution}${codecs}`,
        proxyUrl(base, 'media', chosen.url),
        '',
      ].join('\n');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (kind === 'media') {
      const text = await response.text();
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      });
      res.end(rewriteMediaPlaylist(text, upstream, base));
      return;
    }

    // Media segment: stream bytes through without buffering the whole file.
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    const contentType = response.headers.get('content-type');
    if (contentType) headers['Content-Type'] = contentType;
    const contentLength = response.headers.get('content-length');
    if (contentLength) headers['Content-Length'] = contentLength;
    res.writeHead(200, headers);
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(value)) {
          await new Promise<void>((resolve) => res.once('drain', () => resolve()));
        }
      }
    } finally {
      reader.releaseLock();
    }
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Returns the loopback base URL for the Twitch proxy. The server starts once
 * per process and listens on a random port with a random path token. The
 * pending promise is shared so two callers cannot start two servers.
 */
function getTwitchProxyBase(): Promise<string> {
  const host = globalThis as unknown as Record<string, string | Promise<string> | undefined>;
  const existing = host[PROXY_KEY];
  if (typeof existing === 'string') return Promise.resolve(existing);
  if (existing) return existing;

  const pending = new Promise<string>((resolve, reject) => {
    const token = randomUUID().replace(/-/g, '');
    const server = createServer((req, res) => {
      const address = server.address();
      const port = address && typeof address !== 'string' ? address.port : 0;
      void handleRequest(req, res, token, port);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not start the Twitch stream proxy.'));
        return;
      }
      server.unref();
      const base = `http://127.0.0.1:${address.port}/p/${token}`;
      host[PROXY_KEY] = base;
      resolve(base);
    });
  });
  host[PROXY_KEY] = pending;
  pending.catch(() => {
    if (host[PROXY_KEY] === pending) delete host[PROXY_KEY];
  });
  return pending;
}

export async function getTwitchProxyUrl(usherUrl: string): Promise<string> {
  const base = await getTwitchProxyBase();
  return `${base}/master?url=${encodeURIComponent(usherUrl)}`;
}
