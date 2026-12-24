import {
  PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE,
  cleanPublishCaption,
  cleanPublishDescription,
  getPublishPrivacyOptions,
  getPublishProviderLabel,
  tiktokLimitSeconds,
  type PublishPostPrivacy,
  type PublishPrivacyOption,
  type PublishProviderId,
} from '@/lib/publish';

export interface PublishProviderValues {
  PUBLISH_YOUTUBE_CLIENT_ID?: string;
  PUBLISH_YOUTUBE_CLIENT_SECRET?: string;
  PUBLISH_TIKTOK_CLIENT_KEY?: string;
  PUBLISH_TIKTOK_CLIENT_SECRET?: string;
  PUBLISH_INSTAGRAM_CLIENT_ID?: string;
  PUBLISH_INSTAGRAM_CLIENT_SECRET?: string;
  PUBLISH_INSTAGRAM_CONFIG_ID?: string;
  PUBLISH_X_CLIENT_ID?: string;
  PUBLISH_X_CLIENT_SECRET?: string;
}

export interface ConfiguredPublishProvider {
  id: PublishProviderId;
  label: string;
  clientId: string;
  clientSecret: string;
  configId?: string;
}

export type PublishOAuthErrorCode = 'oauth_failed' | 'reauth_required';

export class PublishOAuthError extends Error {
  readonly code: PublishOAuthErrorCode;

  constructor(message: string, code: PublishOAuthErrorCode = 'oauth_failed') {
    super(message);
    this.name = 'PublishOAuthError';
    this.code = code;
  }
}

export function getConfiguredPublishProviders(
  values: PublishProviderValues,
): ConfiguredPublishProvider[] {
  const providers: ConfiguredPublishProvider[] = [];
  const add = (
    id: PublishProviderId,
    label: string,
    clientIdValue: string | undefined,
    clientSecretValue: string | undefined,
  ) => {
    const clientId = clientIdValue?.trim() ?? '';
    const clientSecret = clientSecretValue?.trim() ?? '';
    if (clientId && clientSecret) providers.push({ id, label, clientId, clientSecret });
  };
  add('youtube', 'YouTube', values.PUBLISH_YOUTUBE_CLIENT_ID, values.PUBLISH_YOUTUBE_CLIENT_SECRET);
  add('tiktok', 'TikTok', values.PUBLISH_TIKTOK_CLIENT_KEY, values.PUBLISH_TIKTOK_CLIENT_SECRET);
  const instagramClientId = values.PUBLISH_INSTAGRAM_CLIENT_ID?.trim() ?? '';
  const instagramClientSecret = values.PUBLISH_INSTAGRAM_CLIENT_SECRET?.trim() ?? '';
  const instagramConfigId = values.PUBLISH_INSTAGRAM_CONFIG_ID?.trim() ?? '';
  if (instagramClientId && instagramClientSecret && instagramConfigId) {
    providers.push({
      id: 'instagram',
      label: 'Instagram',
      clientId: instagramClientId,
      clientSecret: instagramClientSecret,
      configId: instagramConfigId,
    });
  }
  add('x', 'X', values.PUBLISH_X_CLIENT_ID, values.PUBLISH_X_CLIENT_SECRET);
  return providers;
}

export function findConfiguredPublishProvider(
  providers: ConfiguredPublishProvider[],
  providerId: string,
): ConfiguredPublishProvider | null {
  return providers.find((provider) => provider.id === providerId) ?? null;
}

const YOUTUBE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const YOUTUBE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YOUTUBE_CHANNELS_URL = 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true';

export const YOUTUBE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
] as const;

export function hasYouTubeScopes(scopes: string[]): boolean {
  return YOUTUBE_OAUTH_SCOPES.every((scope) => scopes.includes(scope));
}

export interface YouTubeAuthorizeInput {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  configId?: string | null;
}

/** Builds the Google OAuth consent URL. The PKCE verifier stays in the signed state cookie. */
export function buildYouTubeAuthorizeUrl(input: YouTubeAuthorizeInput): string {
  const url = new URL(YOUTUBE_AUTH_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', YOUTUBE_OAUTH_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'select_account consent');
  url.searchParams.set('include_granted_scopes', 'true');
  return url.toString();
}

/** Uses PUBLISH_REDIRECT_BASE when set, otherwise the current request origin. */
export function buildPublishRedirectUri(
  requestUrl: URL,
  providerId: PublishProviderId,
  redirectBase?: string | null,
): string {
  const callbackPath = `/api/publish/oauth/${providerId}/callback`;
  const configured = redirectBase?.trim();
  if (!configured) return new URL(callbackPath, requestUrl.origin).toString();

  let base: URL;
  try {
    base = new URL(configured);
  } catch {
    throw new Error('PUBLISH_REDIRECT_BASE must be a full http(s) URL.');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('PUBLISH_REDIRECT_BASE must be a full http(s) URL.');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  return `${base.origin}${basePath}${callbackPath}`;
}

export interface YouTubeTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  scopes: string[];
}

export interface YouTubeChannelIdentity {
  providerAccountId: string;
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
}

export interface ExchangeYouTubeCodeInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
}

async function postYouTubeToken(
  body: URLSearchParams,
  fetcher: typeof fetch,
  messages: { network: string; failure: string; invalidGrant: string },
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(YOUTUBE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
  } catch {
    throw new PublishOAuthError(messages.network);
  }

  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !data) {
    if (data?.error === 'invalid_grant') {
      throw new PublishOAuthError(messages.invalidGrant, 'reauth_required');
    }
    throw new PublishOAuthError(messages.failure);
  }
  return data;
}

function parseYouTubeTokenData(
  data: Record<string, unknown>,
  now: number,
): YouTubeTokens | null {
  const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
  if (!accessToken) return null;
  const refreshToken =
    typeof data.refresh_token === 'string' && data.refresh_token.trim()
      ? data.refresh_token.trim()
      : null;
  const expiresIn = Number(data.expires_in ?? data.expires_in_seconds);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0 ? now + Math.round(expiresIn * 1000) : null;
  const rawScope = typeof data.scope === 'string' ? data.scope : '';
  const scopes = rawScope ? rawScope.split(/[\s,]+/).filter(Boolean).slice(0, 20) : [];
  return { accessToken, refreshToken, expiresAt, scopes };
}

export async function exchangeYouTubeCode({
  code,
  codeVerifier,
  redirectUri,
  clientId,
  clientSecret,
  fetcher = fetch,
}: ExchangeYouTubeCodeInput): Promise<YouTubeTokens> {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  });
  const data = await postYouTubeToken(body, fetcher, {
    network: 'Could not reach Google. Check the connection and try again.',
    failure: 'Google did not finish the connection. Try again.',
    invalidGrant: 'The Google sign-in expired. Try connecting again.',
  });
  const tokens = parseYouTubeTokenData(data, Date.now());
  if (!tokens) {
    throw new PublishOAuthError('Google did not return an access token. Try again.');
  }
  return tokens;
}

export interface RefreshYouTubeTokenInput {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
  now?: number;
}

/** Exchanges a stored refresh token for a fresh access token. */
export async function refreshYouTubeAccessToken({
  refreshToken,
  clientId,
  clientSecret,
  fetcher = fetch,
  now = Date.now(),
}: RefreshYouTubeTokenInput): Promise<YouTubeTokens> {
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
  });
  const data = await postYouTubeToken(body, fetcher, {
    network: 'Could not reach Google to refresh the connection. Try again.',
    failure: 'Google did not refresh the connection. Try again.',
    invalidGrant: 'The YouTube connection expired. Connect the account again.',
  });
  const tokens = parseYouTubeTokenData(data, now);
  if (!tokens) {
    throw new PublishOAuthError('Google did not return a new access token. Try again.');
  }
  return tokens;
}

