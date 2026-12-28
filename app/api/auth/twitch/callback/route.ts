import { NextRequest, NextResponse } from 'next/server';
import {
  CLUTCH_SESSION_COOKIE,
  CLUTCH_SESSION_MAX_AGE_SECONDS,
  TWITCH_OAUTH_COOKIE,
  authSafeEqualStrings,
  createClutchSession,
  isAuthUserAllowed,
  openTwitchOAuthState,
} from '@/lib/auth';
import { getLoginRuntimes, isSecureAuthRequest } from '@/lib/server/auth';
import {
  TWITCH_LOGIN_SCOPES,
  TwitchLoginError,
  buildTwitchRedirectUri,
  exchangeTwitchLoginCode,
  fetchTwitchLoginUser,
} from '@/lib/server/twitch-login';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function redirectTo(req: NextRequest, location: string, clearState: boolean): NextResponse {
  const response = new NextResponse(null, {
    status: 302,
    headers: {
      Location: new URL(location, req.nextUrl.origin).toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  if (clearState) {
    response.cookies.set(TWITCH_OAUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureAuthRequest(req),
      path: '/api/auth/twitch',
      maxAge: 0,
    });
  }
  return response;
}

function errorRedirect(
  req: NextRequest,
  code: string,
  clearState = true,
  reason?: string,
): NextResponse {
  const detail = reason ? `&reason=${encodeURIComponent(reason)}` : '';
  return redirectTo(req, `/login?error=${encodeURIComponent(code)}${detail}`, clearState);
}

export async function GET(req: NextRequest) {
  const runtimes = await getLoginRuntimes();
  const auth = runtimes.twitch;
  if (!auth.enabled || !auth.clientId || !auth.clientSecret || !auth.sessionSecret) {
    const missing = [
      !auth.clientId && 'client_id',
      !auth.clientSecret && 'client_secret',
      !auth.sessionSecret && 'session_secret',
    ].filter(Boolean);
    console.error('[auth] Twitch callback is missing settings', missing.join(',') || 'unknown');
    const detail = missing.length > 0 ? `&missing=${encodeURIComponent(missing.join(','))}` : '';
    return redirectTo(req, `/login?error=not_configured${detail}`, false);
  }

  const savedState = await openTwitchOAuthState(
    req.cookies.get(TWITCH_OAUTH_COOKIE)?.value,
    auth.sessionSecret,
  );
  if (!savedState) return errorRedirect(req, 'expired');

  const params = req.nextUrl.searchParams;
  const returnedState = params.get('state');
  if (!returnedState || !authSafeEqualStrings(returnedState, savedState.state)) {
    return errorRedirect(req, 'failed', true, 'state_mismatch');
  }
  const oauthError = params.get('error');
  if (oauthError) {
    if (oauthError === 'access_denied') return errorRedirect(req, 'cancelled');
    if (oauthError === 'redirect_mismatch') {
      return errorRedirect(req, 'redirect_mismatch', true, 'twitch_redirect_mismatch');
    }
    return errorRedirect(req, 'failed', true, 'twitch_denied');
  }

  const code = params.get('code');
  if (!code) return errorRedirect(req, 'failed', true, 'no_code');

  try {
    const redirectUri = buildTwitchRedirectUri(req.nextUrl, auth.redirectBase);
    const tokens = await exchangeTwitchLoginCode({
      code,
      redirectUri,
      clientId: auth.clientId,
      clientSecret: auth.clientSecret,
    });
    const user = await fetchTwitchLoginUser({
      accessToken: tokens.accessToken,
      clientId: auth.clientId,
    });
    if (
      !isAuthUserAllowed(user, {
        twitch: runtimes.twitch.allowlist,
        google: runtimes.google.allowlist,
      })
    ) {
      return errorRedirect(req, 'not_allowed');
    }
    const sessionToken = await createClutchSession(user, auth.sessionSecret, Date.now(), {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      scopes: tokens.scopes.length > 0 ? tokens.scopes : [...TWITCH_LOGIN_SCOPES],
    });
    const response = redirectTo(req, savedState.returnTo, true);
    response.cookies.set(CLUTCH_SESSION_COOKIE, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureAuthRequest(req) || redirectUri.startsWith('https://'),
      path: '/',
      maxAge: CLUTCH_SESSION_MAX_AGE_SECONDS,
    });
    return response;
  } catch (error) {
    const reason = error instanceof TwitchLoginError ? error.code : 'unexpected';
    console.error('[auth] Twitch login callback failed', reason);
    if (reason.startsWith('redirect_uri')) {
      return errorRedirect(req, 'redirect_mismatch', true, reason);
    }
    return errorRedirect(req, 'failed', true, reason);
  }
}
