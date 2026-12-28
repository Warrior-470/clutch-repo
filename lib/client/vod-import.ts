'use client';

import { MAX_HOSTED_VOD_BYTES, getUploadExtension, mimeForExtension } from '@/lib/upload';
import {
  DIRECT_VOD_TOO_LARGE_ERROR,
  VOD_SEGMENT_TOO_LARGE_ERROR,
  VOD_TOO_LARGE_ERROR,
} from '@/lib/vod-copy';
import {
  fitVodRange,
  MAX_VOD_SECONDS,
  MIN_VOD_SECONDS,
  parseVodVariants,
  pickVodVariant,
  sliceVodEntries,
  type VodRange,
  type VodVariant,
} from '@/lib/vod';
import type { VodPrepStage } from '@/lib/client/ui-state';
import { MAX_STREAM_LIMIT_LABEL, type AnalysisResult, type UploadResponse } from '@/lib/types';

type VodProgressHandler = (progress: number, stage: VodPrepStage) => void;

export interface VodResolveResult {
  kind: 'twitch-vod' | 'direct';
  title: string;
  fileName?: string;
  hls?: boolean;
  durationSeconds?: number;
  startSeconds?: number;
  lengthSeconds?: number;
  playbackUrl: string;
}

interface VodPlaylistEntry {
  url: string;
  duration: number;
}

/** Keeps each relay response small enough for the hosted Worker to return without memory errors. */
const SEGMENT_BATCH_SIZE = 4;
const TOO_LONG_MESSAGE = `That VOD is longer than ${MAX_STREAM_LIMIT_LABEL}. Choose a start time and a length of ${MAX_STREAM_LIMIT_LABEL} or less.`;

function abortError(): DOMException {
  return new DOMException('The request was cancelled.', 'AbortError');
}

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === 'string' && payload.error) return payload.error;
  } catch {
    // Use the fallback message when the body is not JSON.
  }
  return fallback;
}

/** Resolves a VOD link into a signed relay playlist for the hosted preview. */
export async function resolveVodLink(
  url: string,
  range: VodRange | null,
  signal: AbortSignal,
): Promise<VodResolveResult> {
  const response = await fetch('/api/vod/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      startSeconds: range?.startSeconds,
      lengthSeconds: range?.lengthSeconds,
    }),
    signal,
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not check that VOD link. Try again.'));
  }
  const data = (await response.json()) as Partial<VodResolveResult>;
  if (
    !data ||
    (data.kind !== 'twitch-vod' && data.kind !== 'direct') ||
    typeof data.playbackUrl !== 'string' ||
    !data.playbackUrl
  ) {
    throw new Error('Could not read the VOD link response. Try again.');
  }
  return {
    kind: data.kind,
    title: typeof data.title === 'string' && data.title ? data.title : 'Linked VOD',
    fileName: typeof data.fileName === 'string' ? data.fileName : undefined,
    hls: data.hls === true,
    durationSeconds:
      typeof data.durationSeconds === 'number' && Number.isFinite(data.durationSeconds)
        ? data.durationSeconds
        : undefined,
    startSeconds:
      typeof data.startSeconds === 'number' && Number.isFinite(data.startSeconds)
        ? data.startSeconds
        : undefined,
    lengthSeconds:
      typeof data.lengthSeconds === 'number' && Number.isFinite(data.lengthSeconds)
        ? data.lengthSeconds
        : undefined,
    playbackUrl: data.playbackUrl,
  };
}

/** Downloads a VOD link on the local Node server and gets an upload id back. */
export async function importVodOnServer(
  url: string,
  range: VodRange | null,
  signal: AbortSignal,
): Promise<UploadResponse> {
  const response = await fetch('/api/vod/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      startSeconds: range?.startSeconds,
      lengthSeconds: range?.lengthSeconds,
    }),
    signal,
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not import that VOD link. Try again.'));
  }
  const data = (await response.json()) as Partial<UploadResponse>;
  if (!data || typeof data.uploadId !== 'string' || !data.uploadId) {
    throw new Error('Could not read the VOD import response. Try again.');
  }
  return {
    uploadId: data.uploadId,
    title: typeof data.title === 'string' && data.title ? data.title : 'Linked VOD',
  };
}