function cleanLabel(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function pickHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export async function fetchYouTubeChannel(
  accessToken: string,
  fetcher: typeof fetch = fetch,
): Promise<YouTubeChannelIdentity> {
  let response: Response;
  try {
    response = await fetcher(YOUTUBE_CHANNELS_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
  } catch {
    throw new PublishOAuthError('Could not reach YouTube. Check the connection and try again.');
  }

  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 401) {
    throw new PublishOAuthError('YouTube did not accept the connection. Try connecting again.');
  }
  if (!response.ok || !data) {
    throw new PublishOAuthError('YouTube did not return the channel details. Try again.');
  }

  const items = Array.isArray(data.items) ? data.items : [];
  const first = items[0] as Record<string, unknown> | undefined;
  const providerAccountId = typeof first?.id === 'string' ? first.id.trim() : '';
  const snippet =
    first?.snippet && typeof first.snippet === 'object'
      ? (first.snippet as Record<string, unknown>)
      : null;
  if (!providerAccountId || !snippet) {
    throw new PublishOAuthError('No YouTube channel was found for that Google account.');
  }

  const thumbnails =
    snippet.thumbnails && typeof snippet.thumbnails === 'object'
      ? (snippet.thumbnails as Record<string, unknown>)
      : null;
  const thumbDefault =
    thumbnails?.default && typeof thumbnails.default === 'object'
      ? (thumbnails.default as Record<string, unknown>)
      : null;
  const handle = cleanLabel(snippet.customUrl, 80);

  return {
    providerAccountId: providerAccountId.slice(0, 128),
    displayName: cleanLabel(snippet.title, 80) || 'YouTube channel',
    handle: handle || null,
    avatarUrl: pickHttpsUrl(thumbDefault?.url),
  };
}

const YOUTUBE_UPLOAD_SESSION_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const YOUTUBE_UPLOAD_CATEGORY_ID = '22';

export class PublishUploadError extends Error {
  readonly status: number;
  readonly keepClaim: boolean;

  constructor(message: string, status: number, keepClaim = false) {
    super(message);
    this.name = 'PublishUploadError';
    this.status = status;
    this.keepClaim = keepClaim;
  }
}

export class YouTubeUploadError extends PublishUploadError {
  constructor(message: string, status: number, keepClaim = false) {
    super(message, status, keepClaim);
    this.name = 'YouTubeUploadError';
  }
}

function youtubeUnauthorizedUploadError(): YouTubeUploadError {
  return new YouTubeUploadError(
    'YouTube did not accept the connection. Connect the account again.',
    401,
  );
}

/** YouTube titles allow up to 100 characters and reject angle brackets. */
export function cleanYouTubeTitle(value: string): string {
  const clean = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .trim();
  return clean || 'Untitled clip';
}

/** Accepts only Google upload session links so the access token stays on Google. */
function parseYouTubeUploadSessionUrl(value: string | null): string | null {
  if (!value || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (url.hostname !== 'googleapis.com' && !url.hostname.endsWith('.googleapis.com')) {
      return null;
    }
    if (!url.pathname.startsWith('/upload/youtube/v3/videos')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export interface YouTubeUploadSessionInput {
  accessToken: string;
  title: string;
  description?: string;
  privacy?: PublishPostPrivacy | null;
  mimeType: string;
  sizeBytes: number;
  fetcher?: typeof fetch;
}

/** Starts a YouTube resumable upload and returns the upload session URL. */
export async function createYouTubeUploadSession({
  accessToken,
  title,
  description = '',
  privacy = 'private',
  mimeType,
  sizeBytes,
  fetcher = fetch,
}: YouTubeUploadSessionInput): Promise<{ sessionUrl: string }> {
  const snippet: Record<string, string> = {
    title: cleanYouTubeTitle(title),
    categoryId: YOUTUBE_UPLOAD_CATEGORY_ID,
  };
  const cleanDescription = cleanPublishDescription(description);
  if (cleanDescription) snippet.description = cleanDescription;
  const privacyStatus =
    privacy === 'unlisted' || privacy === 'public' ? privacy : 'private';

  let response: Response;
  try {
    response = await fetcher(YOUTUBE_UPLOAD_SESSION_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(sizeBytes),
      },
      body: JSON.stringify({
        snippet,
        status: {
          privacyStatus,
          selfDeclaredMadeForKids: false,
        },
      }),
    });
  } catch {
    throw new YouTubeUploadError('Could not reach YouTube to start the upload. Try again.', 502);
  }
  if (response.status === 401) {
    throw youtubeUnauthorizedUploadError();
  }
  if (!response.ok) {
    throw new YouTubeUploadError('YouTube did not start the upload. Try again.', 502);
  }
  const sessionUrl = parseYouTubeUploadSessionUrl(response.headers.get('location'));
  if (!sessionUrl) {
    throw new YouTubeUploadError('YouTube did not return a valid upload link. Try again.', 502);
  }
  return { sessionUrl };
}

const YOUTUBE_VIDEO_LOOKUP_URL = 'https://www.googleapis.com/youtube/v3/videos';
const YOUTUBE_CHANNEL_CONTENT_URL =
  'https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true';
const YOUTUBE_PLAYLIST_ITEMS_URL = 'https://www.googleapis.com/youtube/v3/playlistItems';

export class YouTubeLookupError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'YouTubeLookupError';
    this.status = status;
  }
}

async function fetchYouTubeApiJson(
  url: string,
  accessToken: string,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
  } catch {
    throw new YouTubeLookupError('Could not reach YouTube to check the clip. Try again.', 502);
  }
  if (response.status === 401) {
    throw new YouTubeLookupError(
      'YouTube did not accept the connection. Connect the account again.',
      401,
    );
  }
  if (!response.ok) {
    throw new YouTubeLookupError('YouTube did not answer the check. Try again.', 502);
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!data) {
    throw new YouTubeLookupError('YouTube did not answer the check. Try again.', 502);
  }
  return data;
}

function parseYouTubeTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface YouTubeVideoDetails {
  videoId: string;
  channelId: string;
  title: string;
  publishedAt: number | null;
}

export async function fetchYouTubeVideo(
  accessToken: string,
  videoId: string,
  fetcher: typeof fetch = fetch,
): Promise<YouTubeVideoDetails | null> {
  const url = `${YOUTUBE_VIDEO_LOOKUP_URL}?part=snippet&id=${encodeURIComponent(videoId)}`;
  const data = await fetchYouTubeApiJson(url, accessToken, fetcher);
  const items = Array.isArray(data.items) ? data.items : [];
  const first = items[0] as Record<string, unknown> | undefined;
  const snippet =
    first?.snippet && typeof first.snippet === 'object'
      ? (first.snippet as Record<string, unknown>)
      : null;
  const channelId = snippet && typeof snippet.channelId === 'string' ? snippet.channelId.trim() : '';
  if (!first || !snippet || !channelId) return null;
  return {
    videoId:
      typeof first.id === 'string' && first.id.trim() ? first.id.trim() : videoId,
    channelId,
    title: typeof snippet.title === 'string' ? snippet.title : '',
    publishedAt: parseYouTubeTimestamp(snippet.publishedAt),
  };
}

export type YouTubeUploadMatch =
  | { status: 'found'; videoId: string }
  | { status: 'not_found' }
  | { status: 'ambiguous' };

