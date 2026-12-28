import { MAX_STREAM_LIMIT_LABEL, MAX_STREAM_SECONDS } from './types';
import { titleFromFileName } from './upload';

export type VodSourceKind = 'twitch-vod' | 'direct';

export interface VodLinkCheck {
  ok: true;
  kind: VodSourceKind;
  url: string;
  title: string;
  fileName?: string;
  vodId?: string;
}

export interface VodLinkError {
  ok: false;
  error: string;
}

const DIRECT_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv', 'm3u8']);
const TWITCH_HOST = /(^|\.)twitch\.tv$/i;
const TWITCH_CLIP_HOST = /(^|\.)clips\.twitch\.tv$/i;
const UNSUPPORTED_HOST =
  /(^|\.)(youtube\.com|youtu\.be|kick\.com|tiktok\.com|twitter\.com|x\.com|instagram\.com|facebook\.com|vimeo\.com)$/i;
const TWITCH_VOD_HINT = 'Paste a Twitch VOD link like https://www.twitch.tv/videos/123456789.';
const DIRECT_HINT =
  'Use a Twitch VOD link, a direct MP4, MOV, M4V, WebM, MKV, or HLS (.m3u8) link, or run Clutch locally for full VODs.';

/**
 * Checks a VOD link before Clutch resolves or downloads it. Twitch VOD links
 * and direct video/HLS links are allowed. Channel links, Twitch clips, and
 * unsupported sites get a short message that says what to paste instead.
 */
export function checkVodLink(raw: unknown): VodLinkCheck | VodLinkError {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Paste a VOD link first.' };
  }
  let value = raw.trim();
  if (!value) return { ok: false, error: 'Paste a VOD link first.' };
  if (value.length > 2048) {
    return { ok: false, error: 'That link is too long. Use a VOD link shorter than 2048 characters.' };
  }
  if (/^(?:www\.|m\.|player\.)?twitch\.tv\//i.test(value)) {
    value = `https://${value}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'Paste a VOD link that starts with https://.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Use an http:// or https:// VOD link.' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'That link does not have a host name.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Remove the username and password from the link, then try again.' };
  }

  const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (TWITCH_CLIP_HOST.test(host) || (TWITCH_HOST.test(host) && segments.includes('clip'))) {
    return {
      ok: false,
      error: `That is a Twitch clip link, not a VOD. ${TWITCH_VOD_HINT}`,
    };
  }

  if (TWITCH_HOST.test(host)) {
    let vodId = '';
    if (segments[0] === 'videos' && /^\d{1,20}$/.test(segments[1] ?? '')) {
      vodId = segments[1];
    } else if (segments[1] === 'video' && /^\d{1,20}$/.test(segments[2] ?? '')) {
      vodId = segments[2];
    }
    if (vodId) {
      return {
        ok: true,
        kind: 'twitch-vod',
        vodId,
        url: `https://www.twitch.tv/videos/${vodId}`,
        title: `Twitch VOD ${vodId}`,
      };
    }
    if (segments[0] === 'videos' || segments[1] === 'video') {
      return { ok: false, error: `That Twitch VOD link is missing the VOD number. ${TWITCH_VOD_HINT}` };
    }
    return { ok: false, error: `That is a Twitch channel link, not a VOD. ${TWITCH_VOD_HINT}` };
  }

  if (UNSUPPORTED_HOST.test(host)) {
    return {
      ok: false,
      error: `${host} links are not supported here. ${DIRECT_HINT}`,
    };
  }

  const baseName = segments[segments.length - 1] ?? '';
  const dot = baseName.lastIndexOf('.');
  const ext = dot > 0 ? baseName.slice(dot + 1).toLowerCase() : '';
  if (!DIRECT_EXTENSIONS.has(ext)) {
    return { ok: false, error: `This link is not a direct video or HLS VOD link. ${DIRECT_HINT}` };
  }

  let fileName = baseName;
  try {
    fileName = decodeURIComponent(baseName);
  } catch {
    // Keep the encoded file name when it is not valid URL text.
  }
  const title = titleFromFileName(fileName) || `VOD on ${host}`;
  return {
    ok: true,
    kind: 'direct',
    url: parsed.toString(),
    title,
    fileName,
  };
}

export interface VodVariant {
  /** Absolute URL, or the value from the playlist when no base is given. */
  url: string;
  bandwidth: number;
  height: number;
}

/** Reads variants from an HLS master playlist. */
export function parseVodVariants(text: string, baseUrl?: string): VodVariant[] {
  const variants: VodVariant[] = [];
  let pending: { bandwidth: number; height: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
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
    if (!pending) continue;
    let url = trimmed;
    if (baseUrl) {
      try {
        url = new URL(trimmed, baseUrl).toString();
      } catch {
        url = trimmed;
      }
    }
    variants.push({ url, bandwidth: pending.bandwidth, height: pending.height });
    pending = null;
  }
  return variants;
}

/**
 * Picks the highest-quality variant that should fit in the byte budget.
 * When no variant fits, it returns the lowest-bandwidth variant so the caller
 * can try it and report a clear size error if it really is too large.
 */
