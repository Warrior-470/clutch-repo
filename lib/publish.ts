export type PublishProviderId = 'youtube' | 'tiktok' | 'instagram' | 'x';

export const PUBLISH_PROVIDER_IDS: readonly PublishProviderId[] = [
  'youtube',
  'tiktok',
  'instagram',
  'x',
];

export function isPublishProviderId(value: unknown): value is PublishProviderId {
  return typeof value === 'string' && (PUBLISH_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface PublishProviderInfo {
  id: PublishProviderId;
  label: string;
}

export interface PublishStatus {
  enabled: boolean;
  providers: PublishProviderInfo[];
}

export interface PublishAccount {
  id: string;
  provider: PublishProviderId;
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
  expiresAt: number | null;
  connectedAt: number;
}

export interface PublishAccountsResponse {
  accounts: PublishAccount[];
}

export interface PublishClip {
  id: string;
  accountId: string;
  provider: PublishProviderId;
  title: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  aspectRatio: string | null;
  createdAt: number;
}

export interface PublishClipResponse {
  clip: PublishClip;
}

export interface PublishRecoverableClip extends PublishClip {
  claimedAt: number;
}

export interface PublishPost {
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  videoId: string;
  videoUrl: string;
  postedAt: number;
}

export interface PublishPostResponse {
  post: PublishPost;
}

export type PublishPostPrivacy = 'private' | 'unlisted' | 'public';

export interface PublishPostDetails {
  caption: string;
  description: string;
  privacy: PublishPostPrivacy | null;
}

export interface PublishPrivacyOption {
  value: PublishPostPrivacy;
  label: string;
}

export interface PublishTikTokLimits {
  maxVideoPostDurationSec: number;
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
}

export interface PublishPrivacyOptionsResponse {
  privacyOptions: PublishPrivacyOption[];
  tiktokLimits: PublishTikTokLimits | null;
}

export const PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE =
  'TikTok did not return the account video limit. Try again.';

/** Whole seconds allowed by TikTok, rounded down so the limit is never overstated. */
export function tiktokLimitSeconds(maxVideoPostDurationSec: number): number {
  return Math.max(1, Math.floor(maxVideoPostDurationSec));
}

export const PUBLISH_CAPTION_MAX_LENGTH: Record<PublishProviderId, number> = {
  youtube: 100,
  tiktok: 2200,
  instagram: 2200,
  x: 280,
};

export const PUBLISH_DESCRIPTION_MAX_LENGTH = 5000;

const PRIVACY_OPTIONS: Record<PublishProviderId, readonly PublishPrivacyOption[]> = {
  youtube: [
    { value: 'private', label: 'Private (default)' },
    { value: 'unlisted', label: 'Unlisted' },
    { value: 'public', label: 'Public' },
  ],
  tiktok: [
    { value: 'private', label: 'Private (default)' },
    { value: 'public', label: 'Public' },
  ],
  instagram: [],
  x: [],
};

export function getPublishPrivacyOptions(provider: PublishProviderId): readonly PublishPrivacyOption[] {
  return PRIVACY_OPTIONS[provider];
}

export function isPublishPostPrivacy(value: unknown): value is PublishPostPrivacy {
  return value === 'private' || value === 'unlisted' || value === 'public';
}

export function getPublishProviderLabel(provider: PublishProviderId): string {
  if (provider === 'youtube') return 'YouTube';
  if (provider === 'tiktok') return 'TikTok';
  if (provider === 'instagram') return 'Instagram';
  return 'X';
}

export function cleanPublishCaption(value: string, maxLength: number): string {
  const clean = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
  return clean || 'Untitled clip';
}

export function cleanPublishDescription(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, PUBLISH_DESCRIPTION_MAX_LENGTH)
    .trim();
}

export function getDefaultPublishPostDetails(
  provider: PublishProviderId,
  title: string,
): PublishPostDetails {
  const privacy =
    provider === 'youtube' || provider === 'tiktok' ? 'private' : null;
  return {
    caption: cleanPublishCaption(title, PUBLISH_CAPTION_MAX_LENGTH[provider]),
    description: '',
    privacy,
  };
}

export const PUBLISH_INSTAGRAM_MP4_MESSAGE =
  'Instagram Reels need an MP4 clip. Export an MP4 clip and try again.';

export interface PublishFitIssue {
  message: string;
  blocking: boolean;
}

/** Checks the clip shape and file type for one target platform. */
export function checkPublishClipFit({
  provider,
  aspectRatio,
  mimeType,
}: {
  provider: PublishProviderId;
  aspectRatio: string | null;
  mimeType?: string | null;
}): PublishFitIssue[] {
  if (provider === 'instagram') {
    const issues: PublishFitIssue[] = [];
    if (mimeType === 'video/webm') {
      issues.push({
        blocking: true,
        message: PUBLISH_INSTAGRAM_MP4_MESSAGE,
      });
    }
    if (aspectRatio !== '9:16') {
      issues.push({
        blocking: true,
        message: 'Instagram Reels need a 9:16 clip. Export a 9:16 clip and try again.',
      });
    }
    return issues;
  }
  if (aspectRatio === '9:16') return [];
  if (provider === 'tiktok') {
    return [
      {
        blocking: false,
        message: 'This clip may be cropped on TikTok. Use a 9:16 clip for the best fit.',
      },
    ];
  }
  return [];
}

export type PublishHistoryState = 'uploading' | 'posted' | 'failed' | 'released';

export interface PublishHistoryEntry {
  id: string;
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  providerAccountId: string | null;
  clipTitle: string;
  fileName: string;
  accountDisplayName: string;
  accountHandle: string | null;
  state: PublishHistoryState;
  caption: string | null;
  description: string | null;
  privacy: PublishPostPrivacy | null;
  postUrl: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  postedAt: number | null;
}

export interface PublishHistoryResponse {
  entries: PublishHistoryEntry[];
}

export function buildYouTubeVideoUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export function buildPublishPostUrl(provider: PublishProviderId, videoId: string): string {
  if (provider === 'youtube') return buildYouTubeVideoUrl(videoId);
  if (provider === 'x') return `https://x.com/i/web/status/${encodeURIComponent(videoId)}`;
  if (provider === 'instagram') {
    return `https://www.instagram.com/reel/${encodeURIComponent(videoId)}/`;
  }
  return `https://www.tiktok.com/video/${encodeURIComponent(videoId)}`;
}

/** Hosted clip uploads keep a small margin below the Workers request body limit. */
export const PUBLISH_MAX_CLIP_BYTES = 95 * 1024 * 1024;

export const PUBLISH_CLIP_MIME_TYPES = ['video/mp4', 'video/webm'] as const;
export type PublishClipMimeType = (typeof PUBLISH_CLIP_MIME_TYPES)[number];