export interface FindYouTubeUploadedVideoInput {
  accessToken: string;
  channelId: string;
  title: string;
  uploadedAfter: number;
  uploadedBefore: number;
  fetcher?: typeof fetch;
}

/** Looks for a recent upload with the same title in the connected channel. */
export async function findYouTubeUploadedVideo({
  accessToken,
  channelId,
  title,
  uploadedAfter,
  uploadedBefore,
  fetcher = fetch,
}: FindYouTubeUploadedVideoInput): Promise<YouTubeUploadMatch> {
  const channelData = await fetchYouTubeApiJson(YOUTUBE_CHANNEL_CONTENT_URL, accessToken, fetcher);
  const channelItems = Array.isArray(channelData.items) ? channelData.items : [];
  const channel = channelItems[0] as Record<string, unknown> | undefined;
  const returnedChannelId = typeof channel?.id === 'string' ? channel.id.trim() : '';
  if (!channel || returnedChannelId !== channelId) {
    throw new YouTubeLookupError('Could not check the connected YouTube channel. Try again.', 502);
  }
  const contentDetails =
    channel.contentDetails && typeof channel.contentDetails === 'object'
      ? (channel.contentDetails as Record<string, unknown>)
      : null;
  const relatedPlaylists =
    contentDetails?.relatedPlaylists && typeof contentDetails.relatedPlaylists === 'object'
      ? (contentDetails.relatedPlaylists as Record<string, unknown>)
      : null;
  const uploadsPlaylistId =
    typeof relatedPlaylists?.uploads === 'string' ? relatedPlaylists.uploads.trim() : '';
  if (!uploadsPlaylistId) {
    throw new YouTubeLookupError('Could not check the connected YouTube channel. Try again.', 502);
  }

  const expectedTitle = cleanYouTubeTitle(title);
  const playlistUrl = `${YOUTUBE_PLAYLIST_ITEMS_URL}?part=snippet,contentDetails&playlistId=${encodeURIComponent(uploadsPlaylistId)}&maxResults=50`;
  const playlistData = await fetchYouTubeApiJson(playlistUrl, accessToken, fetcher);
  const playlistItems = Array.isArray(playlistData.items) ? playlistData.items : [];
  const windowStart = uploadedAfter - 10 * 60 * 1000;
  const windowEnd = uploadedBefore + 5 * 60 * 1000;
  const candidates = new Set<string>();
  for (const raw of playlistItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const snippet =
      item.snippet && typeof item.snippet === 'object'
        ? (item.snippet as Record<string, unknown>)
        : null;
    const details =
      item.contentDetails && typeof item.contentDetails === 'object'
        ? (item.contentDetails as Record<string, unknown>)
        : null;
    const videoId = typeof details?.videoId === 'string' ? details.videoId.trim() : '';
    if (!videoId || !snippet) continue;
    const itemTitle = typeof snippet.title === 'string' ? snippet.title : '';
    if (cleanYouTubeTitle(itemTitle) !== expectedTitle) continue;
    const publishedAt = parseYouTubeTimestamp(snippet.publishedAt);
    if (publishedAt !== null && (publishedAt < windowStart || publishedAt > windowEnd)) {
      continue;
    }
    candidates.add(videoId);
  }
  if (candidates.size === 0) return { status: 'not_found' };
  if (candidates.size > 1) return { status: 'ambiguous' };
  const [videoId] = [...candidates];
  const video = await fetchYouTubeVideo(accessToken, videoId, fetcher);
  if (!video || video.channelId !== channelId) return { status: 'not_found' };
  if (cleanYouTubeTitle(video.title) !== expectedTitle) return { status: 'not_found' };
  if (video.publishedAt !== null && (video.publishedAt < windowStart || video.publishedAt > windowEnd)) {
    return { status: 'not_found' };
  }
  return { status: 'found', videoId };
}

export interface YouTubeUploadInput {
  sessionUrl: string;
  accessToken: string;
  mimeType: string;
  sizeBytes: number;
  body: ReadableStream;
  fetcher?: typeof fetch;
}

/** Sends the clip stream to a YouTube upload session. */
export async function uploadYouTubeVideo({
  sessionUrl,
  accessToken,
  mimeType,
  sizeBytes,
  body,
  fetcher = fetch,
}: YouTubeUploadInput): Promise<{ videoId: string }> {
  let response: Response;
  try {
    response = await fetcher(sessionUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': mimeType,
        'Content-Length': String(sizeBytes),
      },
      body,
    });
  } catch {
    throw new YouTubeUploadError(
      'Could not reach YouTube to upload the clip. Check YouTube before trying again.',
      502,
      true,
    );
  }
  if (response.status === 401) {
    throw youtubeUnauthorizedUploadError();
  }
  if (!response.ok) {
    const uncertain = response.status >= 500 || response.status === 408;
    throw new YouTubeUploadError(
      uncertain
        ? 'YouTube did not accept the clip upload. Check YouTube before trying again.'
        : 'YouTube did not accept the clip upload. Try again.',
      502,
      uncertain,
    );
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const videoId = typeof data?.id === 'string' ? data.id.trim() : '';
  if (!videoId) {
    throw new YouTubeUploadError(
      'YouTube did not return the posted video. Check YouTube before trying again.',
      502,
      true,
    );
  }
  return { videoId };
}

export const TIKTOK_OAUTH_SCOPES = [
  'user.info.basic',
  'user.info.profile',
  'video.publish',
] as const;
export const INSTAGRAM_OAUTH_SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
] as const;
export const X_OAUTH_SCOPES = [
  'tweet.read',
  'tweet.write',
  'users.read',
  'offline.access',
  'media.write',
] as const;

const TIKTOK_AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TIKTOK_TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const TIKTOK_USER_INFO_URL =
  'https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name,username';
const TIKTOK_CREATOR_INFO_URL =
  'https://open.tiktokapis.com/v2/post/publish/creator_info/query/';
const TIKTOK_VIDEO_INIT_URL = 'https://open.tiktokapis.com/v2/post/publish/video/init/';
const TIKTOK_VIDEO_STATUS_URL = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';
const INSTAGRAM_AUTH_URL = 'https://www.facebook.com/v27.0/dialog/oauth';
const INSTAGRAM_GRAPH_BASE = 'https://graph.facebook.com/v27.0';
const X_AUTH_URL = 'https://x.com/i/oauth2/authorize';
const X_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const X_USERS_ME_URL = 'https://api.x.com/2/users/me';
const X_MEDIA_UPLOAD_BASE = 'https://api.x.com/2/media/upload';
const X_TWEETS_URL = 'https://api.x.com/2/tweets';

export function getPublishProviderScopes(
  providerId: PublishProviderId,
): readonly string[] {
  if (providerId === 'youtube') return YOUTUBE_OAUTH_SCOPES;
  if (providerId === 'tiktok') return TIKTOK_OAUTH_SCOPES;
  if (providerId === 'instagram') return INSTAGRAM_OAUTH_SCOPES;
  return X_OAUTH_SCOPES;
}

export function hasPublishProviderScopes(
  providerId: PublishProviderId,
  scopes: string[],
): boolean {
  const required = getPublishProviderScopes(providerId);
  return required.every((scope) => scopes.includes(scope));
}

