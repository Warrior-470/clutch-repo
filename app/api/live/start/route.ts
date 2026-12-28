import { NextRequest } from 'next/server';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { LiveError, startLiveSession, stopLiveSession } from '@/lib/server/live';
import { checkLiveUrl, checkTwitchChannel, LIVE_BUFFER_ENABLED, normalizeLiveWindow } from '@/lib/live';
import { resolveTwitchPlayback, TwitchError } from '@/lib/server/twitch';
import {
  isLocalRelayRequest,
  isSameOriginRequest,
  relayOptionsResponse,
  withRelayCors,
} from '@/lib/server/request';
import {
  createRelayPath,
  isRelayConfigured,
  relayScopeForUrl,
  TWITCH_RELAY_SCOPE,
} from '@/lib/server/relay';
import { allowLiveGrantRequest } from '@/lib/server/relay-guard';
import type { LiveSessionInfo } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Starts a browser-managed HLS session for the hosted Workers preview. */
async function startHostedSession(body: Record<string, unknown>): Promise<Response> {
  if (!isRelayConfigured()) {
    return jsonError('Live capture is not configured on this server.', 503);
  }
  const wantsTwitch =
    body.twitch !== undefined && body.twitch !== null && String(body.twitch).trim() !== '';
  const windowSeconds = normalizeLiveWindow(body.windowSeconds);
  const id = crypto.randomUUID();
  const base: LiveSessionInfo = {
    id,
    title: '',
    status: 'connecting',
    bufferedSeconds: 0,
    ready: false,
    reconnecting: false,
    autoClip: LIVE_BUFFER_ENABLED && body.autoClip === true,
    autoCutting: false,
    windowSeconds,
    autoClips: [],
  };

  if (wantsTwitch) {
    const parsed = checkTwitchChannel(body.twitch);
    if (!parsed.ok) return jsonError(parsed.error, 422);
    try {
      const resolved = await resolveTwitchPlayback(parsed.channel);
      const playbackUrl = await createRelayPath(resolved.url, TWITCH_RELAY_SCOPE);
      if (!playbackUrl) {
        return jsonError('Live capture is not configured on this server.', 503);
      }
      return Response.json({
        ...base,
        title: `Twitch · ${resolved.displayName || parsed.channel}`,
        source: 'twitch',
        twitchChannel: parsed.channel,
        streamTitle: resolved.streamTitle,
        playbackUrl,
        expiresAt: resolved.expiresAt,
      } satisfies LiveSessionInfo);
    } catch (error) {
      if (error instanceof TwitchError) return jsonError(error.message, error.status);
      return jsonError('Could not reach Twitch. Check the connection and try again.', 502);
    }
  }

  const checked = checkLiveUrl(body.url);
  if (!checked.ok) return jsonError(checked.error, 422);
  const protocol = new URL(checked.url).protocol;
  if (protocol !== 'http:' && protocol !== 'https:') {
    return jsonError(
      'The hosted preview can clip HLS live streams. Use an http(s) .m3u8 link or a Twitch channel.',
      422,
    );
  }
  const scope = relayScopeForUrl(checked.url);
  if (!scope) return jsonError('This stream address is not allowed.', 422);
  const playbackUrl = await createRelayPath(checked.url, scope);
  if (!playbackUrl) {
    return jsonError('Live capture is not configured on this server.', 503);
  }
  return Response.json({
    ...base,
    title: checked.title,
    source: 'url',
    playbackUrl,
  } satisfies LiveSessionInfo);
}

export async function POST(req: NextRequest) {
  const workers = isWorkersRuntime();
  if (workers && !isSameOriginRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid live stream request.', 400);
  }
  if (!body || typeof body !== 'object') return jsonError('Invalid live stream request.', 400);

  if (workers) {
    if (!(await allowLiveGrantRequest(req))) {
      return Response.json(
        { error: 'Too many live stream requests. Wait a few minutes and try again.' },
        { status: 429, headers: { 'Retry-After': '600' } },
      );
    }
    return startHostedSession(body as Record<string, unknown>);
  }

  // The local Node server also acts as the signed relay for browser-managed live
  // capture. While the live buffer is off, every local session uses this
  // browser-managed on-demand path instead of the server FFmpeg buffer.
  if ((body as { relay?: unknown }).relay === true || !LIVE_BUFFER_ENABLED) {
    if (!isLocalRelayRequest(req)) {
      return jsonError('This route is only available inside Clutch.', 403);
    }
    return withRelayCors(req, await startHostedSession(body as Record<string, unknown>));
  }

  try {
    const info = await startLiveSession(
      body as {
        url?: unknown;
        twitch?: unknown;
        autoClip?: unknown;
        windowSeconds?: unknown;
      },
    );
    if (req.signal.aborted) {
      await stopLiveSession(info.id);
      return new Response(null, { status: 499 });
    }
    return Response.json(info);
  } catch (error) {
    if (error instanceof LiveError) return jsonError(error.message, error.status);
    console.error('[live] start failed');
    return jsonError('Could not start live capture. Try again.', 500);
  }
}

export function OPTIONS(req: NextRequest) {
  return relayOptionsResponse(req);
}