export function pickVodVariant(
  variants: VodVariant[],
  durationSeconds: number,
  maxBytes: number,
  safety = 1.2,
): VodVariant | null {
  if (variants.length === 0) return null;
  const sorted = [...variants].sort((a, b) => a.bandwidth - b.bandwidth);
  // Skip audio-only variants when a video variant exists, so the clip has a picture.
  const videoVariants = sorted.filter((variant) => variant.height > 0);
  const pool = videoVariants.length > 0 ? videoVariants : sorted;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return pool[0];
  let chosen: VodVariant | null = null;
  for (const variant of pool) {
    if (!Number.isFinite(variant.bandwidth) || variant.bandwidth <= 0) continue;
    const estimatedBytes = (variant.bandwidth / 8) * durationSeconds * safety;
    if (estimatedBytes <= maxBytes) chosen = variant;
  }
  return chosen ?? pool[0];
}

export function formatVodDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  return `${rest}s`;
}

export const MAX_VOD_SECONDS = MAX_STREAM_SECONDS;
export const MIN_VOD_SECONDS = 8;

export interface VodRange {
  startSeconds: number;
  lengthSeconds: number;
}

export type VodRangeResult =
  | { ok: true; range: VodRange | null }
  | { ok: false; error: string };

export type VodFittedRangeResult =
  | { ok: true; range: VodRange }
  | { ok: false; error: string };

/** Reads a time written as h:mm:ss, mm:ss, or seconds. Returns null when invalid. */
export function parseVodTime(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return value;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  const parts = text.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((part) => !/^\d+$/.test(part.trim()))) return null;
  const numbers = parts.map((part) => Number(part.trim()));
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (numbers.length === 3) {
    [hours, minutes, seconds] = numbers;
    if (minutes >= 60 || seconds >= 60) return null;
  } else {
    [minutes, seconds] = numbers;
    if (seconds >= 60) return null;
  }
  return hours * 3600 + minutes * 60 + seconds;
}

/** Fits a range inside a known VOD duration, trimming the end when it passes the VOD end. */
export function fitVodRange(range: VodRange, durationSeconds: number): VodFittedRangeResult {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return { ok: true, range };
  }
  if (range.startSeconds >= durationSeconds) {
    return {
      ok: false,
      error: `Start time is after the end of this ${formatVodDuration(durationSeconds)} VOD. Enter a start time inside the VOD.`,
    };
  }
  let lengthSeconds = range.lengthSeconds;
  if (range.startSeconds + lengthSeconds > durationSeconds) {
    lengthSeconds = durationSeconds - range.startSeconds;
  }
  if (lengthSeconds < MIN_VOD_SECONDS) {
    return {
      ok: false,
      error: 'That start time is too close to the end of the VOD. Leave at least 8 seconds after it.',
    };
  }
  return {
    ok: true,
    range: { startSeconds: range.startSeconds, lengthSeconds },
  };
}

/** Checks start and length inputs. Blank inputs mean the whole VOD. */
export function normalizeVodRange(startValue: unknown, lengthValue: unknown): VodRangeResult {
  const missing = (value: unknown) =>
    value === undefined || value === null || (typeof value === 'string' && !value.trim());
  const startMissing = missing(startValue);
  const lengthMissing = missing(lengthValue);
  if (startMissing && lengthMissing) return { ok: true, range: null };
  if (startMissing || lengthMissing) {
    return { ok: false, error: 'Enter both a start time and a length.' };
  }
  const startSeconds = parseVodTime(startValue);
  if (startSeconds === null) {
    return { ok: false, error: 'Start time is not valid. Use h:mm:ss, mm:ss, or seconds.' };
  }
  const lengthSeconds = parseVodTime(lengthValue);
  if (lengthSeconds === null) {
    return { ok: false, error: 'Length is not valid. Use h:mm:ss, mm:ss, or seconds.' };
  }
  if (lengthSeconds < MIN_VOD_SECONDS) {
    return { ok: false, error: 'Use a length of at least 8 seconds.' };
  }
  if (lengthSeconds > MAX_VOD_SECONDS) {
    return { ok: false, error: `Use a length of ${MAX_STREAM_LIMIT_LABEL} or less.` };
  }
  return { ok: true, range: { startSeconds, lengthSeconds } };
}

/** Selects the playlist segments that overlap a time range. */
export function sliceVodEntries<T extends { duration: number }>(
  entries: T[],
  range: VodRange,
): { entries: T[]; trimStart: number; spanSeconds: number } {
  const end = range.startSeconds + range.lengthSeconds;
  const selected: Array<{ entry: T; start: number; end: number }> = [];
  let cursor = 0;
  for (const entry of entries) {
    const segStart = cursor;
    const segEnd = cursor + entry.duration;
    cursor = segEnd;
    if (segEnd <= range.startSeconds + 0.001) continue;
    if (segStart >= end - 0.001) break;
    selected.push({ entry, start: segStart, end: segEnd });
  }
  let spanSeconds = 0;
  for (const item of selected) spanSeconds += item.entry.duration;
  return {
    entries: selected.map((item) => item.entry),
    trimStart: selected.length > 0 ? Math.max(0, range.startSeconds - selected[0].start) : 0,
    spanSeconds,
  };
}