export function buildPublishAuthorizeUrl(
  providerId: PublishProviderId,
  input: YouTubeAuthorizeInput,
): string {
  if (providerId === 'youtube') return buildYouTubeAuthorizeUrl(input);
  if (providerId === 'tiktok') {
    const url = new URL(TIKTOK_AUTH_URL);
    url.searchParams.set('client_key', input.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', TIKTOK_OAUTH_SCOPES.join(','));
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    return url.toString();
  }
  if (providerId === 'instagram') {
    const configId = input.configId?.trim() ?? '';
    if (!configId) {
      throw new Error('Instagram login is not configured correctly on this host.');
    }
    const url = new URL(INSTAGRAM_AUTH_URL);
    url.searchParams.set('client_id', input.clientId);
    url.searchParams.set('config_id', configId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', input.state);
    url.searchParams.set('display', 'popup');
    url.searchParams.set('prompt', 'login');
    return url.toString();
  }
  const url = new URL(X_AUTH_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', X_OAUTH_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

interface ProviderTokenMessages {
  network: string;
  failure: string;
  invalidGrant: string;
}

async function postProviderToken(
  url: string,
  body: URLSearchParams,
  fetcher: typeof fetch,
  messages: ProviderTokenMessages,
  extraHeaders: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        ...extraHeaders,
      },
      body,
    });
  } catch {
    throw new PublishOAuthError(messages.network);
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !data) {
    const errorCode = typeof data?.error === 'string' ? data.error : '';
    if (errorCode === 'invalid_grant' || errorCode === 'invalid_grant_type') {
      throw new PublishOAuthError(messages.invalidGrant, 'reauth_required');
    }
    throw new PublishOAuthError(messages.failure);
  }
  if (typeof data.error === 'string' && data.error && data.error !== 'ok') {
    if (data.error === 'invalid_grant') {
      throw new PublishOAuthError(messages.invalidGrant, 'reauth_required');
    }
    throw new PublishOAuthError(messages.failure);
  }
  return data;
}

function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const encoded = new TextEncoder().encode(`${clientId}:${clientSecret}`);
  let binary = '';
  for (const byte of encoded) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

async function fetchProviderJson(
  url: string,
  init: RequestInit,
  fetcher: typeof fetch,
  networkMessage: string,
  failureMessage: string,
  unauthorizedMessage?: string,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, init);
  } catch {
    throw new PublishOAuthError(networkMessage);
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 401) {
    throw new PublishOAuthError(unauthorizedMessage || failureMessage, 'reauth_required');
  }
  if (!response.ok || !data) {
    throw new PublishOAuthError(failureMessage);
  }
  return data;
}

export interface ExchangePublishCodeInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
}

export interface PublishProviderAuth {
  tokens: YouTubeTokens;
  identity: YouTubeChannelIdentity;
}

async function exchangeTikTokCode(input: ExchangePublishCodeInput): Promise<YouTubeTokens> {
  const fetcher = input.fetcher ?? fetch;
  const body = new URLSearchParams({
    client_key: input.clientId,
    client_secret: input.clientSecret,
    code: input.code,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri,
  });
  const data = await postProviderToken(TIKTOK_TOKEN_URL, body, fetcher, {
    network: 'Could not reach TikTok. Check the connection and try again.',
    failure: 'TikTok did not finish the connection. Try again.',
    invalidGrant: 'The TikTok sign-in expired. Try connecting again.',
  });
  const tokens = parseYouTubeTokenData(data, Date.now());
  if (!tokens) throw new PublishOAuthError('TikTok did not return an access token. Try again.');
  return tokens;
}

async function fetchTikTokIdentity(
  accessToken: string,
  fetcher: typeof fetch,
): Promise<YouTubeChannelIdentity> {
  const data = await fetchProviderJson(
    TIKTOK_USER_INFO_URL,
    {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    },
    fetcher,
    'Could not reach TikTok. Check the connection and try again.',
    'TikTok did not return the account details. Try again.',
    'TikTok did not accept the connection. Try connecting again.',
  );
  const user =
    data.data && typeof data.data === 'object' && (data.data as { user?: unknown }).user
      ? ((data.data as { user: unknown }).user as Record<string, unknown>)
      : null;
  const openId = user && typeof user.open_id === 'string' ? user.open_id.trim() : '';
  if (!user || !openId) {
    throw new PublishOAuthError('No TikTok account was found for that sign-in.');
  }
  const username = cleanLabel(user.username, 80);
  return {
    providerAccountId: openId.slice(0, 128),
    displayName: cleanLabel(user.display_name, 80) || username || 'TikTok account',
    handle: username ? `@${username}` : null,
    avatarUrl: pickHttpsUrl(user.avatar_url),
  };
}

