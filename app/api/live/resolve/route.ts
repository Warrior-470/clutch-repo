import { NextRequest } from 'next/server';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { checkTwitchChannel } from '@/lib/live';
import { resolveTwitchPlayback, TwitchError } from '@/lib/server/twitch';
import {
  isLocalRelayRequest,
  isSameOriginRequest,
  relayOptionsResponse,
  withRelayCors,
} from '@/lib/server/request';
import { createRelayPath, isRelayConfigured, TWITCH_RELAY_SCOPE } from '@/lib/server/relay';
import { allowLiveGrantRequest } from '@/lib/server/relay-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Returns a fresh Twitch HLS URL for the browser-managed live player. */
export async function POST(req: NextRequest) {
  const workers = isWorkersRuntime();
  const respond = (response: Response) => (workers ? response : withRelayCors(req, response));
  if (workers && !isSameOriginRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  if (!workers && !isLocalRelayRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return respond(jsonError('Invalid live stream request.', 400));
  }
  if (!body || typeof body !== 'object') return respond(jsonError('Invalid live stream request.', 400));
  const parsed = checkTwitchChannel((body as { twitch?: unknown }).twitch);
  if (!parsed.ok) return respond(jsonError(parsed.error, 422));
  if (!isRelayConfigured()) {
    return respond(jsonError('Live capture is not configured on this server.', 503));
  }
  if (workers && !(await allowLiveGrantRequest(req))) {
    return respond(
      Response.json(
        { error: 'Too many live stream requests. Wait a few minutes and try again.' },
        { status: 429, headers: { 'Retry-After': '600' } },
      ),
    );
  }
  try {
    const resolved = await resolveTwitchPlayback(parsed.channel);
    const playbackUrl = await createRelayPath(resolved.url, TWITCH_RELAY_SCOPE);
    if (!playbackUrl) {
      return respond(jsonError('Live capture is not configured on this server.', 503));
    }
    return respond(
      Response.json({
        playbackUrl,
        displayName: resolved.displayName || parsed.channel,
        streamTitle: resolved.streamTitle,
        expiresAt: resolved.expiresAt,
      }),
    );
  } catch (error) {
    if (error instanceof TwitchError) return respond(jsonError(error.message, error.status));
    return respond(jsonError('Could not reach Twitch. Check the connection and try again.', 502));
  }
}

export function OPTIONS(req: NextRequest) {
  return relayOptionsResponse(req);
}