function readBatchFrames(
  bytes: Uint8Array,
  expected: number,
): Array<Uint8Array | null> | null {
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x43 ||
    bytes[1] !== 0x4c ||
    bytes[2] !== 0x42 ||
    bytes[3] !== 0x31
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, false);
  if (count !== expected) return null;
  const out: Array<Uint8Array | null> = [];
  let offset = 8;
  for (let i = 0; i < count; i += 1) {
    if (offset + 5 > bytes.byteLength) return null;
    const failed = bytes[offset];
    offset += 1;
    const length = view.getUint32(offset, false);
    offset += 4;
    if (offset + length > bytes.byteLength) return null;
    if (failed === 0 && length > 0) out.push(bytes.slice(offset, offset + length));
    else out.push(null);
    offset += length;
  }
  return offset === bytes.byteLength ? out : null;
}

function relayPathFrom(url: string): string {
  const parsed = new URL(url, window.location.origin);
  if (parsed.origin !== window.location.origin || parsed.pathname !== '/api/live/hls') {
    throw new Error('The VOD link was not signed by Clutch.');
  }
  return `${parsed.pathname}${parsed.search}`;
}

async function fetchPlaylist(url: string, signal: AbortSignal): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', signal });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new Error('Could not reach this VOD link. Check the connection and try again.');
  }
  if (!response.ok) {
    const message = await responseError(response, 'Could not read this VOD playlist.');
    if (response.status === 403) {
      throw new Error('This VOD link is not allowed or has expired. Check it and try again.');
    }
    throw new Error(message);
  }
  const text = await response.text();
  if (!text.trimStart().startsWith('#EXTM3U')) {
    throw new Error('This link is not an HLS VOD playlist.');
  }
  return text;
}

function parseVodMediaPlaylist(
  text: string,
  baseUrl: string,
): { entries: VodPlaylistEntry[]; mapUrl: string | null } {
  const entries: VodPlaylistEntry[] = [];
  let duration: number | null = null;
  let mapUrl: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXT-X-KEY:')) {
      const method = /METHOD=([^,\s]+)/i.exec(trimmed)?.[1]?.toUpperCase();
      if (method && method !== 'NONE') {
        throw new Error('Encrypted HLS VODs are not supported.');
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
    entries.push({ url, duration: duration ?? 2 });
    duration = null;
  }
  return { entries, mapUrl };
}

async function fetchSegmentBatch(
  links: string[],
  signal: AbortSignal,
): Promise<Array<Uint8Array | null>> {
  let response: Response;
  try {
    response = await fetch('/api/live/hls', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ links }),
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new Error('Could not download part of this VOD. Check the connection and try again.');
  }
  if (!response.ok) {
    const message = await responseError(response, 'Could not download part of this VOD.');
    if (response.status === 413) {
      throw new Error(VOD_SEGMENT_TOO_LARGE_ERROR);
    }
    throw new Error(message);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const frames = readBatchFrames(bytes, links.length);
  if (!frames) throw new Error('The VOD download returned an invalid response. Try again.');
  return frames;
}

async function fetchMapSegment(url: string, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, { cache: 'no-store', signal });
  if (!response.ok) {
    const message = await responseError(response, 'Could not read this VOD video header.');
    throw new Error(message);
  }
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength < 16) throw new Error('This VOD video header is empty.');
  return data;
}