async function exchangeXCode(input: ExchangePublishCodeInput): Promise<YouTubeTokens> {
  const fetcher = input.fetcher ?? fetch;
  const body = new URLSearchParams({
    code: input.code,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  const data = await postProviderToken(
    X_TOKEN_URL,
    body,
    fetcher,
    {
      network: 'Could not reach X. Check the connection and try again.',
      failure: 'X did not finish the connection. Try again.',
      invalidGrant: 'The X sign-in expired. Try connecting again.',
    },
    { Authorization: encodeBasicAuth(input.clientId, input.clientSecret) },
  );
  const tokens = parseYouTubeTokenData(data, Date.now());
  if (!tokens) throw new PublishOAuthError('X did not return an access token. Try again.');
  return tokens;
}

async function fetchXIdentity(
  accessToken: string,
  fetcher: typeof fetch,
): Promise<YouTubeChannelIdentity> {
  const data = await fetchProviderJson(
    X_USERS_ME_URL,
    {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    },
    fetcher,
    'Could not reach X. Check the connection and try again.',
    'X did not return the account details. Try again.',
    'X did not accept the connection. Try connecting again.',
  );
  const user =
    data.data && typeof data.data === 'object' ? (data.data as Record<string, unknown>) : null;
  const id = user && typeof user.id === 'string' ? user.id.trim() : '';
  if (!user || !id) throw new PublishOAuthError('No X account was found for that sign-in.');
  const username = cleanLabel(user.username, 80);
  return {
    providerAccountId: id.slice(0, 128),
    displayName: cleanLabel(user.name, 80) || username || 'X account',
    handle: username ? `@${username}` : null,
    avatarUrl: pickHttpsUrl(user.profile_image_url),
  };
}

async function exchangeInstagram(
  input: ExchangePublishCodeInput,
): Promise<PublishProviderAuth> {
  const fetcher = input.fetcher ?? fetch;
  const tokenUrl = new URL(`${INSTAGRAM_GRAPH_BASE}/oauth/access_token`);
  tokenUrl.searchParams.set('client_id', input.clientId);
  tokenUrl.searchParams.set('redirect_uri', input.redirectUri);
  tokenUrl.searchParams.set('client_secret', input.clientSecret);
  tokenUrl.searchParams.set('code', input.code);
  const tokenData = await fetchProviderJson(
    tokenUrl.toString(),
    { method: 'GET', headers: { Accept: 'application/json' } },
    fetcher,
    'Could not reach Instagram. Check the connection and try again.',
    'Instagram did not finish the connection. Try again.',
  );
  const accessToken = typeof tokenData.access_token === 'string' ? tokenData.access_token.trim() : '';
  if (!accessToken) throw new PublishOAuthError('Instagram did not return an access token. Try again.');
  const expiresIn = Number(tokenData.expires_in);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + Math.round(expiresIn * 1000) : null;

  const permissionsUrl = new URL(`${INSTAGRAM_GRAPH_BASE}/me/permissions`);
  permissionsUrl.searchParams.set('access_token', accessToken);
  const permissionsData = await fetchProviderJson(
    permissionsUrl.toString(),
    { method: 'GET', headers: { Accept: 'application/json' } },
    fetcher,
    'Could not reach Instagram. Check the connection and try again.',
    'Instagram did not return the account permissions. Try again.',
    'Instagram did not accept the connection. Try connecting again.',
  );
  const permissions = Array.isArray(permissionsData.data) ? permissionsData.data : [];
  const grantedScopes: string[] = [];
  for (const raw of permissions) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (entry.status !== 'granted' || typeof entry.permission !== 'string') continue;
    const permission = entry.permission.trim();
    if (permission && !grantedScopes.includes(permission)) grantedScopes.push(permission);
  }
  if (!hasPublishProviderScopes('instagram', grantedScopes)) {
    throw new PublishOAuthError(getPublishScopeMessage('instagram'));
  }

  const accountsUrl = new URL(`${INSTAGRAM_GRAPH_BASE}/me/assigned_instagram_accounts`);
  accountsUrl.searchParams.set('fields', 'id,username');
  accountsUrl.searchParams.set('access_token', accessToken);
  const accountsData = await fetchProviderJson(
    accountsUrl.toString(),
    { method: 'GET', headers: { Accept: 'application/json' } },
    fetcher,
    'Could not reach Instagram. Check the connection and try again.',
    'Instagram did not return your Instagram accounts. Try again.',
    'Instagram did not accept the connection. Try connecting again.',
  );
  const accounts = Array.isArray(accountsData.data) ? accountsData.data : [];
  for (const raw of accounts) {
    if (!raw || typeof raw !== 'object') continue;
    const account = raw as Record<string, unknown>;
    const igId = typeof account.id === 'string' ? account.id.trim() : '';
    if (!igId) continue;
    const username = cleanLabel(account.username, 80);
    return {
      tokens: {
        accessToken,
        refreshToken: null,
        expiresAt,
        scopes: grantedScopes.slice(0, 20),
      },
      identity: {
        providerAccountId: igId.slice(0, 128),
        displayName: username || 'Instagram account',
        handle: username ? `@${username}` : null,
        avatarUrl: null,
      },
    };
  }
  throw new PublishOAuthError('No Instagram professional account is shared with this app.');
}

export function getPublishScopeMessage(providerId: PublishProviderId): string {
  if (providerId === 'youtube') return 'Allow YouTube upload and channel access to connect.';
  return `Allow ${getPublishProviderLabel(providerId)} posting access to connect.`;
}

function assertProviderScopes(providerId: PublishProviderId, tokens: YouTubeTokens): void {
  if (!hasPublishProviderScopes(providerId, tokens.scopes)) {
    throw new PublishOAuthError(getPublishScopeMessage(providerId));
  }
}

export async function exchangePublishProviderCode(
  providerId: PublishProviderId,
  input: ExchangePublishCodeInput,
): Promise<PublishProviderAuth> {
  const fetcher = input.fetcher ?? fetch;
  if (providerId === 'youtube') {
    const tokens = await exchangeYouTubeCode(input);
    assertProviderScopes(providerId, tokens);
    const identity = await fetchYouTubeChannel(tokens.accessToken, fetcher);
    return { tokens, identity };
  }
  if (providerId === 'tiktok') {
    const tokens = await exchangeTikTokCode(input);
    assertProviderScopes(providerId, tokens);
    const identity = await fetchTikTokIdentity(tokens.accessToken, fetcher);
    return { tokens, identity };
  }
  if (providerId === 'x') {
    const tokens = await exchangeXCode(input);
    assertProviderScopes(providerId, tokens);
    const identity = await fetchXIdentity(tokens.accessToken, fetcher);
    return { tokens, identity };
  }
  const auth = await exchangeInstagram(input);
  assertProviderScopes(providerId, auth.tokens);
  return auth;
}

export async function refreshPublishProviderToken(
  providerId: PublishProviderId,
  input: RefreshYouTubeTokenInput,
): Promise<YouTubeTokens> {
  if (providerId === 'youtube') return refreshYouTubeAccessToken(input);
  const fetcher = input.fetcher ?? fetch;
  const now = input.now ?? Date.now();
  if (providerId === 'instagram') {
    throw new PublishOAuthError(
      'The Instagram connection expired. Connect the account again.',
      'reauth_required',
    );
  }
  if (providerId === 'tiktok') {
    const body = new URLSearchParams({
      client_key: input.clientId,
      client_secret: input.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
    });
    const data = await postProviderToken(TIKTOK_TOKEN_URL, body, fetcher, {
      network: 'Could not reach TikTok to refresh the connection. Try again.',
      failure: 'TikTok did not refresh the connection. Try again.',
      invalidGrant: 'The TikTok connection expired. Connect the account again.',
    });
    const tokens = parseYouTubeTokenData(data, now);
    if (!tokens) throw new PublishOAuthError('TikTok did not return a new access token. Try again.');
    return tokens;
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
  });
  const data = await postProviderToken(
    X_TOKEN_URL,
    body,
    fetcher,
    {
      network: 'Could not reach X to refresh the connection. Try again.',
      failure: 'X did not refresh the connection. Try again.',
      invalidGrant: 'The X connection expired. Connect the account again.',
    },
    { Authorization: encodeBasicAuth(input.clientId, input.clientSecret) },
  );
  const tokens = parseYouTubeTokenData(data, now);
  if (!tokens) throw new PublishOAuthError('X did not return a new access token. Try again.');
  return tokens;
}

class ByteStreamReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  private done = false;

  constructor(stream: ReadableStream) {
    this.reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  }

  async readChunk(size: number): Promise<Uint8Array<ArrayBuffer> | null> {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    while (total < size) {
      if (this.buffer.byteLength > 0) {
        const take = Math.min(size - total, this.buffer.byteLength);
        const piece = this.buffer.subarray(0, take);
        parts.push(piece);
        this.buffer = this.buffer.subarray(take);
        total += take;
        continue;
      }
      if (this.done) break;
      const { done, value } = await this.reader.read();
      if (done) {
        this.done = true;
        break;
      }
      if (value && value.byteLength > 0) {
        const copy = new Uint8Array(value.byteLength);
        copy.set(value);
        this.buffer = copy;
      }
    }
    if (total === 0) return null;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }
}

export type PublishPollSleep = (ms: number) => Promise<void>;

const defaultPublishPollSleep: PublishPollSleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const TIKTOK_PROCESSING_POLL_ATTEMPTS = 30;
export const TIKTOK_PROCESSING_POLL_INTERVAL_MS = 2_000;
export const INSTAGRAM_PROCESSING_POLL_ATTEMPTS = 24;
export const INSTAGRAM_PROCESSING_POLL_INTERVAL_MS = 5_000;
export const X_PROCESSING_POLL_ATTEMPTS = 24;
export const X_PROCESSING_POLL_DEFAULT_INTERVAL_MS = 5_000;
export const X_PROCESSING_POLL_MAX_INTERVAL_MS = 20_000;
export const X_PROCESSING_POLL_MAX_WINDOW_MS = 120_000;

export interface PublishUploadResult {
  videoId: string;
  videoUrl: string;
}

export interface UploadTikTokVideoInput {
  accessToken: string;
  title: string;
  privacy?: PublishPostPrivacy | null;
  mimeType: string;
  sizeBytes: number;
  durationSeconds?: number | null;
  body: ReadableStream;
  username?: string | null;
  fetcher?: typeof fetch;
  sleep?: PublishPollSleep;
}

export interface TikTokCreatorInfo {
  privacyLevelOptions: string[];
  maxVideoPostDurationSec: number | null;
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
}

