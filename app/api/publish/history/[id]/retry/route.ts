import { NextRequest } from 'next/server';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
  publishWriteAllowed,
} from '@/lib/server/publish/config';
import { PublishPostError, retryPublishHistoryEntry } from '@/lib/server/publish/post';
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
    return publishJsonError('Invalid history id.', 400);
  }
  try {
    const post = await retryPublishHistoryEntry({
      db: publishRuntime.db,
      files: publishRuntime.files,
      runtime: publishRuntime,
      workspaceId: workspace.workspaceId,
      historyId: id,
    });
    return Response.json(
      { post },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof PublishPostError) {
      const status =
        error.code === 'history_not_found' ||
        error.code === 'clip_not_found' ||
        error.code === 'clip_missing'
          ? 404
          : error.code === 'retry_not_allowed' ||
              error.code === 'already_posted' ||
              error.code === 'account_not_found'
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
      return publishJsonError(error.message, 502);
    }
    console.error(
      '[publish] publish history retry failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('The post could not be retried. Try again.', 500);
  }
}
