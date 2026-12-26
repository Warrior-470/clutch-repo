import { NextResponse, type NextRequest } from 'next/server';
import {
  CLUTCH_SESSION_COOKIE,
  authUserProvider,
  isAuthUserAllowed,
  openClutchSession,
  parseGoogleLoginAllowlist,
  parseTwitchLoginAllowlist,
  sessionSecretFrom,
} from './lib/auth';
import { readAuthRuntimeValues } from './lib/auth-env';

// Next 16.5.3 returns empty 200 responses from proxy.ts with `next start`.
// Keep middleware.ts until the proxy path works in production builds.

async function safeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftHash);
  const rightBytes = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
}

async function hasValidBasicAuth(
  request: NextRequest,
  expectedUser: string,
  expectedPassword: string | undefined,
): Promise<boolean> {
  if (!expectedPassword) return false;
  const match = /^Basic\s+(.+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match) return false;

  let decoded: string;
  try {
    const binary = atob(match[1]);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return false;
  }

  const separator = decoded.indexOf(':');
  if (separator < 0) return false;

  const user = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  return (await safeEqual(user, expectedUser)) && (await safeEqual(password, expectedPassword));
}

function unauthorized(request: NextRequest): NextResponse {
  const isApi = request.nextUrl.pathname.startsWith('/api/');
  return new NextResponse(isApi ? JSON.stringify({ error: 'Authentication required.' }) : 'Authentication required.', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="Clutch", charset="UTF-8"',
      'Content-Type': isApi ? 'application/json' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      Vary: 'Authorization, Cookie',
    },
  });
}

const PASSTHROUGH_ERRORS = new Set([
  'redirect_mismatch',
  'access_denied',
  'not_allowed',
  'expired',
  'failed',
  'cancelled',
  'not_configured',
]);

function loginRedirect(request: NextRequest, error?: string): NextResponse {
  const returnTo = `${request.nextUrl.pathname}${request.nextUrl.search}`;
  const incomingError = request.nextUrl.searchParams.get('error');
  if (!error && incomingError && PASSTHROUGH_ERRORS.has(incomingError)) {
    error = incomingError;
  }
  const params = new URLSearchParams();
  if (
    returnTo &&
    returnTo !== '/' &&
    !returnTo.startsWith('/api/') &&
    !returnTo.startsWith('/login')
  ) {
    params.set('returnTo', returnTo);
  }
  if (error) params.set('error', error);
  const query = params.toString();
  const target = request.nextUrl.clone();
  target.pathname = '/login';
  target.search = query ? `?${query}` : '';
  return new NextResponse(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      Vary: 'Cookie',
    },
  });
}

function isPublicAuthPath(pathname: string): boolean {
  return (
    pathname === '/login' ||
    pathname === '/api/auth/session' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/auth/twitch/start' ||
    pathname === '/api/auth/twitch/callback' ||
    pathname === '/api/auth/google/start' ||
    pathname === '/api/auth/google/callback'
  );
}

function isRepeatAsset(pathname: string): boolean {
  return pathname.startsWith('/demo/') || pathname.startsWith('/fonts/');
}

function passThrough(request: NextRequest): NextResponse {
  const response = NextResponse.next();
  if (isRepeatAsset(request.nextUrl.pathname)) {
    response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }
  return response;
}

function allowed(request: NextRequest): NextResponse {
  const response = NextResponse.next();
  response.headers.set('Vary', 'Authorization, Cookie');
  response.headers.set(
    'Cache-Control',
    isRepeatAsset(request.nextUrl.pathname)
      ? 'public, max-age=31536000, immutable'
      : 'private, no-store',
  );
  return response;
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const pathname = request.nextUrl.pathname;
  if (pathname === '/api/health') return NextResponse.next();

  const settings = readAuthRuntimeValues();
  const expectedPassword = settings.CLUTCH_ACCESS_PASSWORD;
  const requireAuth =
    settings.CLUTCH_REQUIRE_AUTH === '1' || settings.CLUTCH_REQUIRE_AUTH === 'true';
  const expectedUser = settings.CLUTCH_ACCESS_USER?.trim() || 'clutch';
  const clientId = settings.TWITCH_LOGIN_CLIENT_ID?.trim();
  const clientSecret = settings.TWITCH_LOGIN_CLIENT_SECRET?.trim();
  const googleClientId = settings.GOOGLE_LOGIN_CLIENT_ID?.trim();
  const googleClientSecret = settings.GOOGLE_LOGIN_CLIENT_SECRET?.trim();
  const sessionSecret = sessionSecretFrom({
    CLUTCH_SESSION_SECRET: settings.CLUTCH_SESSION_SECRET,
    CLUTCH_ACCESS_PASSWORD: expectedPassword,
    TWITCH_LOGIN_CLIENT_SECRET: clientSecret,
    GOOGLE_LOGIN_CLIENT_SECRET: googleClientSecret,
  });
  const twitchLoginEnabled = Boolean(clientId && clientSecret && sessionSecret);
  const googleLoginEnabled = Boolean(googleClientId && googleClientSecret && sessionSecret);
  const loginEnabled = twitchLoginEnabled || googleLoginEnabled;

  if (loginEnabled && sessionSecret) {
    if (isPublicAuthPath(pathname)) return allowed(request);
    const allowlistActive =
      parseTwitchLoginAllowlist(settings.TWITCH_LOGIN_ALLOWLIST) !== null ||
      parseGoogleLoginAllowlist(settings.GOOGLE_LOGIN_ALLOWLIST) !== null;
    if (
      !allowlistActive &&
      (await hasValidBasicAuth(request, expectedUser, expectedPassword))
    ) {
      return allowed(request);
    }
    const session = await openClutchSession(
      request.cookies.get(CLUTCH_SESSION_COOKIE)?.value,
      sessionSecret,
    );
    if (session) {
      const provider = authUserProvider(session.user);
      const providerEnabled = provider === 'google' ? googleLoginEnabled : twitchLoginEnabled;
      if (providerEnabled) {
        if (
          isAuthUserAllowed(session.user, {
            twitch: settings.TWITCH_LOGIN_ALLOWLIST,
            google: settings.GOOGLE_LOGIN_ALLOWLIST,
          })
        ) {
          return allowed(request);
        }
        if (pathname.startsWith('/api/')) return unauthorized(request);
        if (request.method === 'GET' || request.method === 'HEAD') {
          return loginRedirect(request, 'not_allowed');
        }
        return unauthorized(request);
      }
    }
    if (pathname.startsWith('/api/')) return unauthorized(request);
    if (request.method === 'GET' || request.method === 'HEAD') return loginRedirect(request);
    return unauthorized(request);
  }

  if (!expectedPassword) {
    return requireAuth ? unauthorized(request) : passThrough(request);
  }
  if (await hasValidBasicAuth(request, expectedUser, expectedPassword)) return allowed(request);
  return unauthorized(request);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|icon.svg).*)'],
};
