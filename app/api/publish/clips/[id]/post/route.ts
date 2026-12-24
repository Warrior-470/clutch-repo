import { NextRequest } from 'next/server';
import { buildYouTubeVideoUrl } from '@/lib/publish';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
  publishWriteAllowed,
} from '@/lib/server/publish/config';
import { PublishPostError, postPublishClip } from '@/lib/server/publish/post';
import { PublishUploadError } from '@/lib/server/publish/providers';
import { PublishTokenError } from '@/lib/server/publish/tokens';
import { isPublishRecordId } from '@/lib/server/publish/validation';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db || !publishRuntime.files) {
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
  const accountId = req.nextUrl.searchParams.get('accountId');
  if (accountId !== null && !isPublishRecordId(accountId)) {
    return publishJsonError('Invalid account id.', 400);
  }
  let details: unknown;
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.toLowerCase().includes('application/json')) {
    try {
      details = await req.json();
    } catch {
      return publishJsonError('The post details were not valid JSON.', 400);
    }
  }

  try {
    const post = await postPublishClip({
      db: publishRuntime.db,
      files: publishRuntime.files,
      runtime: publishRuntime,
      workspaceId: workspace.workspaceId,
      clipId: id,
      accountId,
      details,
    });
    return Response.json(
      { post },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof PublishPostError) {
      if (error.code === 'save_failed' && error.videoId) {
        return Response.json(
          {
            error: error.message,
            videoId: error.videoId,
            videoUrl: buildYouTubeVideoUrl(error.videoId),
            accountId: error.accountId,
          },
          { status: 502, headers: { 'Cache-Control': 'no-store' } },
        );
      }
      const status =
        error.code === 'clip_not_found' || error.code === 'clip_missing'
          ? 404
          : error.code === 'already_posted' ||
              error.code === 'account_not_found' ||
              error.code === 'not_recoverable' ||
              error.code === 'video_not_owned' ||
              error.code === 'recovery_not_found' ||
              error.code === 'recovery_ambiguous'
            ? 409
            : error.code === 'save_failed'
              ? 502
              : error.code === 'invalid_post_details' || error.code === 'clip_not_fit'
                ? 400
                : 415;
      return publishJsonError(error.message, status);
    }
    if (error instanceof PublishTokenError) {
      const status =
        error.code === 'not_available' ? 503 : error.code === 'reauth_required' ? 409 : 502;
      return publishJsonError(error.message, status);
    }
    if (error instanceof PublishUploadError) {
      return publishJsonError(error.message, error.status === 400 ? 400 : 502);
    }
    console.error(
      '[publish] clip post failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('The clip could not be posted. Try again.', 500);
  }
}
