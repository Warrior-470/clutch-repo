import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  checkVodLink,
  fitVodRange,
  formatVodDuration,
  MAX_VOD_SECONDS,
  MIN_VOD_SECONDS,
  normalizeVodRange,
  parseVodVariants,
  pickVodVariant,
  sliceVodEntries,
  type VodLinkCheck,
  type VodRange,
} from '@/lib/vod';
import {
  MAX_STREAM_LIMIT_LABEL,
  MAX_STREAM_SECONDS,
  type UploadResponse,
} from '@/lib/types';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB, titleFromFileName } from '@/lib/upload';
import { getFfmpegPath, getLiveFfmpegPath, probeMedia, UPLOADS_DIR } from './media';
import { resolveTwitchVod, TwitchError, TWITCH_USER_AGENT } from './twitch';
import { pruneUploads } from './uploads';

const TOO_LARGE_MESSAGE = `That VOD is larger than ${MAX_UPLOAD_MB} MB. Use a shorter range or lower quality.`;
const FFMPEG_TIMEOUT_MS = 240_000;

export class VodError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'VodError';
    this.status = status;
  }
}

function abortError(): DOMException {
  return new DOMException('The request was cancelled.', 'AbortError');
}

/** Blocks loopback, private, link-local, and IPv6 hosts before a remote fetch. */
export function isPrivateVodHost(hostname: string): boolean {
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

export function assertAllowedVodUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new VodError(400, 'That VOD link is not valid.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VodError(422, 'Only http(s) VOD links are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new VodError(422, 'Remove the username and password from the link, then try again.');
  }
  if (isPrivateVodHost(parsed.hostname)) {
    throw new VodError(422, 'This VOD address is not allowed.');
  }
  return parsed;
}

interface FetchOptions {
  twitch?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function fetchRemote(
  rawUrl: string,
  options: FetchOptions = {},
): Promise<{ response: Response; finalUrl: URL }> {
  let current = assertAllowedVodUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('timeout')),
    options.timeoutMs ?? 30_000,
  );
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (let hop = 0; hop <= 4; hop += 1) {
      if (options.signal?.aborted) throw abortError();
      const headers: Record<string, string> = {
        'User-Agent': TWITCH_USER_AGENT,
        Accept: '*/*',
      };
      if (options.twitch) {
        headers.Referer = 'https://player.twitch.tv/';
        headers.Origin = 'https://player.twitch.tv';
      }
      const response = await fetch(current.toString(), {
        headers,
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        const location = response.headers.get('location');
        void response.body?.cancel().catch(() => {});
        if (!location || hop === 4) {
          throw new VodError(502, 'The VOD link redirected too many times.');
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new VodError(502, 'The VOD link redirected to an invalid address.');
        }
        current = assertAllowedVodUrl(next.toString());
        continue;
      }
      return { response, finalUrl: current };
    }
    throw new VodError(502, 'The VOD link redirected too many times.');
  } catch (error) {
    if (error instanceof VodError) throw error;
    if (options.signal?.aborted) throw abortError();
    if (controller.signal.aborted) {
      throw new VodError(504, 'The VOD server took too long to answer. Check the link and try again.');
    }
    throw new VodError(504, 'Could not reach the VOD link. Check the connection and try again.');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new VodError(413, 'This VOD playlist is too large.');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new VodError(413, 'This VOD playlist is too large.');
  }
  return text;
}

interface PlaylistDocument {
  text: string;
  url: string;
}

async function fetchPlaylistDocument(
  rawUrl: string,
  twitch: boolean,
  signal?: AbortSignal,
): Promise<PlaylistDocument> {
  const { response, finalUrl } = await fetchRemote(rawUrl, { twitch, signal });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) {
      throw new VodError(404, 'That VOD playlist was not found. Check the link and try again.');
    }
    if (response.status === 403) {
      throw new VodError(422, 'The VOD host refused this playlist. It may be private or unavailable.');
    }
    throw new VodError(502, `The VOD server returned status ${response.status}.`);
  }
  const text = await readLimitedText(response, 2 * 1024 * 1024);
  if (!text.trimStart().startsWith('#EXTM3U')) {
    throw new VodError(422, 'This link is not an HLS VOD playlist.');
  }
  return { text, url: finalUrl.toString() };
}

