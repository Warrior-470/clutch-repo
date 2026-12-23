import {
  PUBLISH_WORKSPACE_ID,
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
} from '@/lib/server/publish/config';
import { listPublishHistory } from '@/lib/server/publish/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db) {
    return publishUnavailableResponse(publishRuntime);
  }
  try {
    const entries = await listPublishHistory(publishRuntime.db, PUBLISH_WORKSPACE_ID);
    return Response.json(
      { entries },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error(
      '[publish] could not list publish history',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('Could not load publish history. Try again.', 500);
  }
}
