import {
  buildYouTubeVideoUrl,
  checkPublishClipFit,
  getPublishProviderLabel,
  type PublishPost,
  type PublishProviderId,
} from '@/lib/publish';
import type { PublishRuntime } from './config';
import {
  PublishUploadError,
  YouTubeLookupError,
  type PublishPollSleep,
  createYouTubeUploadSession,
  fetchYouTubeVideo,
  findYouTubeUploadedVideo,
  uploadInstagramReel,
  uploadTikTokVideo,
  uploadXVideo,
  uploadYouTubeVideo,
} from './providers';
import {
  PUBLISH_POST_CLAIM_TTL_MS,
  claimPublishPost,
  finalizePublishPost,
  getPublishAccountForUpload,
  getPublishClipForPosting,
  getPublishHistoryEntry,
  insertPublishHistory,
  listUploadingPublishPostStates,
  markPublishHistoryFailed,
  markPublishHistoryPosted,
  markPublishHistoryReleased,
  markPublishPostUploading,
  recoverPublishPost,
  releasePublishPost,
  releaseUploadingPublishPost,
  resolvePublishClipAccountId,
  setPublishHistoryError,
  type PublishDb,
  type PublishFiles,
} from './store';
import { PublishTokenError, getPublishAccessToken } from './tokens';
import {
  normalizePublishClipMime,
  parsePublishPostDetails,
  parsePublishedPostUrl,
} from './validation';

export type PublishPostErrorCode =
  | 'clip_not_found'
  | 'clip_missing'
  | 'unsupported_clip'
  | 'account_not_found'
  | 'already_posted'
  | 'save_failed'
  | 'not_recoverable'
  | 'video_not_owned'
  | 'recovery_not_found'
  | 'recovery_ambiguous'
  | 'invalid_post_url'
  | 'release_not_confirmed'
  | 'release_not_allowed'
  | 'claim_active'
  | 'history_not_found'
  | 'retry_not_allowed'
  | 'invalid_post_details'
  | 'clip_not_fit';

export class PublishPostError extends Error {
  readonly code: PublishPostErrorCode;
  readonly videoId?: string;
  readonly accountId?: string;

  constructor(message: string, code: PublishPostErrorCode, videoId?: string, accountId?: string) {
    super(message);
    this.name = 'PublishPostError';
    this.code = code;
    this.videoId = videoId;
    this.accountId = accountId;
  }
}

function publishAttemptMessage(error: unknown, providerLabel: string): string {
  if (error instanceof Error && error.message) return error.message;
  return `${providerLabel} did not accept the clip. Check the account and try again.`;
}

async function recordPublishHistoryPosted(
  db: PublishDb,
  input: {
    id: string;
    workspaceId: string;
    postUrl: string;
    postedAt: number;
  },
): Promise<void> {
  for (let attemptIndex = 0; attemptIndex < 3; attemptIndex += 1) {
    try {
      await markPublishHistoryPosted(db, { ...input, now: Date.now() });
      return;
    } catch {
      // The post itself is saved. Try to update history without hiding success.
    }
  }
  console.error('[publish] could not update publish history');
}

export interface PostPublishClipInput {
  db: PublishDb;
  files: Pick<PublishFiles, 'get'>;
  runtime: Pick<PublishRuntime, 'tokenKey' | 'providers'>;
  workspaceId: string;
  clipId: string;
  accountId?: string | null;
  details?: unknown;
  fetcher?: typeof fetch;
  now?: number;
  sleep?: PublishPollSleep;
}

/**
 * Posts a hosted clip to one connected account.
 * If the provider answers 401, refreshes the token once and retries the upload once.
 */
