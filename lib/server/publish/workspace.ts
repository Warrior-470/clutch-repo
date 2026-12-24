import type { NextRequest } from 'next/server';
import { authUserProvider, type ClutchAuthUser } from '@/lib/auth';
import { getLoginRuntimes, getRequestSession } from '@/lib/server/auth';
import { PUBLISH_WORKSPACE_ID, publishJsonError } from './config';

const TWITCH_WORKSPACE_PREFIX = 'twitch-';
const GOOGLE_WORKSPACE_PREFIX = 'google-';

export function publishWorkspaceForTwitchUser(userId: string): string {
  return `${TWITCH_WORKSPACE_PREFIX}${userId}`;
}

export function publishWorkspaceForGoogleUser(userId: string): string {
  return `${GOOGLE_WORKSPACE_PREFIX}${userId}`;
}

export function publishWorkspaceForAuthUser(user: ClutchAuthUser): string {
  return authUserProvider(user) === 'google'
    ? publishWorkspaceForGoogleUser(user.id)
    : publishWorkspaceForTwitchUser(user.id);
}

export interface PublishWorkspace {
  workspaceId: string;
  user: ClutchAuthUser | null;
}

export type PublishWorkspaceResult =
  | ({ ok: true } & PublishWorkspace)
  | { ok: false; response: Response };

/**
 * Any app login on: every Publish route requires a signed-in, allowlisted user
 * and keeps data in that user's own workspace (Twitch or Google).
 * App login off: keep the old shared Basic Auth workspace.
 */
export async function resolvePublishWorkspace(
  req: NextRequest,
): Promise<PublishWorkspaceResult> {
  const auth = await getLoginRuntimes();
  if (!auth.enabled) {
    return { ok: true, workspaceId: PUBLISH_WORKSPACE_ID, user: null };
  }
  const session = await getRequestSession(req, auth);
  if (!session) {
    return {
      ok: false,
      response: publishJsonError('Sign in to use Publish.', 401),
    };
  }
  return {
    ok: true,
    workspaceId: publishWorkspaceForAuthUser(session.user),
    user: session.user,
  };
}
