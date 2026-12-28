import { NextRequest, NextResponse } from 'next/server';
import {
  CLUTCH_SESSION_COOKIE,
  CLUTCH_SESSION_MAX_AGE_SECONDS,
  GOOGLE_OAUTH_COOKIE,
  authSafeEqualStrings,
  createClutchSession,
  isAuthUserAllowed,
  openGoogleOAuthState,
} from '@/lib/auth';
import { getLoginRuntimes, isSecureAuthRequest } from '@/lib/server/auth';
import {
  GoogleLoginError,
  buildGoogleRedirectUri,
  exchangeGoogleLoginCode,
  fetchGoogleLoginUser,
} from '@/lib/server/google-login';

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
    response.cookies.set(GOOGLE_OAUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureAuthRequest(req),
      path: '/api/auth/google',
      maxAge: 0,
    });
  }
  return response;
}

function errorRedirect(req: NextRequest, code: string, clearState = true): NextResponse {
  return redirectTo(req, `/login?error=${encodeURIComponent(code)}`, clearState);
}

export async function GET(req: NextRequest) {
  const runtimes = await getLoginRuntimes();
  const auth = runtimes.google;
  if (!auth.enabled || !auth.clientId || !auth.clientSecret || !auth.sessionSecret) {
    return errorRedirect(req, 'not_configured', false);
  }

  const savedState = await openGoogleOAuthState(
    req.cookies.get(GOOGLE_OAUTH_COOKIE)?.value,
    auth.sessionSecret,
  );
  if (!savedState) return errorRedirect(req, 'expired');

  const params = req.nextUrl.searchParams;
  const returnedState = params.get('state');
  if (!returnedState || !authSafeEqualStrings(returnedState, savedState.state)) {
    return errorRedirect(req, 'failed');
  }
  const oauthError = params.get('error');
  if (oauthError) {
    return errorRedirect(req, oauthError === 'access_denied' ? 'cancelled' : 'failed');
  }

  const code = params.get('code');
  if (!code) return errorRedirect(req, 'failed');

  try {
    const redirectUri = buildGoogleRedirectUri(req.nextUrl, auth.redirectBase);
    const accessToken = await exchangeGoogleLoginCode({
      code,
      redirectUri,
      clientId: auth.clientId,
      clientSecret: auth.clientSecret,
    });
    const user = await fetchGoogleLoginUser({ accessToken });
    if (
      !isAuthUserAllowed(user, {
        twitch: runtimes.twitch.allowlist,
        google: runtimes.google.allowlist,
      })
    ) {
      return errorRedirect(req, 'not_allowed');
    }
    const sessionToken = await createClutchSession(user, auth.sessionSecret);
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
    console.error(
      '[auth] Google login callback failed',
      error instanceof GoogleLoginError ? error.name : error instanceof Error ? error.name : 'unknown',
    );
    return errorRedirect(req, 'failed');
  }
}