async function downloadHlsVod(
  resolved: VodResolveResult,
  signal: AbortSignal,
  onProgress: VodProgressHandler,
): Promise<{ blob: Blob; analysis: AnalysisResult }> {
  // Keep most of the bar for audio reading and assembly after the last segment.
  const ANALYZE_START = 0.55;
  const ASSEMBLE_START = 0.95;
  const requestedRange: VodRange | null =
    typeof resolved.startSeconds === 'number' && typeof resolved.lengthSeconds === 'number'
      ? { startSeconds: resolved.startSeconds, lengthSeconds: resolved.lengthSeconds }
      : null;
  let selectedRange = requestedRange;
  let playlistText = await fetchPlaylist(resolved.playbackUrl, signal);
  let selectedVariant: VodVariant | null = null;
  if (playlistText.includes('#EXT-X-STREAM-INF:')) {
    const variants = parseVodVariants(playlistText, window.location.origin);
    if (variants.length === 0) throw new Error('This VOD playlist has no playable video.');
    const lowest = [...variants].sort((a, b) => a.bandwidth - b.bandwidth)[0];
    if (resolved.kind === 'twitch-vod' && resolved.durationSeconds) {
      const targetDuration = requestedRange?.lengthSeconds ?? resolved.durationSeconds;
      selectedVariant =
        pickVodVariant(variants, targetDuration, MAX_HOSTED_VOD_BYTES * 0.9, 1.2) ??
        lowest;
      playlistText = await fetchPlaylist(selectedVariant.url, signal);
    } else {
      // Read the smallest variant first so its playlist gives us the duration
      // before choosing a higher quality that still fits the size limit.
      const lowText = await fetchPlaylist(lowest.url, signal);
      const lowEntries = parseVodMediaPlaylist(lowText, window.location.origin).entries;
      const lowDuration = lowEntries.reduce((sum, entry) => sum + entry.duration, 0);
      if (lowDuration <= 0) throw new Error('This VOD playlist has no video segments.');
      if (requestedRange) {
        const fitted = fitVodRange(requestedRange, lowDuration);
        if (!fitted.ok) throw new Error(fitted.error);
        selectedRange = fitted.range;
      } else if (lowDuration > MAX_VOD_SECONDS + 15) {
        throw new Error(TOO_LONG_MESSAGE);
      }
      const targetDuration = selectedRange?.lengthSeconds ?? lowDuration;
      selectedVariant =
        pickVodVariant(variants, targetDuration, MAX_HOSTED_VOD_BYTES * 0.9, 1.2) ??
        lowest;
      playlistText =
        selectedVariant.url === lowest.url
          ? lowText
          : await fetchPlaylist(selectedVariant.url, signal);
    }
    if (!selectedVariant) throw new Error('This VOD playlist has no playable video.');
  }
  if (playlistText.includes('#EXT-X-STREAM-INF:')) {
    throw new Error('This VOD playlist points to another playlist instead of video segments.');
  }

  const { entries, mapUrl } = parseVodMediaPlaylist(playlistText, window.location.origin);
  if (entries.length === 0) throw new Error('This VOD has no video segments.');
  const fullDuration = entries.reduce((sum, entry) => sum + entry.duration, 0);

  let selectedEntries = entries;
  if (selectedRange) {
    const basis = fullDuration > 0 ? fullDuration : (resolved.durationSeconds ?? 0);
    const fitted = fitVodRange(selectedRange, basis);
    if (!fitted.ok) throw new Error(fitted.error);
    selectedRange = fitted.range;
    const sliced = sliceVodEntries(entries, selectedRange);
    if (sliced.entries.length === 0) {
      throw new Error('That VOD range has no video segments.');
    }
    selectedEntries = sliced.entries;
    // Keep the downloaded span from passing the VOD length limit when a range
    // starts or ends inside a longer HLS segment.
    let span = sliced.spanSeconds;
    if (span > MAX_VOD_SECONDS + 3) {
      if (sliced.trimStart > 0.001 && selectedEntries.length > 1) {
        span -= selectedEntries[0].duration;
        selectedEntries = selectedEntries.slice(1);
      }
      if (span > MAX_VOD_SECONDS + 3 && selectedEntries.length > 1) {
        span -= selectedEntries[selectedEntries.length - 1].duration;
        selectedEntries = selectedEntries.slice(0, -1);
      }
    }
  } else {
    if (resolved.durationSeconds && resolved.durationSeconds > MAX_VOD_SECONDS) {
      throw new Error(TOO_LONG_MESSAGE);
    }
    if (fullDuration > MAX_VOD_SECONDS + 15) {
      throw new Error(TOO_LONG_MESSAGE);
    }
    if (fullDuration < MIN_VOD_SECONDS) {
      throw new Error('That VOD is too short. Use a VOD of at least 8 seconds.');
    }
  }

  const totalDuration = selectedEntries.reduce((sum, entry) => sum + entry.duration, 0);
  if (totalDuration < MIN_VOD_SECONDS - 0.5) {
    throw new Error('That VOD range is too short. Use a length of at least 8 seconds.');
  }
  const estimateDuration = selectedRange?.lengthSeconds ?? resolved.durationSeconds ?? totalDuration;
  if (selectedVariant && selectedVariant.bandwidth > 0 && estimateDuration > 0) {
    const minBytes = (selectedVariant.bandwidth / 8) * estimateDuration * 1.2;
    if (minBytes > MAX_HOSTED_VOD_BYTES * 1.35) {
      throw new Error(VOD_TOO_LARGE_ERROR);
    }
  }

  let init: Uint8Array | null = null;
  if (mapUrl) init = await fetchMapSegment(mapUrl, signal);

  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  let doneDuration = 0;
  for (let i = 0; i < selectedEntries.length; i += SEGMENT_BATCH_SIZE) {
    if (signal.aborted) throw abortError();
    const batch = selectedEntries.slice(i, i + SEGMENT_BATCH_SIZE);
    const links = batch.map((entry) => relayPathFrom(entry.url));
    const frames = await fetchSegmentBatch(links, signal);
    for (let j = 0; j < batch.length; j += 1) {
      const part = frames[j];
      if (!part) throw new Error('Part of this VOD could not be downloaded. Try again.');
      totalBytes += part.byteLength;
      if (totalBytes > MAX_HOSTED_VOD_BYTES) throw new Error(VOD_TOO_LARGE_ERROR);
      parts.push(part);
      doneDuration += batch[j].duration;
    }
    onProgress(
      Math.min(0.98, totalDuration > 0 ? doneDuration / totalDuration : 1) * ANALYZE_START,
      'downloading',
    );
  }

  const { analyzeHostedChunks, buildFmp4Clip, transmuxTsToMp4 } = await import(
    '@/lib/client/browser-media'
  );
  // Analyze in small chunks so a long VOD does not decode all audio at once.
  const CHUNK_SECONDS = 600;
  const groups: Array<{ startSeconds: number; duration: number; parts: Uint8Array[] }> = [];
  let groupStart = 0;
  let groupDuration = 0;
  let groupParts: Uint8Array[] = [];
  for (let index = 0; index < selectedEntries.length; index += 1) {
    groupParts.push(parts[index]);
    groupDuration += selectedEntries[index].duration;
    if (groupDuration >= CHUNK_SECONDS) {
      groups.push({ startSeconds: groupStart, duration: groupDuration, parts: groupParts });
      groupStart += groupDuration;
      groupDuration = 0;
      groupParts = [];
    }
  }
  if (groupParts.length > 0) {
    groups.push({ startSeconds: groupStart, duration: groupDuration, parts: groupParts });
  }
  onProgress(ANALYZE_START, 'analyzing');
  const analysis = await analyzeHostedChunks(
    groups.map((group) => ({
      startSeconds: group.startSeconds,
      duration: group.duration,
      load: async () => {
        if (init) return buildFmp4Clip(init, group.parts);
        if (!group.parts[0] || group.parts[0][0] !== 0x47) {
          throw new Error('Missing video header');
        }
        return transmuxTsToMp4(group.parts);
      },
    })),
    totalDuration,
    (done, total) => {
      const fraction = total > 0 ? done / total : 1;
      onProgress(ANALYZE_START + fraction * (ASSEMBLE_START - ANALYZE_START), 'analyzing');
    },
  );

  onProgress(ASSEMBLE_START, 'assembling');
  let blob: Blob;
  try {
    if (init) {
      blob = buildFmp4Clip(init, parts);
    } else {
      if (!parts[0] || parts[0][0] !== 0x47) {
        throw new Error('Missing video header');
      }
      blob = await transmuxTsToMp4(parts);
    }
  } catch {
    throw new Error('Could not assemble this VOD into a playable video. Try another VOD link.');
  }
  parts.length = 0;
  if (blob.size > MAX_HOSTED_VOD_BYTES) throw new Error(VOD_TOO_LARGE_ERROR);
  onProgress(1, 'assembling');
  return { blob, analysis };
}

