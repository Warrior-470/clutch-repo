import {
  PUBLISH_WORKSPACE_ID,
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
} from '@/lib/server/publish/config';
import { listRecoverablePublishClips } from '@/lib/server/publish/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db) {
    return publishUnavailableResponse(publishRuntime);
  }
  try {
    const clips = await listRecoverablePublishClips(publishRuntime.db, PUBLISH_WORKSPACE_ID);
    return Response.json(
      { clips },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error(
      '[publish] could not list recoverable clips',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('Could not check unfinished posts. Try again.', 500);
  }
}
