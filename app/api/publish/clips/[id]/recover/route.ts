import { NextRequest } from 'next/server';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
  publishWriteAllowed,
} from '@/lib/server/publish/config';
import {
  PublishPostError,
  recoverPublishClipPost,
  releasePublishClipClaim,
} from '@/lib/server/publish/post';
import { YouTubeLookupError } from '@/lib/server/publish/providers';
import { PublishTokenError } from '@/lib/server/publish/tokens';
import { isPublishRecordId, isYouTubeVideoId } from '@/lib/server/publish/validation';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db) {
    return publishUnavailableResponse(publishRuntime);
  }
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) return workspace.response;
  if (!publishWriteAllowed(req)) {
    return publishJsonError('This action is only available inside Clutch.', 403);
  }
  const { id } = await context.params;
  if (!isPublishRecordId(id)) {
    return publishJsonError('Invalid clip id.', 400);
  }
  const params = req.nextUrl.searchParams;
  const rawAccountId = params.get('accountId');
  let accountId: string | null = null;
  if (rawAccountId !== null && rawAccountId !== '') {
    if (!isPublishRecordId(rawAccountId)) {
      return publishJsonError('Invalid account id.', 400);
    }
    accountId = rawAccountId;
  }
  const rawAction = params.get('action');
  const action = rawAction === null || rawAction === '' ? 'finish' : rawAction;
  if (action !== 'finish' && action !== 'release') {
    return publishJsonError('Invalid recovery action.', 400);
  }
  const rawVideoId = params.get('videoId');
  let videoId: string | null = null;
  if (rawVideoId !== null && rawVideoId !== '') {
    if (!isYouTubeVideoId(rawVideoId)) {
      return publishJsonError('Enter a valid YouTube video ID.', 400);
    }
    videoId = rawVideoId;
  }
  const postUrl = params.get('postUrl');
  const confirmRelease = params.get('confirmRelease') === '1';

  try {
    if (action === 'release') {
      const released = await releasePublishClipClaim({
        db: publishRuntime.db,
        workspaceId: workspace.workspaceId,
        clipId: id,
        accountId,
        confirmRelease,
      });
      return Response.json(
        {
          released: true,
          clipId: released.clipId,
          accountId: released.accountId,
          provider: released.provider,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const post = await recoverPublishClipPost({
      db: publishRuntime.db,
      runtime: publishRuntime,
      workspaceId: workspace.workspaceId,
      clipId: id,
      accountId,
      videoId,
      postUrl,
    });
    return Response.json(
      { post },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof PublishPostError) {
      const status =
        error.code === 'clip_not_found'
          ? 404
          : error.code === 'not_recoverable' ||
              error.code === 'video_not_owned' ||
              error.code === 'recovery_not_found' ||
              error.code === 'recovery_ambiguous' ||
              error.code === 'release_not_allowed' ||
              error.code === 'claim_active'
            ? 409
            : 400;
      return publishJsonError(error.message, status);
    }
    if (error instanceof PublishTokenError) {
      const status =
        error.code === 'not_available' ? 503 : error.code === 'reauth_required' ? 409 : 502;
      return publishJsonError(error.message, status);
    }
    if (error instanceof YouTubeLookupError) {
      return publishJsonError(error.message, 502);
    }
    console.error(
      '[publish] clip post recovery failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('The post record could not be recovered. Try again.', 500);
  }
}