interface ParsedMediaPlaylist {
  entries: Array<{ url: string; duration: number }>;
  mapUrl: string | null;
  totalDuration: number;
}

function parseMediaPlaylist(text: string, baseUrl: string): ParsedMediaPlaylist {
  const entries: Array<{ url: string; duration: number }> = [];
  let duration: number | null = null;
  let mapUrl: string | null = null;
  let totalDuration = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXT-X-KEY:')) {
      const method = /METHOD=([^,\s]+)/i.exec(trimmed)?.[1]?.toUpperCase();
      if (method && method !== 'NONE') {
        throw new VodError(422, 'Encrypted HLS VODs are not supported.');
      }
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MAP:')) {
      const uri = /URI="([^"]+)"/.exec(trimmed)?.[1];
      if (uri) {
        try {
          mapUrl = new URL(uri, baseUrl).toString();
        } catch {
          mapUrl = uri;
        }
      }
      continue;
    }
    if (trimmed.startsWith('#EXTINF:')) {
      const value = Number(trimmed.slice('#EXTINF:'.length).split(',')[0]);
      duration = Number.isFinite(value) && value > 0 ? value : null;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    let url = trimmed;
    try {
      url = new URL(trimmed, baseUrl).toString();
    } catch {
      url = trimmed;
    }
    const entryDuration = duration ?? 2;
    entries.push({ url, duration: entryDuration });
    totalDuration += entryDuration;
    duration = null;
  }
  return { entries, mapUrl, totalDuration };
}

interface HlsSource {
  entries: Array<{ url: string; duration: number }>;
  mapUrl: string | null;
  totalDuration: number;
  trimStart: number;
  playbackDuration: number;
}

const LONG_VOD_HINT = `Enter a start time and a length of ${MAX_STREAM_LIMIT_LABEL} or less.`;