export async function postPublishClip({
  db,
  files,
  runtime,
  workspaceId,
  clipId,
  accountId: requestedAccountId,
  details: rawDetails,
  fetcher,
  now = Date.now(),
  sleep,
}: PostPublishClipInput): Promise<PublishPost> {
  const clip = await getPublishClipForPosting(db, workspaceId, clipId);
  if (!clip) {
    throw new PublishPostError(
      'That uploaded clip was not found. Upload it again.',
      'clip_not_found',
    );
  }
  const mime = normalizePublishClipMime(clip.mimeType);
  if (!mime) {
    throw new PublishPostError(
      'That clip file type cannot be posted.',
      'unsupported_clip',
    );
  }

  let targetAccount;
  if (requestedAccountId) {
    targetAccount = await getPublishAccountForUpload(db, workspaceId, requestedAccountId);
    if (!targetAccount) {
      throw new PublishPostError(
        'That connected account was not found. Connect it again.',
        'account_not_found',
      );
    }
  } else {
    const resolvedId = await resolvePublishClipAccountId(db, {
      workspaceId,
      provider: clip.provider,
      providerAccountId: clip.providerAccountId,
      accountId: clip.accountId,
    });
    targetAccount = await getPublishAccountForUpload(db, workspaceId, resolvedId);
    if (!targetAccount) {
      throw new PublishTokenError(
        'The connected account was not found. Connect it again.',
        'reauth_required',
      );
    }
  }

  const accountId = targetAccount.id;
  const provider = targetAccount.provider;
  const providerLabel = getPublishProviderLabel(provider);
  const details = parsePublishPostDetails(provider, rawDetails, clip.title);
  if (!details) {
    throw new PublishPostError(
      `Check the post text and privacy setting for ${providerLabel}.`,
      'invalid_post_details',
    );
  }
  const blockingFitIssue = checkPublishClipFit({
    provider,
    aspectRatio: clip.aspectRatio,
    mimeType: mime.mimeType,
  }).find((issue) => issue.blocking);
  if (blockingFitIssue) {
    throw new PublishPostError(blockingFitIssue.message, 'clip_not_fit');
  }

  const claimId = crypto.randomUUID();
  const claimed = await claimPublishPost(db, {
    id: claimId,
    workspaceId,
    clipId: clip.id,
    accountId,
    provider,
    providerAccountId: targetAccount.providerAccountId,
    now,
  });
  if (!claimed) {
    throw new PublishPostError(
      `This clip is already posted or is being posted to ${providerLabel}.`,
      'already_posted',
    );
  }

  const attempt = async (forceRefresh: boolean) => {
    const token = await getPublishAccessToken({
      db,
      runtime,
      workspaceId,
      accountId,
      fetcher,
      now,
      forceRefresh,
    });
    if (provider === 'youtube') {
      const session = await createYouTubeUploadSession({
        accessToken: token.accessToken,
        title: details.caption,
        description: details.description,
        privacy: details.privacy,
        mimeType: mime.mimeType,
        sizeBytes: clip.sizeBytes,
        fetcher,
      });
      const object = await files.get(clip.r2Key);
      if (!object?.body) {
        throw new PublishPostError(
          'The uploaded clip is no longer available. Upload it again.',
          'clip_missing',
        );
      }
      const uploaded = await uploadYouTubeVideo({
        sessionUrl: session.sessionUrl,
        accessToken: token.accessToken,
        mimeType: mime.mimeType,
        sizeBytes: clip.sizeBytes,
        body: object.body,
        fetcher,
      });
      return { videoId: uploaded.videoId, videoUrl: buildYouTubeVideoUrl(uploaded.videoId) };
    }

    const object = await files.get(clip.r2Key);
    if (!object?.body) {
      throw new PublishPostError(
        'The uploaded clip is no longer available. Upload it again.',
        'clip_missing',
      );
    }
    if (provider === 'tiktok') {
      return uploadTikTokVideo({
        accessToken: token.accessToken,
        title: details.caption,
        privacy: details.privacy,
        mimeType: mime.mimeType,
        sizeBytes: clip.sizeBytes,
        durationSeconds: clip.durationSeconds,
        body: object.body,
        username: targetAccount.handle,
        fetcher,
        sleep,
      });
    }
    if (provider === 'instagram') {
      return uploadInstagramReel({
        accessToken: token.accessToken,
        igUserId: targetAccount.providerAccountId,
        title: details.caption,
        mimeType: mime.mimeType,
        sizeBytes: clip.sizeBytes,
        body: object.body,
        fetcher,
        sleep,
      });
    }
    return uploadXVideo({
      accessToken: token.accessToken,
      title: details.caption,
      mimeType: mime.mimeType,
      sizeBytes: clip.sizeBytes,
      body: object.body,
      fetcher,
      sleep,
    });
  };

  let uploaded: { videoId: string; videoUrl: string };
  let keepClaim = false;
  try {
    await insertPublishHistory(db, {
      id: claimId,
      workspaceId,
      clipId: clip.id,
      accountId,
      provider,
      providerAccountId: targetAccount.providerAccountId,
      clipTitle: clip.title,
      fileName: clip.fileName,
      accountDisplayName: targetAccount.displayName,
      accountHandle: targetAccount.handle,
      caption: details.caption,
      description: details.description || null,
      privacy: details.privacy,
      now,
    });
    const marked = await markPublishPostUploading(db, {
      id: claimId,
      workspaceId,
      clipId: clip.id,
    });
    if (!marked) {
      throw new PublishPostError(
        `This clip is already posted or is being posted to ${providerLabel}.`,
        'already_posted',
      );
    }

    try {
      uploaded = await attempt(false);
    } catch (error) {
      if (!(error instanceof PublishUploadError) || error.status !== 401) {
        throw error;
      }
      if (error.keepClaim) {
        keepClaim = true;
        try {
          await getPublishAccessToken({
            db,
            runtime,
            workspaceId,
            accountId,
            fetcher,
            now,
            forceRefresh: true,
          });
        } catch {
          // Keep the claim and the original error. The account needs a fresh sign-in.
        }
        throw error;
      }
      try {
        uploaded = await attempt(true);
      } catch (retryError) {
        if (retryError instanceof PublishUploadError && retryError.keepClaim) {
          keepClaim = true;
        }
        if (retryError instanceof PublishUploadError && retryError.status === 401) {
          throw new PublishTokenError(
            `${providerLabel} did not accept the connection. Connect the account again.`,
            'reauth_required',
          );
        }
        throw retryError;
      }
    }
  } catch (error) {
    keepClaim = keepClaim || (error instanceof PublishUploadError && error.keepClaim);
    const message = publishAttemptMessage(error, providerLabel);
    if (keepClaim) {
      await setPublishHistoryError(db, {
        id: claimId,
        workspaceId,
        error: message,
        now: Date.now(),
      }).catch(() => {});
    } else {
      await releasePublishPost(db, {
        id: claimId,
        workspaceId,
        clipId: clip.id,
      }).catch(() => {});
      await markPublishHistoryFailed(db, {
        id: claimId,
        workspaceId,
        error: message,
        now: Date.now(),
      }).catch(() => {});
    }
    throw error;
  }

  // The provider already has the clip. Keep the claim if saving fails, so a retry
  // cannot upload a second copy.
  for (let attemptIndex = 0; attemptIndex < 3; attemptIndex += 1) {
    try {
      const post = await finalizePublishPost(db, {
        id: claimId,
        workspaceId,
        clipId: clip.id,
        accountId,
        provider,
        providerVideoId: uploaded.videoId,
        providerPostUrl: uploaded.videoUrl,
        postedAt: Date.now(),
      });
      if (post) {
        await recordPublishHistoryPosted(db, {
          id: claimId,
          workspaceId,
          postUrl: post.videoUrl,
          postedAt: post.postedAt,
        });
        return post;
      }
    } catch {
      // Try again in case the database error is transient.
    }
  }
  const saveFailedMessage = `${providerLabel} received the clip, but Clutch could not save the post record. Check ${providerLabel} before trying again.`;
  await setPublishHistoryError(db, {
    id: claimId,
    workspaceId,
    error: saveFailedMessage,
    now: Date.now(),
  }).catch(() => {});
  throw new PublishPostError(
    saveFailedMessage,
    'save_failed',
    provider === 'youtube' ? uploaded.videoId : undefined,
    accountId,
  );
}

