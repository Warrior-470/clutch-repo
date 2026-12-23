import { ASPECT_RATIO_IDS } from '@/lib/frames';
import type { AspectRatioId } from '@/lib/types';
import {
  PUBLISH_CAPTION_MAX_LENGTH,
  cleanPublishCaption,
  cleanPublishDescription,
  getDefaultPublishPostDetails,
  getPublishPrivacyOptions,
  isPublishPostPrivacy,
  type PublishClipMimeType,
  type PublishPostDetails,
  type PublishProviderId,
} from '@/lib/publish';
import { MAX_CLIP_SECONDS, MIN_CLIP_SECONDS } from '@/lib/types';

const RECORD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YOUTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

export function isPublishRecordId(value: unknown): value is string {
  return typeof value === 'string' && RECORD_ID_PATTERN.test(value);
}

export function isYouTubeVideoId(value: unknown): value is string {
  return typeof value === 'string' && YOUTUBE_VIDEO_ID_PATTERN.test(value);
}

export interface PublishClipMime {
  mimeType: PublishClipMimeType;
  extension: 'mp4' | 'webm';
}

export function normalizePublishClipMime(value: string | null): PublishClipMime | null {
  const mime = (value ?? '').split(';')[0].trim().toLowerCase();
  if (mime === 'video/mp4') return { mimeType: 'video/mp4', extension: 'mp4' };
  if (mime === 'video/webm') return { mimeType: 'video/webm', extension: 'webm' };
  return null;
}

export function cleanPublishClipTitle(value: string | null): string {
  const clean = (value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return clean || 'Untitled clip';
}

export function cleanPublishClipFileName(
  value: string | null,
  extension: 'mp4' | 'webm',
): string {
  let base = (value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100)
    .trim();
  if (!base) base = 'clutch-clip';
  return `${base}.${extension}`;
}

export function parsePublishClipAspectRatio(value: string | null): AspectRatioId | null {
  return value && (ASPECT_RATIO_IDS as readonly string[]).includes(value)
    ? (value as AspectRatioId)
    : null;
}

export const PUBLISH_CLIP_SIGNATURE_BYTES = 12;
const PUBLISH_CLIP_DURATION_TOLERANCE_SECONDS = 0.05;

/** Checks the file header matches the declared video type. */
export function matchesPublishClipSignature(
  prefix: Uint8Array,
  mimeType: PublishClipMimeType,
): boolean {
  if (mimeType === 'video/mp4') {
    return (
      prefix.byteLength >= PUBLISH_CLIP_SIGNATURE_BYTES &&
      prefix[4] === 0x66 &&
      prefix[5] === 0x74 &&
      prefix[6] === 0x79 &&
      prefix[7] === 0x70
    );
  }
  if (mimeType === 'video/webm') {
    return (
      prefix.byteLength >= 4 &&
      prefix[0] === 0x1a &&
      prefix[1] === 0x45 &&
      prefix[2] === 0xdf &&
      prefix[3] === 0xa3
    );
  }
  return false;
}

export function parsePublishClipDuration(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const duration = Number(trimmed);
  if (
    !Number.isFinite(duration) ||
    duration < MIN_CLIP_SECONDS - PUBLISH_CLIP_DURATION_TOLERANCE_SECONDS ||
    duration > MAX_CLIP_SECONDS + PUBLISH_CLIP_DURATION_TOLERANCE_SECONDS
  ) {
    return null;
  }
  return Number(duration.toFixed(3));
}

/**
 * Reads post text and privacy from an optional request body.
 * Returns null when a field has the wrong type or privacy is not allowed.
 */
export function parsePublishPostDetails(
  provider: PublishProviderId,
  raw: unknown,
  clipTitle: string,
): PublishPostDetails | null {
  if (raw === null || raw === undefined) {
    return getDefaultPublishPostDetails(provider, clipTitle);
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  const rawCaption = record.caption === undefined || record.caption === null
    ? clipTitle
    : record.caption;
  if (typeof rawCaption !== 'string') return null;
  const rawDescription = record.description === undefined || record.description === null
    ? ''
    : record.description;
  if (typeof rawDescription !== 'string') return null;

  const caption = cleanPublishCaption(rawCaption, PUBLISH_CAPTION_MAX_LENGTH[provider]);
  const description = provider === 'youtube' ? cleanPublishDescription(rawDescription) : '';
  let privacy = getDefaultPublishPostDetails(provider, clipTitle).privacy;
  if (record.privacy !== undefined && record.privacy !== null && record.privacy !== '') {
    if (!isPublishPostPrivacy(record.privacy)) return null;
    if (!getPublishPrivacyOptions(provider).some((option) => option.value === record.privacy)) {
      return null;
    }
    privacy = record.privacy;
  }
  return { caption, description, privacy };
}

export interface ParsedPublishedPostUrl {
  videoId: string;
  videoUrl: string;
}

/** Parses a full post link from TikTok, Instagram, or X into a stored post ID and canonical URL. */
export function parsePublishedPostUrl(
  provider: PublishProviderId,
  rawValue: string | null | undefined,
  options: { handle?: string | null } = {},
): ParsedPublishedPostUrl | null {
  const raw = (rawValue ?? '').trim();
  if (!raw || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);

  if (provider === 'x') {
    if (
      host !== 'x.com' &&
      host !== 'www.x.com' &&
      host !== 'twitter.com' &&
      host !== 'www.twitter.com' &&
      host !== 'mobile.twitter.com'
    ) {
      return null;
    }
    let id = '';
    if (segments[0] === 'i' && segments[1] === 'web' && segments[2] === 'status') {
      id = segments[3] ?? '';
    } else if (segments[1] === 'status') {
      id = segments[2] ?? '';
    }
    if (!/^\d{1,25}$/.test(id)) return null;
    return { videoId: id, videoUrl: `https://x.com/i/web/status/${id}` };
  }

  if (provider === 'instagram') {
    if (host !== 'instagram.com' && host !== 'www.instagram.com') return null;
    const kind = segments[0];
    const id = segments[1] ?? '';
    if ((kind !== 'reel' && kind !== 'reels' && kind !== 'p') || !/^[A-Za-z0-9_-]{5,64}$/.test(id)) {
      return null;
    }
    const canonicalKind = kind === 'p' ? 'p' : 'reel';
    return {
      videoId: id,
      videoUrl: `https://www.instagram.com/${canonicalKind}/${id}/`,
    };
  }

  if (provider === 'tiktok') {
    if (host !== 'tiktok.com' && host !== 'www.tiktok.com' && host !== 'm.tiktok.com') {
      return null;
    }
    let id = '';
    let pathHandle = '';
    if (segments[0]?.startsWith('@') && segments[1] === 'video') {
      pathHandle = segments[0].slice(1);
      id = segments[2] ?? '';
    } else if (segments[0] === 'video') {
      id = segments[1] ?? '';
    }
    if (!/^\d{5,30}$/.test(id)) return null;
    const accountHandle = options.handle?.replace(/^@/, '').trim() ?? '';
    const handle = accountHandle || pathHandle;
    if (handle && !/^[A-Za-z0-9._-]{1,64}$/.test(handle)) return null;
    return {
      videoId: id,
      videoUrl: handle
        ? `https://www.tiktok.com/@${encodeURIComponent(handle)}/video/${id}`
        : `https://www.tiktok.com/video/${id}`,
    };
  }

  return null;
}
