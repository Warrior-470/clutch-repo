import { NextRequest } from 'next/server';
import {
  checkVodLink,
  fitVodRange,
  formatVodDuration,
  MAX_VOD_SECONDS,
  normalizeVodRange,
} from '@/lib/vod';
import { MAX_STREAM_LIMIT_LABEL } from '@/lib/types';
import { resolveTwitchVod, TwitchError } from '@/lib/server/twitch';
import { assertAllowedVodUrl, VodError } from '@/lib/server/vod';
import { isWorkersRuntime } from '@/lib/server/runtime';
import {
  isLocalRelayRequest,
  isSameOriginRequest,
  relayOptionsResponse,
  withRelayCors,
} from '@/lib/server/request';
import {
  createRelayPath,
  isRelayConfigured,
  normalizeRelayScope,
  relayScopeForUrl,
} from '@/lib/server/relay';
import { allowLiveGrantRequest } from '@/lib/server/relay-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Resolves a VOD link for the browser-managed hosted importer. */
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
    return respond(jsonError('Invalid VOD link request.', 400));
  }
  if (!body || typeof body !== 'object') {
    return respond(jsonError('Invalid VOD link request.', 400));
  }
  const payload = body as { url?: unknown; startSeconds?: unknown; lengthSeconds?: unknown };
  const checked = checkVodLink(payload.url);
  if (!checked.ok) return respond(jsonError(checked.error, 422));
  const rangeCheck = normalizeVodRange(payload.startSeconds, payload.lengthSeconds);
  if (!rangeCheck.ok) return respond(jsonError(rangeCheck.error, 422));
  let requestedRange = rangeCheck.range;
  if (!isRelayConfigured()) {
    return respond(jsonError('VOD links are not configured on this server.', 503));
  }
  if (workers && !(await allowLiveGrantRequest(req))) {
    return respond(
      Response.json(
        { error: 'Too many VOD link checks. Wait a few minutes and try again.' },
        { status: 429, headers: { 'Retry-After': '600' } },
      ),
    );
  }

  if (checked.kind === 'twitch-vod') {
    if (!checked.vodId) return respond(jsonError('Paste a Twitch VOD link like https://www.twitch.tv/videos/123456789.', 422));
    try {
      const vod = await resolveTwitchVod(checked.vodId);
      if (vod.durationSeconds > MAX_VOD_SECONDS && !requestedRange) {
        return respond(
          jsonError(
            `That Twitch VOD is ${formatVodDuration(vod.durationSeconds)} long. Enter a start time and a length of ${MAX_STREAM_LIMIT_LABEL} or less.`,
            422,
          ),
        );
      }
      if (requestedRange && vod.durationSeconds > 0) {
        const fitted = fitVodRange(requestedRange, vod.durationSeconds);
        if (!fitted.ok) return respond(jsonError(fitted.error, 422));
        requestedRange = fitted.range;
      }
      const hosts = Array.from(
        new Set(['ttvnw.net', 'twitch.tv', 'jtvnw.net', ...vod.playlistHosts]),
      ).slice(0, 5);
      const scope = normalizeRelayScope(hosts.join(','));
      if (!scope) return respond(jsonError('This VOD address is not allowed.', 422));
      const playbackUrl = await createRelayPath(vod.url, scope);
      if (!playbackUrl) {
        return respond(jsonError('VOD links are not configured on this server.', 503));
      }
      return respond(
        Response.json({
          kind: 'twitch-vod',
          title: vod.title,
          durationSeconds: vod.durationSeconds,
          startSeconds: requestedRange?.startSeconds,
          lengthSeconds: requestedRange?.lengthSeconds,
          playbackUrl,
        }),
      );
    } catch (error) {
      if (error instanceof TwitchError) return respond(jsonError(error.message, error.status));
      return respond(jsonError('Could not reach Twitch. Check the connection and try again.', 502));
    }
  }

  try {
    assertAllowedVodUrl(checked.url);
  } catch (error) {
    if (error instanceof VodError) return respond(jsonError(error.message, error.status));
    throw error;
  }
  const scope = relayScopeForUrl(checked.url);
  if (!scope) return respond(jsonError('This VOD address is not allowed.', 422));
  const playbackUrl = await createRelayPath(checked.url, scope);
  if (!playbackUrl) {
    return respond(jsonError('VOD links are not configured on this server.', 503));
  }
  return respond(
    Response.json({
      kind: 'direct',
      title: checked.title,
      fileName: checked.fileName,
      hls: (checked.fileName || '').toLowerCase().endsWith('.m3u8'),
      startSeconds: requestedRange?.startSeconds,
      lengthSeconds: requestedRange?.lengthSeconds,
      playbackUrl,
    }),
  );
}

export function OPTIONS(req: NextRequest) {
  return relayOptionsResponse(req);
}