export async function fetchTikTokCreatorInfo(
  accessToken: string,
  fetcher: typeof fetch = fetch,
): Promise<TikTokCreatorInfo> {
  let creatorResponse: Response;
  try {
    creatorResponse = await fetcher(TIKTOK_CREATOR_INFO_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
    });
  } catch {
    throw new PublishUploadError('Could not reach TikTok to check the account. Try again.', 502);
  }
  if (creatorResponse.status === 401) {
    throw new PublishUploadError('TikTok did not accept the connection. Connect the account again.', 401);
  }
  if (!creatorResponse.ok) {
    throw new PublishUploadError('TikTok did not return the account settings. Try again.', 502);
  }
  const creatorData = (await creatorResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const creatorError = creatorData?.error;
  if (
    creatorError &&
    typeof creatorError === 'object' &&
    typeof (creatorError as Record<string, unknown>).code === 'string' &&
    (creatorError as Record<string, unknown>).code !== 'ok'
  ) {
    throw new PublishUploadError('TikTok did not allow this account to post. Try again.', 400);
  }
  const creatorPayload = creatorData?.data && typeof creatorData.data === 'object'
    ? (creatorData.data as Record<string, unknown>)
    : null;
  if (!creatorPayload) {
    throw new PublishUploadError('TikTok did not return the account settings. Try again.', 502);
  }
  const privacyLevelOptions = Array.isArray(creatorPayload.privacy_level_options)
    ? creatorPayload.privacy_level_options
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  const maxDuration = Number(creatorPayload.max_video_post_duration_sec);
  return {
    privacyLevelOptions: [...new Set(privacyLevelOptions)],
    maxVideoPostDurationSec:
      Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : null,
    commentDisabled: creatorPayload.comment_disabled === true,
    duetDisabled: creatorPayload.duet_disabled === true,
    stitchDisabled: creatorPayload.stitch_disabled === true,
  };
}

function tiktokPrivacyLevel(privacy: PublishPostPrivacy | null | undefined): string {
  return privacy === 'public' ? 'PUBLIC_TO_EVERYONE' : 'SELF_ONLY';
}

/** Maps TikTok creator info levels to the privacy choices Clutch can post. */
export function mapTikTokPrivacyOptions(
  privacyLevelOptions: readonly string[],
): PublishPrivacyOption[] {
  return getPublishPrivacyOptions('tiktok').filter((option) =>
    privacyLevelOptions.includes(tiktokPrivacyLevel(option.value)),
  );
}

export async function uploadTikTokVideo({
  accessToken,
  title,
  privacy = 'private',
  mimeType,
  sizeBytes,
  durationSeconds,
  body,
  username,
  fetcher = fetch,
  sleep = defaultPublishPollSleep,
}: UploadTikTokVideoInput): Promise<PublishUploadResult> {
  const creatorInfo = await fetchTikTokCreatorInfo(accessToken, fetcher);
  const privacyLevel = tiktokPrivacyLevel(privacy);
  if (!creatorInfo.privacyLevelOptions.includes(privacyLevel)) {
    throw new PublishUploadError(
      `TikTok does not allow ${privacy === 'public' ? 'public' : 'private'} posts for this account. Choose another privacy setting.`,
      400,
    );
  }
  const maxDuration = creatorInfo.maxVideoPostDurationSec;
  if (maxDuration === null) {
    throw new PublishUploadError(PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE, 502);
  }
  if (
    typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > maxDuration
  ) {
    throw new PublishUploadError(
      `This clip is longer than TikTok allows for this account. Export a clip of ${tiktokLimitSeconds(maxDuration)} seconds or less and try again.`,
      400,
    );
  }
  const { commentDisabled: disableComment, duetDisabled: disableDuet, stitchDisabled: disableStitch } =
    creatorInfo;
  const singleChunk = sizeBytes <= 64 * 1024 * 1024;
  const chunkSize =
    singleChunk ? Math.max(1, sizeBytes) : 10 * 1024 * 1024;
  const totalChunkCount = singleChunk
    ? 1
    : Math.max(1, Math.floor(sizeBytes / chunkSize));
  let initResponse: Response;
  try {
    initResponse = await fetcher(TIKTOK_VIDEO_INIT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: cleanPublishCaption(title, 2200),
          privacy_level: privacyLevel,
          disable_comment: disableComment,
          disable_duet: disableDuet,
          disable_stitch: disableStitch,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: sizeBytes,
          chunk_size: chunkSize,
          total_chunk_count: totalChunkCount,
        },
      }),
    });
  } catch {
    throw new PublishUploadError('Could not reach TikTok to start the upload. Try again.', 502);
  }
  if (initResponse.status === 401) {
    throw new PublishUploadError('TikTok did not accept the connection. Connect the account again.', 401);
  }
  if (!initResponse.ok) {
    throw new PublishUploadError('TikTok did not start the upload. Try again.', 502);
  }
  const initData = (await initResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const initPayload = initData?.data && typeof initData.data === 'object'
    ? (initData.data as Record<string, unknown>)
    : null;
  const publishId = initPayload && typeof initPayload.publish_id === 'string' ? initPayload.publish_id.trim() : '';
  const uploadUrlRaw = initPayload && typeof initPayload.upload_url === 'string' ? initPayload.upload_url.trim() : '';
  let uploadUrl: URL | null = null;
  try {
    uploadUrl = uploadUrlRaw ? new URL(uploadUrlRaw) : null;
  } catch {
    uploadUrl = null;
  }
  if (
    !publishId ||
    !uploadUrl ||
    uploadUrl.protocol !== 'https:' ||
    (uploadUrl.hostname !== 'tiktokapis.com' && !uploadUrl.hostname.endsWith('.tiktokapis.com'))
  ) {
    throw new PublishUploadError('TikTok did not return a valid upload link. Try again.', 502);
  }

  const stream = new ByteStreamReader(body);
  let offset = 0;
  for (let chunkIndex = 0; chunkIndex < totalChunkCount; chunkIndex += 1) {
    const lastChunk = chunkIndex === totalChunkCount - 1;
    const chunk = await stream.readChunk(lastChunk ? sizeBytes - offset : chunkSize);
    if (!chunk) {
      throw new PublishUploadError('The uploaded clip ended early. Upload it again.', 502);
    }
    const last = offset + chunk.byteLength - 1;
    let chunkResponse: Response;
    try {
      chunkResponse = await fetcher(uploadUrl.toString(), {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(chunk.byteLength),
          'Content-Range': `bytes ${offset}-${last}/${sizeBytes}`,
        },
        body: chunk,
      });
    } catch {
      throw new PublishUploadError(
        'Could not reach TikTok to upload the clip. Check TikTok before trying again.',
        502,
        true,
      );
    }
    if (!chunkResponse.ok) {
      const uncertain = chunkResponse.status >= 500 || chunkResponse.status === 408;
      throw new PublishUploadError(
        uncertain
          ? 'TikTok did not accept the clip upload. Check TikTok before trying again.'
          : 'TikTok did not accept the clip upload. Try again.',
        502,
        uncertain,
      );
    }
    offset += chunk.byteLength;
  }
  if (offset !== sizeBytes) {
    throw new PublishUploadError('The uploaded clip ended early. Upload it again.', 502);
  }

  let status = '';
  let postId = '';
  for (let attemptIndex = 0; attemptIndex < TIKTOK_PROCESSING_POLL_ATTEMPTS; attemptIndex += 1) {
    let statusResponse: Response;
    try {
      statusResponse = await fetcher(TIKTOK_VIDEO_STATUS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({ publish_id: publishId }),
      });
    } catch {
      throw new PublishUploadError(
        'Could not check the TikTok upload. Check TikTok before trying again.',
        502,
        true,
      );
    }
    if (statusResponse.status === 401) {
      throw new PublishUploadError(
        'TikTok did not accept the connection. Connect the account again.',
        401,
        true,
      );
    }
    if (!statusResponse.ok) {
      throw new PublishUploadError(
        'Could not check the TikTok upload. Check TikTok before trying again.',
        502,
        true,
      );
    }
    const statusData = (await statusResponse.json().catch(() => null)) as Record<string, unknown> | null;
    const payload = statusData?.data && typeof statusData.data === 'object'
      ? (statusData.data as Record<string, unknown>)
      : null;
    status = payload && typeof payload.status === 'string' ? payload.status : '';
    const availableIds = payload?.publicaly_available_post_id;
    if (Array.isArray(availableIds) && availableIds.length > 0) {
      postId = String(availableIds[0] || '').trim();
    }
    if (status === 'PUBLISH_COMPLETE') break;
    if (status === 'FAILED') {
      throw new PublishUploadError('TikTok could not publish the clip. Try again.', 502);
    }
    if (attemptIndex < TIKTOK_PROCESSING_POLL_ATTEMPTS - 1) {
      await sleep(TIKTOK_PROCESSING_POLL_INTERVAL_MS);
    }
  }
  if (status !== 'PUBLISH_COMPLETE') {
    throw new PublishUploadError(
      'TikTok is still processing the clip. Check TikTok before trying again.',
      502,
      true,
    );
  }
  const handle = username?.replace(/^@/, '');
  const videoUrl = postId && handle
    ? `https://www.tiktok.com/@${encodeURIComponent(handle)}/video/${encodeURIComponent(postId)}`
    : handle
      ? `https://www.tiktok.com/@${encodeURIComponent(handle)}`
      : 'https://www.tiktok.com/';
  return { videoId: postId || publishId, videoUrl };
}

