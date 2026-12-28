import {
  isPublishPostPrivacy,
  isPublishProviderId,
  type PublishAccount,
  type PublishClip,
  type PublishHistoryEntry,
  type PublishHistoryState,
  type PublishPost,
  type PublishPostDetails,
  type PublishPrivacyOption,
  type PublishPrivacyOptionsResponse,
  type PublishProviderId,
  type PublishProviderInfo,
  type PublishRecoverableClip,
  type PublishStatus,
  type PublishTikTokLimits,
} from '@/lib/publish';
import type { AspectRatioId } from '@/lib/types';

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === 'string' && payload.error) return payload.error;
  } catch {
    // Use the fallback when the body is not JSON.
  }
  return fallback;
}

function parseAccounts(payload: unknown): PublishAccount[] {
  const rawAccounts =
    payload && typeof payload === 'object' && Array.isArray((payload as { accounts?: unknown }).accounts)
      ? ((payload as { accounts: unknown[] }).accounts)
      : [];
  const accounts: PublishAccount[] = [];
  for (const raw of rawAccounts) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      !isPublishProviderId(record.provider) ||
      typeof record.displayName !== 'string'
    ) {
      continue;
    }
    accounts.push({
      id: record.id,
      provider: record.provider,
      displayName: record.displayName,
      handle: typeof record.handle === 'string' ? record.handle : null,
      avatarUrl: typeof record.avatarUrl === 'string' ? record.avatarUrl : null,
      expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : null,
      connectedAt: typeof record.connectedAt === 'number' ? record.connectedAt : 0,
    });
  }
  return accounts;
}

export async function fetchPublishStatus(signal?: AbortSignal): Promise<PublishStatus> {
  const response = await fetch('/api/publish/status', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Could not check whether Publish is available.');
  const payload = (await response.json()) as { enabled?: unknown; providers?: unknown };
  if (payload.enabled !== true || !Array.isArray(payload.providers)) {
    return { enabled: false, providers: [] };
  }
  const providers: PublishProviderInfo[] = [];
  for (const raw of payload.providers) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (isPublishProviderId(record.id) && typeof record.label === 'string') {
      providers.push({ id: record.id, label: record.label });
    }
  }
  return { enabled: providers.length > 0, providers };
}

export async function fetchPublishAccounts(signal?: AbortSignal): Promise<PublishAccount[]> {
  const response = await fetch('/api/publish/accounts', { cache: 'no-store', signal });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not load connected accounts. Try again.'));
  }
  const payload = await response.json().catch(() => null);
  return parseAccounts(payload);
}

function parseTikTokLimits(raw: unknown): PublishTikTokLimits | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const max = record.maxVideoPostDurationSec;
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return null;
  return {
    maxVideoPostDurationSec: max,
    commentDisabled: record.commentDisabled === true,
    duetDisabled: record.duetDisabled === true,
    stitchDisabled: record.stitchDisabled === true,
  };
}

export async function fetchPublishPrivacyOptions(
  accountId: string,
  signal?: AbortSignal,
): Promise<PublishPrivacyOptionsResponse> {
  const response = await fetch(
    `/api/publish/accounts/${encodeURIComponent(accountId)}/privacy-options`,
    { cache: 'no-store', signal },
  );
  if (!response.ok) {
    throw new Error(
      await responseError(response, 'Could not load privacy options for that account. Try again.'),
    );
  }
  const payload = (await response.json().catch(() => null)) as {
    privacyOptions?: unknown;
    tiktokLimits?: unknown;
  } | null;
  if (!payload || !Array.isArray(payload.privacyOptions)) {
    return { privacyOptions: [], tiktokLimits: null };
  }
  const options: PublishPrivacyOption[] = [];
  for (const raw of payload.privacyOptions) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (!isPublishPostPrivacy(record.value) || typeof record.label !== 'string') continue;
    if (options.some((option) => option.value === record.value)) continue;
    options.push({ value: record.value, label: record.label });
  }
  return { privacyOptions: options, tiktokLimits: parseTikTokLimits(payload.tiktokLimits) };
}

