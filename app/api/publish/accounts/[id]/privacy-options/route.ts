import { NextRequest } from 'next/server';
import {
  PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE,
  getPublishPrivacyOptions,
  type PublishPrivacyOptionsResponse,
} from '@/lib/publish';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
} from '@/lib/server/publish/config';
import {
  PublishUploadError,
  fetchTikTokCreatorInfo,
  mapTikTokPrivacyOptions,
} from '@/lib/server/publish/providers';
import { getPublishAccountForUpload } from '@/lib/server/publish/store';
import { PublishTokenError, getPublishAccessToken } from '@/lib/server/publish/tokens';
import { isPublishRecordId } from '@/lib/server/publish/validation';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db) {
    return publishUnavailableResponse(publishRuntime);
  }
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) return workspace.response;
  const { id } = await context.params;
  if (!isPublishRecordId(id)) {
    return publishJsonError('Invalid account id.', 400);
  }
  try {
    const account = await getPublishAccountForUpload(
      publishRuntime.db,
      workspace.workspaceId,
      id,
    );
    if (!account) {
      return publishJsonError('That connected account was not found. Connect it again.', 404);
    }
    if (account.provider !== 'tiktok') {
      const payload: PublishPrivacyOptionsResponse = {
        privacyOptions: [...getPublishPrivacyOptions(account.provider)],
        tiktokLimits: null,
      };
      return Response.json(payload, { headers: { 'Cache-Control': 'no-store' } });
    }
    const token = await getPublishAccessToken({
      db: publishRuntime.db,
      runtime: publishRuntime,
      workspaceId: workspace.workspaceId,
      accountId: account.id,
    });
    const creatorInfo = await fetchTikTokCreatorInfo(token.accessToken);
    if (creatorInfo.maxVideoPostDurationSec === null) {
      throw new PublishUploadError(PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE, 502);
    }
    const payload: PublishPrivacyOptionsResponse = {
      privacyOptions: mapTikTokPrivacyOptions(creatorInfo.privacyLevelOptions),
      tiktokLimits: {
        maxVideoPostDurationSec: creatorInfo.maxVideoPostDurationSec,
        commentDisabled: creatorInfo.commentDisabled,
        duetDisabled: creatorInfo.duetDisabled,
        stitchDisabled: creatorInfo.stitchDisabled,
      },
    };
    return Response.json(payload, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof PublishTokenError) {
      const status =
        error.code === 'not_available' ? 503 : error.code === 'reauth_required' ? 409 : 502;
      return publishJsonError(error.message, status);
    }
    if (error instanceof PublishUploadError) {
      const status = error.status === 400 ? 400 : error.status === 401 ? 409 : 502;
      return publishJsonError(error.message, status);
    }
    console.error(
      '[publish] could not load account privacy options',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('Could not load privacy options for that account. Try again.', 500);
  }
}