export interface RecoverPublishClipPostInput {
  db: PublishDb;
  runtime: Pick<PublishRuntime, 'tokenKey' | 'providers'>;
  workspaceId: string;
  clipId: string;
  accountId?: string | null;
  videoId?: string | null;
  postUrl?: string | null;
  fetcher?: typeof fetch;
  now?: number;
}

/** Finishes a stuck post without uploading the clip again. */
export async function recoverPublishClipPost({
  db,
  runtime,
  workspaceId,
  clipId,
  accountId: requestedAccountId,
  videoId: requestedVideoId,
  postUrl,
  fetcher,
  now = Date.now(),
}: RecoverPublishClipPostInput): Promise<PublishPost> {
  const clip = await getPublishClipForPosting(db, workspaceId, clipId);
  if (!clip) {
    throw new PublishPostError(
      'That uploaded clip was not found. Upload it again.',
      'clip_not_found',
    );
  }
  const uploading = await listUploadingPublishPostStates(
    db,
    workspaceId,
    clipId,
    requestedAccountId,
  );
  if (!requestedAccountId && uploading.length > 1) {
    throw new PublishPostError(
      'More than one post is waiting to be recovered. Choose an account and try again.',
      'recovery_ambiguous',
    );
  }
  const state = uploading[0] ?? null;
  if (!state) {
    throw new PublishPostError(
      'That clip does not have a post waiting to be recovered.',
      'not_recoverable',
    );
  }
  let account = await getPublishAccountForUpload(db, workspaceId, state.accountId);
  if (account && account.provider !== state.provider) account = null;
  let accountId = account?.id ?? state.accountId;
  if (!account && state.provider === 'youtube') {
    if (clip.provider === 'youtube' && clip.providerAccountId) {
      accountId = await resolvePublishClipAccountId(db, {
        workspaceId,
        provider: clip.provider,
        providerAccountId: clip.providerAccountId,
        accountId: clip.accountId,
      });
    }
    account = await getPublishAccountForUpload(db, workspaceId, accountId);
    if (account && account.provider !== 'youtube') account = null;
  }
  if (!account && state.provider === 'youtube') {
    throw new PublishTokenError(
      'The connected account was not found. Connect it again.',
      'reauth_required',
    );
  }

  const runLookup = async <T>(lookup: (accessToken: string) => Promise<T>): Promise<T> => {
    const run = async (forceRefresh: boolean): Promise<T> => {
      const token = await getPublishAccessToken({
        db,
        runtime,
        workspaceId,
        accountId,
        fetcher,
        now,
        forceRefresh,
      });
      try {
        return await lookup(token.accessToken);
      } catch (error) {
        if (error instanceof YouTubeLookupError && error.status === 401) {
          if (forceRefresh) {
            throw new PublishTokenError(
              'YouTube did not accept the connection. Connect the account again.',
              'reauth_required',
            );
          }
          return run(true);
        }
        throw error;
      }
    };
    return run(false);
  };

  let resolvedVideoId: string;
  let providerPostUrl: string | null = null;
  if (state.provider === 'youtube') {
    const youtubeAccount = account;
    if (!youtubeAccount) {
      throw new PublishTokenError(
        'The connected account was not found. Connect it again.',
        'reauth_required',
      );
    }
    const requested = requestedVideoId?.trim();
    if (requested) {
      const video = await runLookup((accessToken) =>
        fetchYouTubeVideo(accessToken, requested, fetcher),
      );
      if (!video || video.channelId !== youtubeAccount.providerAccountId) {
        throw new PublishPostError(
          'That YouTube video does not belong to the connected channel.',
          'video_not_owned',
        );
      }
      resolvedVideoId = requested;
    } else {
      const historyEntry = await getPublishHistoryEntry(db, workspaceId, state.id);
      const match = await runLookup((accessToken) =>
        findYouTubeUploadedVideo({
          accessToken,
          channelId: youtubeAccount.providerAccountId,
          title: historyEntry?.caption || clip.title,
          uploadedAfter: state.postedAt,
          uploadedBefore: now,
          fetcher,
        }),
      );
      if (match.status === 'not_found') {
        throw new PublishPostError(
          'Could not find the uploaded video on the connected YouTube channel. Check YouTube and try again.',
          'recovery_not_found',
        );
      }
      if (match.status === 'ambiguous') {
        throw new PublishPostError(
          'More than one matching YouTube video was found. Check YouTube and try again.',
          'recovery_ambiguous',
        );
      }
      resolvedVideoId = match.videoId;
    }
  } else {
    const providerLabel = getPublishProviderLabel(state.provider);
    const parsed = parsePublishedPostUrl(state.provider, postUrl, {
      handle: account?.handle ?? null,
    });
    if (!parsed) {
      throw new PublishPostError(
        `Enter a full link to the post on ${providerLabel}.`,
        'invalid_post_url',
      );
    }
    resolvedVideoId = parsed.videoId;
    providerPostUrl = parsed.videoUrl;
  }

  const recoveredProviderAccountId =
    account?.providerAccountId ??
    (clip.provider === state.provider && clip.accountId === state.accountId
      ? clip.providerAccountId
      : null);
  const post = await recoverPublishPost(db, {
    id: state.id,
    workspaceId,
    clipId: clip.id,
    accountId: state.accountId,
    provider: state.provider,
    providerAccountId: recoveredProviderAccountId,
    providerVideoId: resolvedVideoId,
    providerPostUrl,
    postedAt: now,
  });
  if (!post) {
    throw new PublishPostError(
      'That clip does not have a post waiting to be recovered.',
      'not_recoverable',
    );
  }
  await recordPublishHistoryPosted(db, {
    id: state.id,
    workspaceId,
    postUrl: post.videoUrl,
    postedAt: post.postedAt,
  });
  return post;
}