export async function disconnectPublishAccount(accountId: string): Promise<void> {
  const response = await fetch(`/api/publish/accounts?id=${encodeURIComponent(accountId)}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not remove that account. Try again.'));
  }
}

export function publishOAuthStartUrl(provider: PublishProviderId): string {
  const returnTo = window.location.pathname || '/';
  return `/api/publish/oauth/${provider}/start?returnTo=${encodeURIComponent(returnTo)}`;
}

export interface UploadPublishedClipInput {
  accountId: string;
  title: string;
  fileName: string;
  blob: Blob;
  duration?: number;
  aspectRatio?: AspectRatioId;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
}

const PUBLISH_UPLOAD_TIMEOUT_MS = 300_000;

/** Uploads the clip with progress events and cancellation support. */
export function uploadPublishedClip(input: UploadPublishedClipInput): Promise<PublishClip> {
  const params = new URLSearchParams();
  params.set('accountId', input.accountId);
  params.set('title', input.title);
  params.set('fileName', input.fileName);
  if (typeof input.duration === 'number' && Number.isFinite(input.duration)) {
    params.set('duration', String(input.duration));
  }
  if (input.aspectRatio) params.set('aspectRatio', input.aspectRatio);

  const blobType = input.blob.type.split(';')[0].trim().toLowerCase();
  const contentType =
    blobType || (input.fileName.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4');
  const signal = input.signal;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The upload was cancelled.', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    let settled = false;
    const onAbort = () => xhr.abort();
    const finish = (next: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      next();
    };

    xhr.open('POST', `/api/publish/clips?${params.toString()}`);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.timeout = PUBLISH_UPLOAD_TIMEOUT_MS;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) input.onProgress?.(Math.min(1, event.loaded / event.total));
    };
    xhr.onload = () => {
      let payload: { clip?: Partial<PublishClip>; error?: unknown } | null = null;
      try {
        payload = JSON.parse(xhr.responseText) as {
          clip?: Partial<PublishClip>;
          error?: unknown;
        } | null;
      } catch {
        payload = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const message =
          payload && typeof payload.error === 'string' && payload.error
            ? payload.error
            : 'The clip could not be uploaded. Try again.';
        finish(() => reject(new Error(message)));
        return;
      }
      const clip = payload?.clip;
      if (
        !clip ||
        typeof clip.id !== 'string' ||
        typeof clip.fileName !== 'string' ||
        typeof clip.sizeBytes !== 'number'
      ) {
        finish(() =>
          reject(new Error('The upload finished but the response was unreadable. Try again.')),
        );
        return;
      }
      input.onProgress?.(1);
      finish(() => resolve(clip as PublishClip));
    };
    xhr.onerror = () =>
      finish(() =>
        reject(new Error('The upload could not reach Clutch. Check your connection and try again.')),
      );
    xhr.ontimeout = () =>
      finish(() =>
        reject(new Error('The upload timed out. Try a shorter clip or a better connection.')),
      );
    xhr.onabort = () =>
      finish(() => reject(new DOMException('The upload was cancelled.', 'AbortError')));

    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(input.blob);
  });
}

export async function fetchRecoverableClips(
  signal?: AbortSignal,
): Promise<PublishRecoverableClip[]> {
  const response = await fetch('/api/publish/clips/recoverable', {
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    throw new Error(
      await responseError(response, 'Could not check unfinished posts. Try again.'),
    );
  }
  const payload = (await response.json().catch(() => null)) as { clips?: unknown } | null;
  if (!payload || !Array.isArray(payload.clips)) return [];
  const clips: PublishRecoverableClip[] = [];
  for (const raw of payload.clips) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      typeof record.accountId !== 'string' ||
      !isPublishProviderId(record.provider) ||
      typeof record.title !== 'string' ||
      typeof record.fileName !== 'string' ||
      typeof record.mimeType !== 'string' ||
      typeof record.sizeBytes !== 'number' ||
      typeof record.createdAt !== 'number' ||
      typeof record.claimedAt !== 'number'
    ) {
      continue;
    }
    clips.push({
      id: record.id,
      accountId: record.accountId,
      provider: record.provider,
      title: record.title,
      fileName: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      durationSeconds:
        typeof record.durationSeconds === 'number' ? record.durationSeconds : null,
      aspectRatio: typeof record.aspectRatio === 'string' ? record.aspectRatio : null,
      createdAt: record.createdAt,
      claimedAt: record.claimedAt,
    });
  }
  return clips;
}

const HISTORY_STATES: readonly PublishHistoryState[] = [
  'uploading',
  'posted',
  'failed',
  'released',
];

function parseHistory(payload: unknown): PublishHistoryEntry[] {
  if (!payload || typeof payload !== 'object') return [];
  const rawEntries = (payload as { entries?: unknown }).entries;
  if (!Array.isArray(rawEntries)) return [];
  const entries: PublishHistoryEntry[] = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      typeof record.clipId !== 'string' ||
      typeof record.accountId !== 'string' ||
      !isPublishProviderId(record.provider) ||
      typeof record.clipTitle !== 'string' ||
      typeof record.fileName !== 'string' ||
      typeof record.accountDisplayName !== 'string' ||
      typeof record.state !== 'string' ||
      !(HISTORY_STATES as readonly string[]).includes(record.state) ||
      typeof record.createdAt !== 'number' ||
      typeof record.updatedAt !== 'number'
    ) {
      continue;
    }
    entries.push({
      id: record.id,
      clipId: record.clipId,
      accountId: record.accountId,
      provider: record.provider,
      providerAccountId:
        typeof record.providerAccountId === 'string' ? record.providerAccountId : null,
      clipTitle: record.clipTitle,
      fileName: record.fileName,
      accountDisplayName: record.accountDisplayName,
      accountHandle: typeof record.accountHandle === 'string' ? record.accountHandle : null,
      state: record.state as PublishHistoryState,
      caption: typeof record.caption === 'string' ? record.caption : null,
      description: typeof record.description === 'string' ? record.description : null,
      privacy: isPublishPostPrivacy(record.privacy) ? record.privacy : null,
      postUrl: typeof record.postUrl === 'string' ? record.postUrl : null,
      error: typeof record.error === 'string' ? record.error : null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      postedAt: typeof record.postedAt === 'number' ? record.postedAt : null,
    });
  }
  return entries;
}

export async function fetchPublishHistory(
  signal?: AbortSignal,
): Promise<PublishHistoryEntry[]> {
  const response = await fetch('/api/publish/history', { cache: 'no-store', signal });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not load publish history. Try again.'));
  }
  return parseHistory(await response.json().catch(() => null));
}

export interface PublishRecovery {
  videoId: string | null;
  videoUrl: string | null;
  accountId?: string | null;
}

export class PostPublishedClipError extends Error {
  readonly recovery: PublishRecovery | null;

  constructor(message: string, recovery: PublishRecovery | null = null) {
    super(message);
    this.name = 'PostPublishedClipError';
    this.recovery = recovery;
  }
}

function parsePostPayload(payload: unknown): PublishPost | null {
  if (!payload || typeof payload !== 'object') return null;
  const post = (payload as { post?: Partial<PublishPost> }).post;
  if (
    !post ||
    typeof post.clipId !== 'string' ||
    typeof post.accountId !== 'string' ||
    !isPublishProviderId(post.provider) ||
    typeof post.videoId !== 'string' ||
    typeof post.videoUrl !== 'string' ||
    typeof post.postedAt !== 'number'
  ) {
    return null;
  }
  return post as PublishPost;
}

function parsePostResponse(payload: unknown, clipId: string): PublishPost | null {
  const post = parsePostPayload(payload);
  return post && post.clipId === clipId ? post : null;
}

export async function postPublishedClip(
  clipId: string,
  accountId?: string,
  details?: PublishPostDetails,
): Promise<PublishPost> {
  const params = new URLSearchParams();
  if (accountId) params.set('accountId', accountId);
  const query = params.toString();
  let response: Response;
  try {
    response = await fetch(
      `/api/publish/clips/${encodeURIComponent(clipId)}/post${query ? `?${query}` : ''}`,
      {
        method: 'POST',
        headers: details ? { 'Content-Type': 'application/json' } : undefined,
        body: details ? JSON.stringify(details) : undefined,
        signal: AbortSignal.timeout(300_000),
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new Error('The post timed out. Check the platform before trying again.');
    }
    throw new Error('The post request could not reach Clutch. Check your connection and try again.');
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: unknown;
      videoId?: unknown;
      videoUrl?: unknown;
      accountId?: unknown;
    } | null;
    const message =
      typeof payload?.error === 'string' && payload.error
        ? payload.error
        : 'The clip could not be posted. Try again.';
    const recovery =
      typeof payload?.videoId === 'string' && typeof payload?.videoUrl === 'string'
        ? {
            videoId: payload.videoId,
            videoUrl: payload.videoUrl,
            accountId: typeof payload.accountId === 'string' ? payload.accountId : null,
          }
        : null;
    throw new PostPublishedClipError(message, recovery);
  }
  const payload = (await response.json().catch(() => null)) as unknown;
  const post = parsePostResponse(payload, clipId);
  if (!post) {
    throw new Error('The post finished but the response was unreadable. Try again.');
  }
  return post;
}

export async function retryPublishedHistoryEntry(historyId: string): Promise<PublishPost> {
  let response: Response;
  try {
    response = await fetch(
      `/api/publish/history/${encodeURIComponent(historyId)}/retry`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(300_000),
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new Error('The post timed out. Check the platform before trying again.');
    }
    throw new Error('The retry request could not reach Clutch. Check your connection and try again.');
  }
  if (!response.ok) {
    throw new Error(await responseError(response, 'The post could not be retried. Try again.'));
  }
  const payload = (await response.json().catch(() => null)) as unknown;
  const post = parsePostPayload(payload);
  if (!post) {
    throw new Error('The retry finished but the response was unreadable. Try again.');
  }
  return post;
}

export interface RecoverPublishedClipOptions {
  videoId?: string;
  accountId?: string;
  postUrl?: string;
}

export async function recoverPublishedClip(
  clipId: string,
  options: RecoverPublishedClipOptions = {},
): Promise<PublishPost> {
  const params = new URLSearchParams();
  if (options.videoId) params.set('videoId', options.videoId);
  if (options.accountId) params.set('accountId', options.accountId);
  if (options.postUrl) params.set('postUrl', options.postUrl);
  const query = params.toString();
  let response: Response;
  try {
    response = await fetch(
      `/api/publish/clips/${encodeURIComponent(clipId)}/recover${query ? `?${query}` : ''}`,
      { method: 'POST' },
    );
  } catch {
    throw new Error('The recovery request could not reach Clutch. Check your connection and try again.');
  }
  if (!response.ok) {
    throw new Error(
      await responseError(response, 'The post record could not be recovered. Try again.'),
    );
  }
  const payload = (await response.json().catch(() => null)) as unknown;
  const post = parsePostResponse(payload, clipId);
  if (!post) {
    throw new Error('The recovery finished but the response was unreadable. Try again.');
  }
  return post;
}

export async function releasePublishedClipClaim(clipId: string, accountId: string): Promise<void> {
  const params = new URLSearchParams({
    action: 'release',
    confirmRelease: '1',
    accountId,
  });
  let response: Response;
  try {
    response = await fetch(
      `/api/publish/clips/${encodeURIComponent(clipId)}/recover?${params.toString()}`,
      { method: 'POST' },
    );
  } catch {
    throw new Error('The release request could not reach Clutch. Check your connection and try again.');
  }
  if (!response.ok) {
    throw new Error(await responseError(response, 'The claim could not be released. Try again.'));
  }
  const payload = (await response.json().catch(() => null)) as { released?: unknown } | null;
  if (payload?.released !== true) {
    throw new Error('The claim could not be released. Try again.');
  }
}
