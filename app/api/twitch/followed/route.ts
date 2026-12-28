import { NextRequest, NextResponse } from 'next/server';
import {
  CLUTCH_SESSION_COOKIE,
  CLUTCH_SESSION_MAX_AGE_SECONDS,
  authUserProvider,
  createClutchSession,
  type ClutchTwitchAccess,
} from '@/lib/auth';
import { getLoginRuntimes, getRequestSession, isSecureAuthRequest } from '@/lib/server/auth';
import {
  TWITCH_FOLLOWS_SCOPE,
  TwitchFollowsError,
  fetchTwitchFollowedChannels,
  type TwitchFollowedChannel,
} from '@/lib/server/twitch-follows';
import {
  TwitchLoginError,
  refreshTwitchLoginToken,
  type TwitchTokenSet,
} from '@/lib/server/twitch-login';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonResponse(
  body: unknown,
  status: number,
  req: NextRequest,
  updatedSessionToken?: string,
): NextResponse {
  const response = NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
  if (updatedSessionToken) {
    response.cookies.set(CLUTCH_SESSION_COOKIE, updatedSessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureAuthRequest(req),
      path: '/',
      maxAge: CLUTCH_SESSION_MAX_AGE_SECONDS,
    });
  }
  return response;
}

function reconnectResponse(req: NextRequest, message: string): NextResponse {
  return jsonResponse(
    { error: message, code: 'reconnect_required' },
    401,
    req,
  );
}

export async function GET(req: NextRequest) {
  const runtimes = await getLoginRuntimes();
  const session = await getRequestSession(req, runtimes);
  if (!session) {
    return jsonResponse(
      { error: 'Log in to see your followed channels.', code: 'login_required' },
      401,
      req,
    );
  }
  if (authUserProvider(session.user) !== 'twitch') {
    return jsonResponse(
      {
        error: 'Followed channels are available for Twitch logins.',
        code: 'not_twitch',
      },
      403,
      req,
    );
  }
  const auth = runtimes.twitch;
  if (!auth.clientId || !auth.clientSecret || !auth.sessionSecret) {
    return jsonResponse(
      {
        error: 'Twitch login is not set up on this host.',
        code: 'not_configured',
      },
      503,
      req,
    );
  }
  const access = session.twitchAccess;
  if (!access || !access.scopes.includes(TWITCH_FOLLOWS_SCOPE)) {
    return reconnectResponse(
      req,
      'Log in with Twitch again to let Clutch read your followed channels.',
    );
  }

  let currentAccess: ClutchTwitchAccess = access;
  let updatedSessionToken: string | undefined;
  let channels: TwitchFollowedChannel[] = [];
  try {
    try {
      channels = await fetchTwitchFollowedChannels({
        accessToken: currentAccess.accessToken,
        clientId: auth.clientId,
        userId: session.user.id,
      });
    } catch (error) {
      if (
        !(error instanceof TwitchFollowsError) ||
        error.code !== 'token_invalid' ||
        !currentAccess.refreshToken
      ) {
        throw error;
      }
      let tokens: TwitchTokenSet;
      try {
        tokens = await refreshTwitchLoginToken({
          refreshToken: currentAccess.refreshToken,
          clientId: auth.clientId,
          clientSecret: auth.clientSecret,
        });
      } catch (refreshError) {
        const code =
          refreshError instanceof TwitchLoginError ? refreshError.code : 'refresh_failed';
        console.error('[twitch] followed channels token refresh failed', code);
        if (code === 'refresh_network') {
          return jsonResponse(
            {
              error: 'Could not reach Twitch to load your followed channels. Try again.',
              code: 'twitch_unavailable',
            },
            502,
            req,
          );
        }
        return reconnectResponse(
          req,
          'Twitch did not renew the saved login. Log in with Twitch again to see your followed channels.',
        );
      }
      currentAccess = {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? currentAccess.refreshToken,
        scopes: tokens.scopes.length > 0 ? tokens.scopes : currentAccess.scopes,
      };
      if (!currentAccess.scopes.includes(TWITCH_FOLLOWS_SCOPE)) {
        return reconnectResponse(
          req,
          'Log in with Twitch again to let Clutch read your followed channels.',
        );
      }
      updatedSessionToken = await createClutchSession(
        session.user,
        auth.sessionSecret,
        Date.now(),
        currentAccess,
      );
      channels = await fetchTwitchFollowedChannels({
        accessToken: currentAccess.accessToken,
        clientId: auth.clientId,
        userId: session.user.id,
      });
    }
  } catch (error) {
    const code = error instanceof TwitchFollowsError ? error.code : 'unexpected';
    if (code === 'token_invalid' || code === 'scope_missing') {
      return reconnectResponse(
        req,
        'Log in with Twitch again to let Clutch read your followed channels.',
      );
    }
    console.error('[twitch] followed channels failed', code);
    if (error instanceof TwitchFollowsError && code !== 'follows_response') {
      return jsonResponse(
        { error: error.message, code: 'twitch_unavailable' },
        502,
        req,
        updatedSessionToken,
      );
    }
    return jsonResponse(
      { error: 'Could not load your followed channels. Try again.', code: 'failed' },
      500,
      req,
      updatedSessionToken,
    );
  }

  return jsonResponse(
    { channels, total: channels.length },
    200,
    req,
    updatedSessionToken,
  );
}