async function downloadDirectVod(
  resolved: VodResolveResult,
  signal: AbortSignal,
  onProgress: VodProgressHandler,
): Promise<{ blob: Blob }> {
  if (resolved.startSeconds !== undefined || resolved.lengthSeconds !== undefined) {
    throw new Error(
      'Trimming a direct video link is not available in the hosted preview. Use a Twitch VOD or HLS link, or run Clutch locally.',
    );
  }
  let response: Response;
  try {
    response = await fetch(resolved.playbackUrl, { cache: 'no-store', signal });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new Error('Could not reach this VOD link. Check the connection and try again.');
  }
  if (!response.ok) {
    const message = await responseError(response, 'Could not download this VOD link.');
    if (response.status === 413) {
      throw new Error(DIRECT_VOD_TOO_LARGE_ERROR);
    }
    throw new Error(message);
  }
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('The VOD link returned an empty file.');
  if (blob.size > MAX_HOSTED_VOD_BYTES) throw new Error(VOD_TOO_LARGE_ERROR);
  const contentType = (response.headers.get('content-type') || '').split(';')[0].trim();
  const fallbackExt = getUploadExtension(resolved.fileName || '') || 'mp4';
  const type = contentType.startsWith('video/') ? contentType : mimeForExtension(fallbackExt);
  onProgress(0.98, 'downloading');
  return { blob: new Blob([blob], { type }) };
}

/** Downloads and prepares a VOD link in the browser for the hosted preview. */
export async function downloadHostedVod(
  resolved: VodResolveResult,
  signal: AbortSignal,
  onProgress: VodProgressHandler,
): Promise<{ blob: Blob; analysis?: AnalysisResult }> {
  if (signal.aborted) throw abortError();
  if (resolved.kind === 'direct' && !resolved.hls) {
    return downloadDirectVod(resolved, signal, onProgress);
  }
  return downloadHlsVod(resolved, signal, onProgress);
}
