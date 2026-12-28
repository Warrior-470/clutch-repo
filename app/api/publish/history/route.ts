import type { NextRequest } from 'next/server';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
} from '@/lib/server/publish/config';
import { listPublishHistory } from '@/lib/server/publish/store';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db) {
    return publishUnavailableResponse(publishRuntime);
  }
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) return workspace.response;
  try {
    const entries = await listPublishHistory(publishRuntime.db, workspace.workspaceId);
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
