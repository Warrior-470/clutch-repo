import { NextRequest, NextResponse } from 'next/server';
import {
  TWITCH_OAUTH_COOKIE,
  TWITCH_OAUTH_MAX_AGE_SECONDS,
  createTwitchOAuthState,
  randomAuthToken,
} from '@/lib/auth';
import { getTwitchLoginRuntime, isSecureAuthRequest } from '@/lib/server/auth';
import { buildTwitchAuthorizeUrl, buildTwitchRedirectUri } from '@/lib/server/twitch-login';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function loginRedirect(req: NextRequest, location: string): NextResponse {
  return new NextResponse(null, {
    status: 302,
    headers: {
      Location: new URL(location, req.nextUrl.origin).toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function GET(req: NextRequest) {
  const auth = await getTwitchLoginRuntime();
  if (!auth.enabled || !auth.clientId || !auth.clientSecret || !auth.sessionSecret) {
    const missing = [
      !auth.clientId && 'client_id',
      !auth.clientSecret && 'client_secret',
      !auth.sessionSecret && 'session_secret',
    ].filter(Boolean);
    console.error('[auth] Twitch start is missing settings', missing.join(',') || 'unknown');
    const detail = missing.length > 0 ? `&missing=${encodeURIComponent(missing.join(','))}` : '';
    return loginRedirect(req, `/login?error=not_configured${detail}`);
  }

  let redirectUri: string;
  try {
    redirectUri = buildTwitchRedirectUri(req.nextUrl, auth.redirectBase);
  } catch (error) {
    console.error(
      '[auth] invalid TWITCH_LOGIN_REDIRECT_BASE',
      error instanceof Error ? error.name : 'unknown',
    );
    return loginRedirect(req, '/login?error=failed');
  }

  const state = randomAuthToken(32);
  const sealedState = await createTwitchOAuthState(
    state,
    req.nextUrl.searchParams.get('returnTo'),
    auth.sessionSecret,
  );
  const authorizeUrl = buildTwitchAuthorizeUrl({
    clientId: auth.clientId,
    redirectUri,
    state,
  });

  const response = new NextResponse(null, {
    status: 302,
    headers: {
      Location: authorizeUrl,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  response.cookies.set(TWITCH_OAUTH_COOKIE, sealedState, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureAuthRequest(req) || redirectUri.startsWith('https://'),
    path: '/api/auth/twitch',
    maxAge: TWITCH_OAUTH_MAX_AGE_SECONDS,
  });
  return response;
}