export interface UploadInstagramReelInput {
  accessToken: string;
  igUserId: string;
  title: string;
  mimeType: string;
  sizeBytes: number;
  body: ReadableStream;
  fetcher?: typeof fetch;
  sleep?: PublishPollSleep;
}

export async function uploadInstagramReel({
  accessToken,
  igUserId,
  title,
  mimeType,
  sizeBytes,
  body,
  fetcher = fetch,
  sleep = defaultPublishPollSleep,
}: UploadInstagramReelInput): Promise<PublishUploadResult> {
  const base = `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(igUserId)}`;
  let containerResponse: Response;
  try {
    containerResponse = await fetcher(`${base}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        media_type: 'REELS',
        upload_type: 'resumable',
        caption: cleanPublishCaption(title, 2200),
      }),
    });
  } catch {
    throw new PublishUploadError('Could not reach Instagram to start the upload. Try again.', 502);
  }
  if (containerResponse.status === 401) {
    throw new PublishUploadError('Instagram did not accept the connection. Connect the account again.', 401);
  }
  if (!containerResponse.ok) {
    throw new PublishUploadError('Instagram did not start the upload. Try again.', 502);
  }
  const containerData = (await containerResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const containerId = typeof containerData?.id === 'string' ? containerData.id.trim() : '';
  const rawUri = typeof containerData?.uri === 'string' ? containerData.uri.trim() : '';
  let uploadUri: URL | null = null;
  try {
    uploadUri = rawUri ? new URL(rawUri) : null;
  } catch {
    uploadUri = null;
  }
  if (
    !containerId ||
    !uploadUri ||
    uploadUri.protocol !== 'https:' ||
    uploadUri.hostname !== 'rupload.facebook.com' ||
    !uploadUri.pathname.startsWith('/ig-api-upload/')
  ) {
    throw new PublishUploadError('Instagram did not return a valid upload link. Try again.', 502);
  }

  let uploadResponse: Response;
  try {
    uploadResponse = await fetcher(uploadUri.toString(), {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${accessToken}`,
        offset: '0',
        file_size: String(sizeBytes),
        'Content-Type': mimeType,
      },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
  } catch {
    throw new PublishUploadError('Could not reach Instagram to upload the clip. Try again.', 502);
  }
  if (uploadResponse.status === 401) {
    throw new PublishUploadError('Instagram did not accept the connection. Connect the account again.', 401);
  }
  if (!uploadResponse.ok) {
    throw new PublishUploadError('Instagram did not accept the clip upload. Try again.', 502);
  }

  let ready = false;
  for (let attemptIndex = 0; attemptIndex < INSTAGRAM_PROCESSING_POLL_ATTEMPTS; attemptIndex += 1) {
    let statusResponse: Response;
    try {
      statusResponse = await fetcher(
        `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(containerId)}?fields=status_code`,
        {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        },
      );
    } catch {
      throw new PublishUploadError(
        'Could not check the Instagram upload. Check Instagram before trying again.',
        502,
        true,
      );
    }
    if (statusResponse.status === 401) {
      throw new PublishUploadError(
        'Instagram did not accept the connection. Connect the account again.',
        401,
        true,
      );
    }
    if (!statusResponse.ok) {
      throw new PublishUploadError(
        'Could not check the Instagram upload. Check Instagram before trying again.',
        502,
        true,
      );
    }
    const statusData = (await statusResponse.json().catch(() => null)) as Record<string, unknown> | null;
    const statusCode = typeof statusData?.status_code === 'string' ? statusData.status_code : '';
    if (statusCode === 'FINISHED') {
      ready = true;
      break;
    }
    if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
      throw new PublishUploadError('Instagram could not process the clip. Try again.', 502);
    }
    if (attemptIndex < INSTAGRAM_PROCESSING_POLL_ATTEMPTS - 1) {
      await sleep(INSTAGRAM_PROCESSING_POLL_INTERVAL_MS);
    }
  }
  if (!ready) {
    throw new PublishUploadError(
      'Instagram is still processing the clip. Check Instagram before trying again.',
      502,
      true,
    );
  }

  let publishResponse: Response;
  try {
    publishResponse = await fetcher(`${base}/media_publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ creation_id: containerId }),
    });
  } catch {
    throw new PublishUploadError(
      'Could not reach Instagram to publish the clip. Check Instagram before trying again.',
      502,
      true,
    );
  }
  if (publishResponse.status === 401) {
    throw new PublishUploadError(
      'Instagram did not accept the connection. Connect the account again.',
      401,
      true,
    );
  }
  if (!publishResponse.ok) {
    throw new PublishUploadError(
      'Instagram did not publish the clip. Check Instagram before trying again.',
      publishResponse.status >= 500 ? 502 : 400,
      publishResponse.status >= 500,
    );
  }
  const publishData = (await publishResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const mediaId = typeof publishData?.id === 'string' ? publishData.id.trim() : '';
  if (!mediaId) {
    throw new PublishUploadError(
      'Instagram did not return the posted reel. Check Instagram before trying again.',
      502,
      true,
    );
  }
  let videoUrl = 'https://www.instagram.com/';
  try {
    const permalinkResponse = await fetcher(
      `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(mediaId)}?fields=permalink`,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } },
    );
    if (permalinkResponse.ok) {
      const permalinkData = (await permalinkResponse.json().catch(() => null)) as Record<string, unknown> | null;
      const permalink = typeof permalinkData?.permalink === 'string' ? permalinkData.permalink : '';
      if (permalink) {
        const parsed = new URL(permalink);
        if (
          parsed.protocol === 'https:' &&
          (parsed.hostname === 'instagram.com' || parsed.hostname.endsWith('.instagram.com'))
        ) {
          videoUrl = parsed.toString();
        }
      }
    }
  } catch {
    // Use the Instagram home link when the permalink lookup fails.
  }
  return { videoId: mediaId, videoUrl };
}

export interface UploadXVideoInput {
  accessToken: string;
  title: string;
  mimeType: string;
  sizeBytes: number;
  body: ReadableStream;
  fetcher?: typeof fetch;
  sleep?: PublishPollSleep;
}

export async function uploadXVideo({
  accessToken,
  title,
  mimeType,
  sizeBytes,
  body,
  fetcher = fetch,
  sleep = defaultPublishPollSleep,
}: UploadXVideoInput): Promise<PublishUploadResult> {
  let initResponse: Response;
  try {
    initResponse = await fetcher(`${X_MEDIA_UPLOAD_BASE}/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        media_type: mimeType,
        total_bytes: sizeBytes,
        media_category: 'tweet_video',
      }),
    });
  } catch {
    throw new PublishUploadError('Could not reach X to start the upload. Try again.', 502);
  }
  if (initResponse.status === 401) {
    throw new PublishUploadError('X did not accept the connection. Connect the account again.', 401);
  }
  if (!initResponse.ok) {
    throw new PublishUploadError('X did not start the upload. Try again.', 502);
  }
  const initData = (await initResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const initPayload = initData?.data && typeof initData.data === 'object'
    ? (initData.data as Record<string, unknown>)
    : null;
  const mediaId = initPayload && typeof initPayload.id === 'string' ? initPayload.id.trim() : '';
  if (!mediaId) {
    throw new PublishUploadError('X did not return a valid upload session. Try again.', 502);
  }

  const chunkSize = 4 * 1024 * 1024;
  const stream = new ByteStreamReader(body);
  let segmentIndex = 0;
  for (;;) {
    const chunk = await stream.readChunk(chunkSize);
    if (!chunk) break;
    const form = new FormData();
    form.set('segment_index', String(segmentIndex));
    form.set('media', new Blob([chunk], { type: mimeType }), 'clip.mp4');
    let appendResponse: Response;
    try {
      appendResponse = await fetcher(
        `${X_MEDIA_UPLOAD_BASE}/${encodeURIComponent(mediaId)}/append`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` },
          body: form,
        },
      );
    } catch {
      throw new PublishUploadError('Could not reach X to upload the clip. Try again.', 502);
    }
    if (appendResponse.status === 401) {
      throw new PublishUploadError('X did not accept the connection. Connect the account again.', 401);
    }
    if (!appendResponse.ok) {
      throw new PublishUploadError('X did not accept the clip upload. Try again.', 502);
    }
    segmentIndex += 1;
  }

  let finalizeResponse: Response;
  try {
    finalizeResponse = await fetcher(
      `${X_MEDIA_UPLOAD_BASE}/${encodeURIComponent(mediaId)}/finalize`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      },
    );
  } catch {
    throw new PublishUploadError('Could not finish the X upload. Try again.', 502);
  }
  if (finalizeResponse.status === 401) {
    throw new PublishUploadError('X did not accept the connection. Connect the account again.', 401);
  }
  if (!finalizeResponse.ok) {
    throw new PublishUploadError('X did not accept the clip upload. Try again.', 502);
  }
  const finalizeData = (await finalizeResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const finalizePayload = finalizeData?.data && typeof finalizeData.data === 'object'
    ? (finalizeData.data as Record<string, unknown>)
    : null;
  const processing = finalizePayload?.processing_info && typeof finalizePayload.processing_info === 'object'
    ? (finalizePayload.processing_info as Record<string, unknown>)
    : null;
  if (processing) {
    let ready = false;
    let state = typeof processing.state === 'string' ? processing.state : '';
    const readCheckAfterMs = (info: Record<string, unknown>, fallbackMs: number): number => {
      const checkAfter = Number(info.check_after_secs);
      if (!Number.isFinite(checkAfter) || checkAfter <= 0) return fallbackMs;
      return Math.min(
        Math.max(Math.round(checkAfter * 1000), 1_000),
        X_PROCESSING_POLL_MAX_INTERVAL_MS,
      );
    };
    let waitMs = readCheckAfterMs(
      processing,
      X_PROCESSING_POLL_DEFAULT_INTERVAL_MS,
    );
    const pollDeadline = Date.now() + X_PROCESSING_POLL_MAX_WINDOW_MS;
    for (let attemptIndex = 0; attemptIndex < X_PROCESSING_POLL_ATTEMPTS; attemptIndex += 1) {
      if (state === 'succeeded') {
        ready = true;
        break;
      }
      if (state === 'failed') {
        throw new PublishUploadError('X could not process the clip. Try again.', 502);
      }
      if (attemptIndex === X_PROCESSING_POLL_ATTEMPTS - 1) break;
      const remainingMs = pollDeadline - Date.now();
      if (remainingMs <= 0) break;
      await sleep(Math.min(waitMs, remainingMs));
      let statusResponse: Response;
      try {
        statusResponse = await fetcher(
          `${X_MEDIA_UPLOAD_BASE}?command=STATUS&media_id=${encodeURIComponent(mediaId)}`,
          { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } },
        );
      } catch {
        throw new PublishUploadError(
          'Could not check the X upload. Check X before trying again.',
          502,
          true,
        );
      }
      if (!statusResponse.ok) {
        throw new PublishUploadError(
          'Could not check the X upload. Check X before trying again.',
          statusResponse.status === 401 ? 401 : 502,
          true,
        );
      }
      const statusData = (await statusResponse.json().catch(() => null)) as Record<string, unknown> | null;
      const statusPayload = statusData?.data && typeof statusData.data === 'object'
        ? (statusData.data as Record<string, unknown>)
        : null;
      const nextInfo = statusPayload?.processing_info && typeof statusPayload.processing_info === 'object'
        ? (statusPayload.processing_info as Record<string, unknown>)
        : null;
      if (nextInfo) {
        state = typeof nextInfo.state === 'string' ? nextInfo.state : state;
        waitMs = readCheckAfterMs(nextInfo, waitMs);
      }
      if (state === 'failed') {
        throw new PublishUploadError('X could not process the clip. Try again.', 502);
      }
      if (state === 'succeeded') {
        ready = true;
        break;
      }
    }
    if (!ready) {
      throw new PublishUploadError(
        'X is still processing the clip. Check X before trying again.',
        502,
        true,
      );
    }
  }

  let tweetResponse: Response;
  try {
    tweetResponse = await fetcher(X_TWEETS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        text: cleanPublishCaption(title, 280),
        media: { media_ids: [mediaId] },
      }),
    });
  } catch {
    throw new PublishUploadError(
      'Could not reach X to publish the clip. Check X before trying again.',
      502,
      true,
    );
  }
  if (tweetResponse.status === 401) {
    throw new PublishUploadError(
      'X did not accept the connection. Connect the account again.',
      401,
      true,
    );
  }
  if (!tweetResponse.ok) {
    throw new PublishUploadError(
      'X did not publish the clip. Check X before trying again.',
      tweetResponse.status >= 500 ? 502 : 400,
      tweetResponse.status >= 500,
    );
  }
  const tweetData = (await tweetResponse.json().catch(() => null)) as Record<string, unknown> | null;
  const tweetPayload = tweetData?.data && typeof tweetData.data === 'object'
    ? (tweetData.data as Record<string, unknown>)
    : null;
  const tweetId = tweetPayload && typeof tweetPayload.id === 'string' ? tweetPayload.id.trim() : '';
  if (!tweetId) {
    throw new PublishUploadError(
      'X did not return the posted clip. Check X before trying again.',
      502,
      true,
    );
  }
  return {
    videoId: tweetId,
    videoUrl: `https://x.com/i/web/status/${encodeURIComponent(tweetId)}`,
  };
}
