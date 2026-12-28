import type { NextRequest } from 'next/server';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
} from '@/lib/server/publish/config';
import { listRecoverablePublishClips } from '@/lib/server/publish/store';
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
    const clips = await listRecoverablePublishClips(publishRuntime.db, workspace.workspaceId);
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