export interface ReleasePublishClipClaimInput {
  db: PublishDb;
  workspaceId: string;
  clipId: string;
  accountId?: string | null;
  confirmRelease: boolean;
  now?: number;
}

export interface ReleasedPublishClipClaim {
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
}

/** Releases one stuck TikTok, Instagram, or X claim after the user checked the platform. */
export async function releasePublishClipClaim({
  db,
  workspaceId,
  clipId,
  accountId: requestedAccountId,
  confirmRelease,
  now = Date.now(),
}: ReleasePublishClipClaimInput): Promise<ReleasedPublishClipClaim> {
  if (!confirmRelease) {
    throw new PublishPostError(
      'Confirm that you checked the platform before releasing the claim.',
      'release_not_confirmed',
    );
  }
  const clip = await getPublishClipForPosting(db, workspaceId, clipId);
  if (!clip) {
    throw new PublishPostError(
      'That uploaded clip was not found. Upload it again.',
      'clip_not_found',
    );
  }
  const uploading = await listUploadingPublishPostStates(
    db,
    workspaceId,
    clipId,
    requestedAccountId,
  );
  if (!requestedAccountId && uploading.length > 1) {
    throw new PublishPostError(
      'More than one post is waiting to be recovered. Choose an account and try again.',
      'recovery_ambiguous',
    );
  }
  const state = uploading[0] ?? null;
  if (!state) {
    throw new PublishPostError(
      'That clip does not have a post waiting to be recovered.',
      'not_recoverable',
    );
  }
  if (state.provider === 'youtube') {
    throw new PublishPostError(
      'YouTube posts cannot be released. Save the post record instead.',
      'release_not_allowed',
    );
  }
  const staleBefore = now - PUBLISH_POST_CLAIM_TTL_MS;
  const history = await getPublishHistoryEntry(db, workspaceId, state.id);
  if (state.postedAt > staleBefore && !history?.error) {
    throw new PublishPostError(
      'This post is still uploading. Wait for it to finish, then check the platform before releasing.',
      'claim_active',
    );
  }
  const released = await releaseUploadingPublishPost(db, {
    id: state.id,
    workspaceId,
    clipId: clip.id,
    accountId: state.accountId,
    provider: state.provider,
    staleBefore,
  });
  if (!released) {
    throw new PublishPostError(
      'That clip does not have a post waiting to be recovered.',
      'not_recoverable',
    );
  }
  await markPublishHistoryReleased(db, {
    id: state.id,
    workspaceId,
    now,
  }).catch(() => {});
  return { clipId: clip.id, accountId: state.accountId, provider: state.provider };
}

