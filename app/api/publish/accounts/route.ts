import { NextRequest } from 'next/server';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
  publishWriteAllowed,
} from '@/lib/server/publish/config';
import {
  deletePublishAccount,
  listPublishAccounts,
  type PublishDb,
} from '@/lib/server/publish/store';
import { isPublishRecordId } from '@/lib/server/publish/validation';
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
    const accounts = await listPublishAccounts(publishRuntime.db, workspace.workspaceId);
    return Response.json({ accounts }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error(
      '[publish] could not list accounts',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('Could not load connected accounts. Try again.', 500);
  }
}

export async function DELETE(req: NextRequest) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db) {
    return publishUnavailableResponse(publishRuntime);
  }
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) return workspace.response;
  if (!publishWriteAllowed(req)) {
    return publishJsonError('This action is only available inside Clutch.', 403);
  }
  const accountId = req.nextUrl.searchParams.get('id');
  if (!isPublishRecordId(accountId)) {
    return publishJsonError('Invalid account id.', 400);
  }
  const db: PublishDb = publishRuntime.db;
  try {
    const deleted = await deletePublishAccount(db, workspace.workspaceId, accountId);
    if (!deleted) return publishJsonError('That account is not connected.', 404);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error(
      '[publish] could not remove account',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('Could not remove that account. Try again.', 500);
  }
}