async function resolveHlsSource(
  sourceUrl: string,
  options: {
    twitch: boolean;
    knownDuration: number;
    range?: VodRange | null;
    signal?: AbortSignal;
  },
): Promise<HlsSource> {
  const requestedRange = options.range ?? null;
  let targetDuration = requestedRange?.lengthSeconds ?? options.knownDuration;
  let doc = await fetchPlaylistDocument(sourceUrl, options.twitch, options.signal);
  if (doc.text.includes('#EXT-X-STREAM-INF:')) {
    const variants = parseVodVariants(doc.text, doc.url);
    if (variants.length === 0) throw new VodError(422, 'This VOD playlist has no playable video.');
    const budget = MAX_UPLOAD_BYTES * 0.96;
    const lowest = [...variants].sort((a, b) => a.bandwidth - b.bandwidth)[0];

    if (options.twitch && options.knownDuration > 0) {
      const variant =
        pickVodVariant(
          variants,
          targetDuration > 0 ? targetDuration : options.knownDuration,
          budget,
          1.25,
        ) ?? lowest;
      doc = await fetchPlaylistDocument(variant.url, options.twitch, options.signal);
    } else {
      // Fetch the smallest variant first so its playlist gives us the duration.
      const lowDoc = await fetchPlaylistDocument(lowest.url, options.twitch, options.signal);
      const lowPlaylist = parseMediaPlaylist(lowDoc.text, lowDoc.url);
      if (lowPlaylist.totalDuration <= 0) {
        throw new VodError(422, 'This VOD playlist has no video segments.');
      }
      if (requestedRange) {
        const fitted = fitVodRange(requestedRange, lowPlaylist.totalDuration);
        if (!fitted.ok) throw new VodError(422, fitted.error);
        targetDuration = fitted.range.lengthSeconds;
      } else if (lowPlaylist.totalDuration > MAX_VOD_SECONDS + 15) {
        throw new VodError(
          422,
          `That VOD is ${formatVodDuration(lowPlaylist.totalDuration)} long. ${LONG_VOD_HINT}`,
        );
      }
      const chosen =
        pickVodVariant(
          variants,
          targetDuration > 0 ? targetDuration : lowPlaylist.totalDuration,
          budget,
          1.25,
        ) ?? lowest;
      if (chosen.url !== lowest.url) {
        doc = await fetchPlaylistDocument(chosen.url, options.twitch, options.signal);
      } else {
        doc = lowDoc;
      }
    }
  }
  if (doc.text.includes('#EXT-X-STREAM-INF:')) {
    throw new VodError(422, 'This VOD playlist points to another playlist instead of video segments.');
  }
  const playlist = parseMediaPlaylist(doc.text, doc.url);
  if (playlist.entries.length === 0) {
    throw new VodError(422, 'This VOD playlist has no video segments.');
  }

  if (requestedRange) {
    const basis = playlist.totalDuration > 0 ? playlist.totalDuration : options.knownDuration;
    const fitted = fitVodRange(requestedRange, basis);
    if (!fitted.ok) throw new VodError(422, fitted.error);
    const sliced = sliceVodEntries(playlist.entries, fitted.range);
    if (sliced.entries.length === 0) {
      throw new VodError(422, 'That VOD range has no video segments.');
    }
    return {
      entries: sliced.entries,
      mapUrl: playlist.mapUrl,
      totalDuration: playlist.totalDuration,
      trimStart: sliced.trimStart,
      playbackDuration: fitted.range.lengthSeconds,
    };
  }

  if (playlist.totalDuration > MAX_VOD_SECONDS + 15) {
    throw new VodError(
      422,
      `That VOD is ${formatVodDuration(playlist.totalDuration)} long. ${LONG_VOD_HINT}`,
    );
  }
  if (playlist.totalDuration < MIN_VOD_SECONDS) {
    throw new VodError(422, 'That VOD is too short. Use a VOD of at least 8 seconds.');
  }
  return {
    entries: playlist.entries,
    mapUrl: playlist.mapUrl,
    totalDuration: playlist.totalDuration,
    trimStart: 0,
    playbackDuration: Math.min(playlist.totalDuration, MAX_VOD_SECONDS),
  };
}

async function fetchMediaBytes(
  rawUrl: string,
  twitch: boolean,
  signal: AbortSignal | undefined,
  maxBytes: number,
): Promise<Uint8Array> {
  const { response, finalUrl } = await fetchRemote(rawUrl, {
    twitch,
    signal,
    timeoutMs: 60_000,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 403) {
      throw new VodError(422, 'The VOD host refused part of this video. It may be private or unavailable.');
    }
    throw new VodError(502, `The VOD server returned status ${response.status}.`);
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('mpegurl') || finalUrl.pathname.toLowerCase().endsWith('.m3u8')) {
    void response.body?.cancel().catch(() => {});
    throw new VodError(422, 'This VOD playlist points to another playlist instead of video.');
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new VodError(413, TOO_LARGE_MESSAGE);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new VodError(502, 'The VOD server returned an empty response.');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new VodError(413, TOO_LARGE_MESSAGE);
    }
    chunks.push(value);
  }
  if (total === 0) throw new VodError(502, 'The VOD server returned an empty response.');
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function writeSegmentsToFile(
  source: HlsSource,
  outputPath: string,
  twitch: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const out = createWriteStream(outputPath);
  let streamError: Error | null = null;
  out.on('error', (error) => {
    streamError = error;
  });
  const writeChunk = async (chunk: Uint8Array): Promise<void> => {
    if (streamError) throw streamError;
    if (!out.write(chunk)) await once(out, 'drain');
  };

  try {
    let totalBytes = 0;
    if (source.mapUrl) {
      const init = await fetchMediaBytes(source.mapUrl, twitch, signal, 8 * 1024 * 1024);
      totalBytes += init.byteLength;
      if (totalBytes > MAX_UPLOAD_BYTES) throw new VodError(413, TOO_LARGE_MESSAGE);
      await writeChunk(init);
    }
    const concurrency = 4;
    for (let i = 0; i < source.entries.length; i += concurrency) {
      if (signal?.aborted) throw abortError();
      const batch = source.entries.slice(i, i + concurrency);
      const parts = await Promise.all(
        batch.map((entry) => fetchMediaBytes(entry.url, twitch, signal, MAX_UPLOAD_BYTES)),
      );
      for (const part of parts) {
        totalBytes += part.byteLength;
        if (totalBytes > MAX_UPLOAD_BYTES) throw new VodError(413, TOO_LARGE_MESSAGE);
        await writeChunk(part);
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });
  } catch (error) {
    out.destroy();
    await rm(outputPath, { force: true }).catch(() => {});
    throw error;
  }
}

