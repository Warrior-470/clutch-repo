import { NextRequest } from 'next/server';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { checkTwitchChannel } from '@/lib/live';
import { resolveTwitchPlayback, TwitchError } from '@/lib/server/twitch';
import { isSameOriginRequest } from '@/lib/server/request';
import { createRelayPath, isRelayConfigured, TWITCH_RELAY_SCOPE } from '@/lib/server/relay';
import { allowLiveGrantRequest } from '@/lib/server/relay-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Returns a fresh Twitch HLS URL for the hosted live player. */
export async function POST(req: NextRequest) {
  if (!isWorkersRuntime()) return jsonError('This route is only for the hosted preview.', 404);
  if (!isSameOriginRequest(req)) return jsonError('This route is only available inside Clutch.', 403);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid live stream request.', 400);
  }
  if (!body || typeof body !== 'object') return jsonError('Invalid live stream request.', 400);
  const parsed = checkTwitchChannel((body as { twitch?: unknown }).twitch);
  if (!parsed.ok) return jsonError(parsed.error, 422);
  if (!isRelayConfigured()) {
    return jsonError('Live capture is not configured on this server.', 503);
  }
  if (!(await allowLiveGrantRequest(req))) {
    return Response.json(
      { error: 'Too many live stream requests. Wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': '600' } },
    );
  }
  try {
    const resolved = await resolveTwitchPlayback(parsed.channel);
    const playbackUrl = await createRelayPath(resolved.url, TWITCH_RELAY_SCOPE);
    if (!playbackUrl) {
      return jsonError('Live capture is not configured on this server.', 503);
    }
    return Response.json({
      playbackUrl,
      displayName: resolved.displayName || parsed.channel,
      streamTitle: resolved.streamTitle,
      expiresAt: resolved.expiresAt,
    });
  } catch (error) {
    if (error instanceof TwitchError) return jsonError(error.message, error.status);
    return jsonError('Could not reach Twitch. Check the connection and try again.', 502);
  }
}