export interface RetryPublishHistoryInput {
  db: PublishDb;
  files: Pick<PublishFiles, 'get'>;
  runtime: Pick<PublishRuntime, 'tokenKey' | 'providers'>;
  workspaceId: string;
  historyId: string;
  fetcher?: typeof fetch;
  now?: number;
}

/** Retries a failed or released attempt. Posted and stuck claims must use recovery. */
export async function retryPublishHistoryEntry({
  db,
  files,
  runtime,
  workspaceId,
  historyId,
  fetcher,
  now = Date.now(),
}: RetryPublishHistoryInput): Promise<PublishPost> {
  const entry = await getPublishHistoryEntry(db, workspaceId, historyId);
  if (!entry) {
    throw new PublishPostError('That post attempt was not found.', 'history_not_found');
  }
  if (entry.state === 'uploading') {
    throw new PublishPostError(
      'That post needs checking. Recover the claim instead of posting again.',
      'retry_not_allowed',
    );
  }
  if (entry.state === 'posted') {
    throw new PublishPostError('That post is already saved.', 'retry_not_allowed');
  }
  const resolvedAccountId = await resolvePublishClipAccountId(db, {
    workspaceId,
    provider: entry.provider,
    providerAccountId: entry.providerAccountId,
    accountId: entry.accountId,
  });
  const account = await getPublishAccountForUpload(db, workspaceId, resolvedAccountId);
  if (!account || account.provider !== entry.provider) {
    throw new PublishPostError(
      'That connected account was not found. Connect it again.',
      'account_not_found',
    );
  }
  return postPublishClip({
    db,
    files,
    runtime,
    workspaceId,
    clipId: entry.clipId,
    accountId: account.id,
    details:
      entry.caption !== null
        ? {
            caption: entry.caption,
            description: entry.description ?? '',
            privacy: entry.privacy,
          }
        : undefined,
    fetcher,
    now,
  });
}