function runFfmpegRemux(
  inputPath: string,
  outputPath: string,
  options: {
    trimStart?: number;
    duration: number;
    signal?: AbortSignal;
    inputIsTs?: boolean;
  },
): Promise<void> {
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    const trimStart = options.trimStart ?? 0;
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      ...(trimStart > 0.02 ? ['-ss', trimStart.toFixed(3)] : []),
      '-i',
      inputPath,
      '-t',
      String(Math.max(1, Math.min(options.duration, MAX_VOD_SECONDS))),
      '-map',
      '0:v:0?',
      '-map',
      '0:a:0?',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outputPath,
    ];
    let child;
    try {
      // Some FFmpeg builds cannot read MPEG-TS, so TS segments use the live build.
      const binary = options.inputIsTs ? getLiveFfmpegPath() : getFfmpegPath();
      child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      reject(new VodError(500, 'FFmpeg is not available on this server.'));
      return;
    }

    let stderrTail = '';
    let settled = false;
    let timedOut = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const kill = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // The process already stopped.
      }
    };
    const onAbort = () => kill();
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, FFMPEG_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-3000);
    });
    child.on('error', () => finish(new VodError(500, 'FFmpeg is not available on this server.')));
    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(abortError());
        return;
      }
      if (code === 0) {
        finish();
        return;
      }
      if (timedOut) {
        finish(new VodError(504, 'Turning this VOD into a video took too long. Try a shorter VOD.'));
        return;
      }
      const safeTail = stderrTail.trim().slice(-500);
      if (safeTail) console.error('[vod] ffmpeg remux failed:', safeTail);
      finish(new VodError(502, 'Could not read this VOD video. Try another link.'));
    });
  });
}

async function downloadDirectToFile(
  sourceUrl: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<void> {
  const { response, finalUrl } = await fetchRemote(sourceUrl, {
    signal,
    timeoutMs: 180_000,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) {
      throw new VodError(404, 'That VOD link was not found. Check the link and try again.');
    }
    throw new VodError(502, `The VOD link returned status ${response.status}.`);
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new VodError(413, TOO_LARGE_MESSAGE);
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('mpegurl') || finalUrl.pathname.toLowerCase().endsWith('.m3u8')) {
    void response.body?.cancel().catch(() => {});
    throw new VodError(422, 'This link points to an HLS playlist. Use a link that ends in .m3u8.');
  }
  if (!response.body) {
    throw new VodError(502, 'The VOD link returned no video.');
  }

  let bytes = 0;
  let tooLarge = false;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > MAX_UPLOAD_BYTES) {
        tooLarge = true;
        callback(new Error('TOO_LARGE'));
      } else {
        callback(null, chunk);
      }
    },
  });
  try {
    const stream = Readable.fromWeb(
      response.body as Parameters<typeof Readable.fromWeb>[0],
    );
    await pipeline(stream, limiter, createWriteStream(filePath));
  } catch {
    await unlink(filePath).catch(() => {});
    if (signal?.aborted) throw abortError();
    if (tooLarge) throw new VodError(413, TOO_LARGE_MESSAGE);
    throw new VodError(502, 'Could not download this VOD link. Check the connection and try again.');
  }
  if (bytes === 0) {
    await unlink(filePath).catch(() => {});
    throw new VodError(422, 'The VOD link returned an empty file.');
  }
}

