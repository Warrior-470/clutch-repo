import { NextRequest, NextResponse } from 'next/server';
import {
  GOOGLE_OAUTH_COOKIE,
  GOOGLE_OAUTH_MAX_AGE_SECONDS,
  createGoogleOAuthState,
  randomAuthToken,
} from '@/lib/auth';
import { getGoogleLoginRuntime, isSecureAuthRequest } from '@/lib/server/auth';
import { buildGoogleAuthorizeUrl, buildGoogleRedirectUri } from '@/lib/server/google-login';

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
  const auth = await getGoogleLoginRuntime();
  if (!auth.enabled || !auth.clientId || !auth.clientSecret || !auth.sessionSecret) {
    return loginRedirect(req, '/login?error=not_configured');
  }

  let redirectUri: string;
  try {
    redirectUri = buildGoogleRedirectUri(req.nextUrl, auth.redirectBase);
  } catch (error) {
    console.error(
      '[auth] invalid GOOGLE_LOGIN_REDIRECT_BASE',
      error instanceof Error ? error.name : 'unknown',
    );
    return loginRedirect(req, '/login?error=failed');
  }

  const state = randomAuthToken(32);
  const sealedState = await createGoogleOAuthState(
    state,
    req.nextUrl.searchParams.get('returnTo'),
    auth.sessionSecret,
  );
  const authorizeUrl = buildGoogleAuthorizeUrl({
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
  response.cookies.set(GOOGLE_OAUTH_COOKIE, sealedState, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureAuthRequest(req) || redirectUri.startsWith('https://'),
    path: '/api/auth/google',
    maxAge: GOOGLE_OAUTH_MAX_AGE_SECONDS,
  });
  return response;
}