async function cleanupFile(filePath: string): Promise<void> {
  await unlink(filePath).catch(() => {});
}

async function transcodeHlsToUpload(
  sourceUrl: string,
  id: string,
  options: {
    twitch: boolean;
    knownDuration: number;
    range?: VodRange | null;
    signal?: AbortSignal;
  },
): Promise<string> {
  const source = await resolveHlsSource(sourceUrl, options);
  if (options.signal?.aborted) throw abortError();
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'clutch-vod-'));
  const sourcePath = path.join(workDir, source.mapUrl ? 'source.mp4' : 'source.ts');
  const outputPath = path.join(UPLOADS_DIR, `${id}.mp4`);
  try {
    await writeSegmentsToFile(source, sourcePath, options.twitch, options.signal);
    if (options.signal?.aborted) throw abortError();
    await runFfmpegRemux(sourcePath, outputPath, {
      trimStart: source.trimStart,
      duration: source.playbackDuration,
      signal: options.signal,
      inputIsTs: !source.mapUrl,
    });
    return outputPath;
  } catch (error) {
    await cleanupFile(outputPath);
    throw error;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function importTwitchVod(
  link: VodLinkCheck,
  id: string,
  range: VodRange | null,
  signal?: AbortSignal,
): Promise<{ filePath: string; ext: string; title: string }> {
  if (!link.vodId) {
    throw new VodError(422, 'Paste a Twitch VOD link like https://www.twitch.tv/videos/123456789.');
  }
  if (signal?.aborted) throw abortError();

  let vod;
  try {
    vod = await resolveTwitchVod(link.vodId);
  } catch (error) {
    if (error instanceof TwitchError) throw new VodError(error.status, error.message);
    throw error;
  }
  if (vod.durationSeconds > 0 && vod.durationSeconds < MIN_VOD_SECONDS) {
    throw new VodError(422, 'That VOD is too short. Use a VOD of at least 8 seconds.');
  }
  if (vod.durationSeconds > MAX_STREAM_SECONDS && !range) {
    throw new VodError(
      422,
      `That Twitch VOD is ${formatVodDuration(vod.durationSeconds)} long. ${LONG_VOD_HINT}`,
    );
  }
  let effectiveRange = range;
  if (effectiveRange && vod.durationSeconds > 0) {
    const fitted = fitVodRange(effectiveRange, vod.durationSeconds);
    if (!fitted.ok) throw new VodError(422, fitted.error);
    effectiveRange = fitted.range;
  }

  const filePath = await transcodeHlsToUpload(vod.url, id, {
    twitch: true,
    knownDuration: vod.durationSeconds,
    range: effectiveRange,
    signal,
  });
  const title = (vod.title || '').trim().slice(0, 64) || `Twitch VOD ${vod.id}`;
  return { filePath, ext: 'mp4', title };
}

async function importDirectVod(
  link: VodLinkCheck,
  id: string,
  range: VodRange | null,
  signal?: AbortSignal,
): Promise<{ filePath: string; ext: string; title: string }> {
  if (signal?.aborted) throw abortError();
  const parsed = assertAllowedVodUrl(link.url);
  const ext = path.extname(parsed.pathname).slice(1).toLowerCase();
  if (!ext) throw new VodError(422, 'This link is not a direct video or HLS VOD link.');

  if (ext === 'm3u8') {
    const filePath = await transcodeHlsToUpload(parsed.toString(), id, {
      twitch: false,
      knownDuration: 0,
      range,
      signal,
    });
    return { filePath, ext: 'mp4', title: link.title };
  }

  if (!range) {
    const filePath = path.join(UPLOADS_DIR, `${id}.${ext}`);
    await downloadDirectToFile(parsed.toString(), filePath, signal);
    return { filePath, ext, title: link.title };
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'clutch-vod-'));
  const downloadPath = path.join(workDir, `source.${ext}`);
  const outputPath = path.join(UPLOADS_DIR, `${id}.mp4`);
  try {
    await downloadDirectToFile(parsed.toString(), downloadPath, signal);
    if (signal?.aborted) throw abortError();
    let mediaInfo;
    try {
      mediaInfo = await probeMedia(downloadPath);
    } catch {
      throw new VodError(422, 'Could not read that VOD. Try a different link or file format.');
    }
    const fitted = fitVodRange(range, mediaInfo.duration);
    if (!fitted.ok) throw new VodError(422, fitted.error);
    await runFfmpegRemux(downloadPath, outputPath, {
      trimStart: fitted.range.startSeconds,
      duration: fitted.range.lengthSeconds,
      signal,
    });
    if (signal?.aborted) throw abortError();
    return { filePath: outputPath, ext: 'mp4', title: link.title };
  } catch (error) {
    await cleanupFile(outputPath);
    throw error;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Downloads a resolved VOD link into the normal uploads folder so the rest of
 * Clutch can analyze and clip it like a file upload. Only runs on Node.
 */
export async function importVodToUpload(
  rawLink: unknown,
  options: { range?: VodRange | null; signal?: AbortSignal } = {},
): Promise<UploadResponse> {
  const signal = options.signal;
  const rangeCheck = normalizeVodRange(
    options.range?.startSeconds,
    options.range?.lengthSeconds,
  );
  if (!rangeCheck.ok) throw new VodError(422, rangeCheck.error);
  const range = rangeCheck.range;
  const checked = checkVodLink(rawLink);
  if (!checked.ok) throw new VodError(422, checked.error);
  if (signal?.aborted) throw abortError();

  const id = randomUUID();
  await mkdir(UPLOADS_DIR, { recursive: true });
  let filePath = '';
  try {
    const imported =
      checked.kind === 'twitch-vod'
        ? await importTwitchVod(checked, id, range, signal)
        : await importDirectVod(checked, id, range, signal);
    filePath = imported.filePath;
    if (signal?.aborted) throw abortError();

    const fileInfo = await stat(filePath);
    if (fileInfo.size === 0) {
      throw new VodError(422, 'The VOD download was empty.');
    }
    if (fileInfo.size > MAX_UPLOAD_BYTES) {
      throw new VodError(413, TOO_LARGE_MESSAGE);
    }

    let mediaInfo;
    try {
      mediaInfo = await probeMedia(filePath);
    } catch {
      throw new VodError(422, 'Could not read that VOD. Try a different link or file format.');
    }
    if (signal?.aborted) throw abortError();
    if (mediaInfo.duration < MIN_VOD_SECONDS - 0.5) {
      throw new VodError(422, 'That stream is too short. Use a clip of at least 8 seconds.');
    }
    if (mediaInfo.duration > MAX_STREAM_SECONDS + 3) {
      throw new VodError(
        422,
        `That VOD is ${formatVodDuration(mediaInfo.duration)} long. ${LONG_VOD_HINT}`,
      );
    }

    await writeFile(path.join(UPLOADS_DIR, `${id}.json`), JSON.stringify({ ext: imported.ext }), 'utf8');
    if (signal?.aborted) throw abortError();
    await pruneUploads().catch(() => {});
    const title = imported.title || titleFromFileName(path.basename(filePath)) || 'Linked VOD';
    return { uploadId: id, title };
  } catch (error) {
    if (filePath) await cleanupFile(filePath);
    await unlink(path.join(UPLOADS_DIR, `${id}.json`)).catch(() => {});
    throw error;
  }
}
