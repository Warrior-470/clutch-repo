/** Tests for Google app login: profiles, OAuth routes, session, and middleware. */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeUrl = pathToFileURL(path.join(root, 'lib/server/runtime.ts')).href;
const cloudflareMock = `data:text/javascript,${encodeURIComponent(
  'export async function getCloudflareContext() { return { env: globalThis.__googleAuthTestEnv }; }',
)}`;
const workersRuntimeMock = `data:text/javascript,${encodeURIComponent(
  'export function isWorkersRuntime() { return true; }',
)}`;

function resolveSource(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
      return {
        url: pathToFileURL(path.join(root, 'node_modules/next/server.js')).href,
        shortCircuit: true,
      };
    }
    if (specifier === '@opennextjs/cloudflare') {
      return { url: cloudflareMock, shortCircuit: true };
    }
    let target = null;
    if (specifier.startsWith('@/')) {
      target = resolveSource(path.join(root, specifier.slice(2)));
    } else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) {
      const url = pathToFileURL(target).href;
      if (url === runtimeUrl) return { url: workersRuntimeMock, shortCircuit: true };
      return { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { NextRequest } = await import('next/server');
const {
  CLUTCH_SESSION_COOKIE,
  GOOGLE_OAUTH_COOKIE,
  createClutchSession,
  createGoogleOAuthState,
  isAuthUserAllowed,
  isGoogleLoginAllowed,
  openClutchSession,
  openGoogleOAuthState,
  parseGoogleLoginAllowlist,
  sessionSecretFrom,
} = await import('../lib/auth.ts');
const { resolveGoogleLoginSettings } = await import('../lib/server/auth.ts');
const {
  buildGoogleAuthorizeUrl,
  buildGoogleRedirectUri,
  parseGoogleLoginUser,
} = await import('../lib/server/google-login.ts');
const { GET: startLogin } = await import('../app/api/auth/google/start/route.ts');
const { GET: loginCallback } = await import('../app/api/auth/google/callback/route.ts');
const { GET: readSession } = await import('../app/api/auth/session/route.ts');
const { middleware } = await import('../middleware.ts');

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
const sessionSecret = 'test-session-secret';
const googleUser = {
  id: '1234567890',
  login: 'streamer@gmail.com',
  displayName: 'Streamer',
  avatarUrl: 'https://lh3.googleusercontent.com/avatar.png',
  provider: 'google',
};

function resetEnv() {
  for (const key of [
    'GOOGLE_LOGIN_CLIENT_ID',
    'GOOGLE_LOGIN_CLIENT_SECRET',
    'GOOGLE_LOGIN_REDIRECT_BASE',
    'GOOGLE_LOGIN_ALLOWLIST',
    'TWITCH_LOGIN_CLIENT_ID',
    'TWITCH_LOGIN_CLIENT_SECRET',
    'TWITCH_LOGIN_ALLOWLIST',
    'CLUTCH_SESSION_SECRET',
    'CLUTCH_ACCESS_PASSWORD',
    'CLUTCH_REQUIRE_AUTH',
  ]) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  delete globalThis.__googleAuthTestEnv;
}

function setHostedEnv(extra = {}) {
  globalThis.__googleAuthTestEnv = {
    GOOGLE_LOGIN_CLIENT_ID: 'google-client-id',
    GOOGLE_LOGIN_CLIENT_SECRET: 'google-client-secret',
    CLUTCH_ACCESS_PASSWORD: 'test-access-password',
    CLUTCH_REQUIRE_AUTH: '1',
    ...extra,
  };
}

function responseCookie(response, name) {
  const headers =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const header of headers) {
    const first = header.split(';')[0];
    const separator = first.indexOf('=');
    if (separator > 0 && first.slice(0, separator) === name) {
      return first.slice(separator + 1);
    }
  }
  return null;
}

afterEach(() => {
  resetEnv();
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
});

test('Google login needs client id, client secret, and a signing secret', () => {
  assert.equal(resolveGoogleLoginSettings({}).enabled, false);
  assert.equal(
    resolveGoogleLoginSettings({
      GOOGLE_LOGIN_CLIENT_ID: 'id',
      GOOGLE_LOGIN_CLIENT_SECRET: 'secret',
    }).enabled,
    true,
  );
  assert.equal(
    resolveGoogleLoginSettings({
      GOOGLE_LOGIN_CLIENT_ID: 'id',
      GOOGLE_LOGIN_CLIENT_SECRET: 'secret',
      CLUTCH_SESSION_SECRET: 'session',
    }).sessionSecret,
    'session',
  );
  assert.equal(
    sessionSecretFrom({ GOOGLE_LOGIN_CLIENT_SECRET: 'google-secret' }),
    'google-secret',
  );
});

test('Google allowlist matches email addresses and fails closed when set', () => {
  assert.equal(parseGoogleLoginAllowlist(''), null);
  assert.deepEqual(parseGoogleLoginAllowlist('Alice@Gmail.com, bob@gmail.com'), [
    'alice@gmail.com',
    'bob@gmail.com',
  ]);
  assert.equal(isGoogleLoginAllowed('anyone@gmail.com', undefined), true);
  assert.equal(isGoogleLoginAllowed('ALICE@GMAIL.COM', 'alice@gmail.com'), true);
  assert.equal(isGoogleLoginAllowed('@bob@gmail.com', 'alice@gmail.com, bob@gmail.com'), true);
  assert.equal(isGoogleLoginAllowed('mallory@gmail.com', 'alice@gmail.com'), false);
  assert.equal(isGoogleLoginAllowed('alice@gmail.com', ' , '), false);

  const twitchUser = { id: '1', login: 'streamer', displayName: 'Streamer', avatarUrl: null };
  assert.equal(isAuthUserAllowed(googleUser, {}), true);
  assert.equal(isAuthUserAllowed(twitchUser, { twitch: 'streamer' }), true);
  assert.equal(isAuthUserAllowed(googleUser, { twitch: 'streamer' }), false);
  assert.equal(isAuthUserAllowed(twitchUser, { google: 'alice@gmail.com' }), false);
  assert.equal(
    isAuthUserAllowed(googleUser, { twitch: 'streamer', google: 'alice@gmail.com' }),
    false,
  );
  assert.equal(
    isAuthUserAllowed(googleUser, {
      twitch: 'streamer',
      google: 'streamer@gmail.com',
    }),
    true,
  );
});

test('Google authorize URL and redirect URI use Google OAuth endpoints', () => {
  const url = new URL(
    buildGoogleAuthorizeUrl({
      clientId: 'google-client-id',
      redirectUri: 'https://clutch.example/api/auth/google/callback',
      state: 'state-value',
    }),
  );
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'), 'google-client-id');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'https://clutch.example/api/auth/google/callback',
  );
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'openid email profile');
  assert.equal(url.searchParams.get('state'), 'state-value');
  assert.equal(url.searchParams.get('prompt'), 'select_account');
  assert.equal(
    buildGoogleRedirectUri(new URL('https://clutch.example/login'), null),
    'https://clutch.example/api/auth/google/callback',
  );
  assert.equal(
    buildGoogleRedirectUri(new URL('https://clutch.example/login'), 'https://host.example/app/'),
    'https://host.example/app/api/auth/google/callback',
  );
  assert.throws(() => buildGoogleRedirectUri(new URL('https://clutch.example'), 'not a url'));
});

test('Google user parsing accepts only verified email profiles', () => {
  assert.deepEqual(
    parseGoogleLoginUser({
      sub: '1234567890',
      email: 'Streamer@Gmail.com',
      email_verified: true,
      name: 'Streamer Name',
      picture: 'https://lh3.googleusercontent.com/avatar.png',
    }),
    {
      id: '1234567890',
      login: 'streamer@gmail.com',
      displayName: 'Streamer Name',
      avatarUrl: 'https://lh3.googleusercontent.com/avatar.png',
      provider: 'google',
    },
  );
  assert.equal(
    parseGoogleLoginUser({
      sub: '1234567890',
      email: 'streamer@gmail.com',
      email_verified: false,
    }),
    null,
  );
  assert.equal(parseGoogleLoginUser({ email: 'streamer@gmail.com', email_verified: true }), null);
  assert.equal(
    parseGoogleLoginUser({ sub: 'bad id', email: 'streamer@gmail.com', email_verified: true }),
    null,
  );
  assert.equal(
    parseGoogleLoginUser({ sub: '123', email: 'not-an-email', email_verified: true }),
    null,
  );
  assert.equal(
    parseGoogleLoginUser({
      sub: '123',
      email: 'streamer@gmail.com',
      email_verified: true,
      picture: 'javascript:alert(1)',
    })?.avatarUrl,
    null,
  );
});

test('Google login start, callback, session, and logout work together', async () => {
  setHostedEnv({ GOOGLE_LOGIN_ALLOWLIST: '@STREAMER@gmail.com' });
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({
        access_token: 'google-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({
        sub: googleUser.id,
        email: 'Streamer@Gmail.com',
        email_verified: true,
        name: googleUser.displayName,
        picture: googleUser.avatarUrl,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const startReq = new NextRequest(
    'https://clutch.example/api/auth/google/start?returnTo=%2Fstudio%3Fx%3D1',
  );
  const startRes = await startLogin(startReq);
  assert.equal(startRes.status, 302);
  const authorize = new URL(startRes.headers.get('location'));
  assert.equal(authorize.origin + authorize.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(authorize.searchParams.get('client_id'), 'google-client-id');
  assert.equal(
    authorize.searchParams.get('redirect_uri'),
    'https://clutch.example/api/auth/google/callback',
  );
  const state = authorize.searchParams.get('state');
  assert.ok(state && state.length >= 20);
  const stateCookie = responseCookie(startRes, GOOGLE_OAUTH_COOKIE);
  assert.ok(stateCookie);
  const savedState = await openGoogleOAuthState(stateCookie, 'test-access-password');
  assert.equal(savedState?.state, state);
  assert.equal(savedState?.returnTo, '/studio?x=1');

  const callbackReq = new NextRequest(
    `https://clutch.example/api/auth/google/callback?code=oauth-code&state=${encodeURIComponent(
      state,
    )}`,
    { headers: { cookie: `${GOOGLE_OAUTH_COOKIE}=${stateCookie}` } },
  );
  const callbackRes = await loginCallback(callbackReq);
  assert.equal(callbackRes.status, 302);
  assert.equal(callbackRes.headers.get('location'), 'https://clutch.example/studio?x=1');
  const sessionCookie = responseCookie(callbackRes, CLUTCH_SESSION_COOKIE);
  assert.ok(sessionCookie);
  const cleared = callbackRes.headers
    .getSetCookie()
    .find((header) => header.startsWith(`${GOOGLE_OAUTH_COOKIE}=`));
  assert.match(cleared ?? '', /Max-Age=0/i);
  const opened = await openClutchSession(sessionCookie, 'test-access-password');
  assert.deepEqual(opened?.user, googleUser);

  const tokenCall = calls.find((call) => call.url === 'https://oauth2.googleapis.com/token');
  assert.ok(tokenCall);
  assert.equal(tokenCall.init.method, 'POST');
  const body = new URLSearchParams(tokenCall.init.body);
  assert.equal(body.get('client_id'), 'google-client-id');
  assert.equal(body.get('client_secret'), 'google-client-secret');
  assert.equal(body.get('code'), 'oauth-code');
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(
    body.get('redirect_uri'),
    'https://clutch.example/api/auth/google/callback',
  );
  const userCall = calls.find(
    (call) => call.url === 'https://openidconnect.googleapis.com/v1/userinfo',
  );
  assert.ok(userCall);
  const userHeaders = new Headers(userCall.init.headers);
  assert.equal(userHeaders.get('authorization'), 'Bearer google-access-token');
  assert.equal(calls.length, 2);

  const sessionReq = new NextRequest('https://clutch.example/api/auth/session', {
    headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${sessionCookie}` },
  });
  const sessionRes = await readSession(sessionReq);
  assert.equal(sessionRes.status, 200);
  assert.deepEqual(await sessionRes.json(), {
    user: googleUser,
    twitchLoginEnabled: false,
    googleLoginEnabled: true,
  });
  const anonymousRes = await readSession(
    new NextRequest('https://clutch.example/api/auth/session'),
  );
  assert.deepEqual(await anonymousRes.json(), {
    user: null,
    twitchLoginEnabled: false,
    googleLoginEnabled: true,
  });
});

test('Google callback rejects logins outside the allowlist and bad states', async () => {
  setHostedEnv({ GOOGLE_LOGIN_ALLOWLIST: 'someone@gmail.com' });
  let fetches = 0;
  globalThis.fetch = async (input) => {
    fetches += 1;
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'google-access-token', expires_in: 3600 });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({
        sub: googleUser.id,
        email: googleUser.login,
        email_verified: true,
        name: googleUser.displayName,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const sealed = await createGoogleOAuthState('good-state', '/studio', 'test-access-password');
  const denied = await loginCallback(
    new NextRequest(
      'https://clutch.example/api/auth/google/callback?code=oauth-code&state=good-state',
      { headers: { cookie: `${GOOGLE_OAUTH_COOKIE}=${sealed}` } },
    ),
  );
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), 'https://clutch.example/login?error=not_allowed');
  assert.equal(responseCookie(denied, CLUTCH_SESSION_COOKIE), null);
  assert.equal(fetches, 2);

  const missing = await loginCallback(
    new NextRequest('https://clutch.example/api/auth/google/callback?code=x&state=y'),
  );
  assert.equal(missing.headers.get('location'), 'https://clutch.example/login?error=expired');
  const badState = await loginCallback(
    new NextRequest('https://clutch.example/api/auth/google/callback?code=x&state=wrong', {
      headers: { cookie: `${GOOGLE_OAUTH_COOKIE}=${sealed}` },
    }),
  );
  assert.equal(badState.headers.get('location'), 'https://clutch.example/login?error=failed');
  const cancelled = await loginCallback(
    new NextRequest(
      'https://clutch.example/api/auth/google/callback?error=access_denied&state=good-state',
      { headers: { cookie: `${GOOGLE_OAUTH_COOKIE}=${sealed}` } },
    ),
  );
  assert.equal(
    cancelled.headers.get('location'),
    'https://clutch.example/login?error=cancelled',
  );
  assert.equal(fetches, 2);
});

test('Google login is denied when only the Twitch allowlist is set', async () => {
  setHostedEnv({ TWITCH_LOGIN_ALLOWLIST: 'streamer' });
  process.env.GOOGLE_LOGIN_CLIENT_ID = 'google-client-id';
  process.env.GOOGLE_LOGIN_CLIENT_SECRET = 'google-client-secret';
  process.env.TWITCH_LOGIN_ALLOWLIST = 'streamer';
  process.env.CLUTCH_ACCESS_PASSWORD = 'test-access-password';
  process.env.CLUTCH_REQUIRE_AUTH = '1';
  delete process.env.GOOGLE_LOGIN_ALLOWLIST;
  delete process.env.CLUTCH_SESSION_SECRET;

  let fetches = 0;
  globalThis.fetch = async (input) => {
    fetches += 1;
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'google-access-token', expires_in: 3600 });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({
        sub: googleUser.id,
        email: googleUser.login,
        email_verified: true,
        name: googleUser.displayName,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const sealed = await createGoogleOAuthState(
    'good-state',
    '/studio',
    'test-access-password',
  );
  const callbackRes = await loginCallback(
    new NextRequest(
      'https://clutch.example/api/auth/google/callback?code=oauth-code&state=good-state',
      { headers: { cookie: `${GOOGLE_OAUTH_COOKIE}=${sealed}` } },
    ),
  );
  assert.equal(callbackRes.status, 302);
  assert.equal(
    callbackRes.headers.get('location'),
    'https://clutch.example/login?error=not_allowed',
  );
  assert.equal(responseCookie(callbackRes, CLUTCH_SESSION_COOKIE), null);
  assert.equal(fetches, 2);

  const token = await createClutchSession(googleUser, 'test-access-password');
  const sessionRes = await readSession(
    new NextRequest('https://clutch.example/api/auth/session', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  const body = await sessionRes.json();
  assert.equal(body.user, null);
  assert.equal(body.googleLoginEnabled, true);

  const page = await middleware(
    new NextRequest('https://clutch.example/studio', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(page.status, 302);
  assert.equal(
    page.headers.get('location'),
    'https://clutch.example/login?returnTo=%2Fstudio&error=not_allowed',
  );
  const api = await middleware(
    new NextRequest('https://clutch.example/api/live/status', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(api.status, 401);
});

test('middleware accepts Google sessions, allowlist, and public Google login paths', async () => {
  process.env.GOOGLE_LOGIN_CLIENT_ID = 'google-client-id';
  process.env.GOOGLE_LOGIN_CLIENT_SECRET = 'google-client-secret';
  process.env.CLUTCH_ACCESS_PASSWORD = 'test-access-password';
  process.env.CLUTCH_REQUIRE_AUTH = '1';
  delete process.env.CLUTCH_SESSION_SECRET;
  delete process.env.TWITCH_LOGIN_CLIENT_ID;
  delete process.env.TWITCH_LOGIN_CLIENT_SECRET;
  delete process.env.GOOGLE_LOGIN_ALLOWLIST;
  delete process.env.TWITCH_LOGIN_ALLOWLIST;
  const token = await createClutchSession(googleUser, 'test-access-password');

  const page = await middleware(
    new NextRequest('https://clutch.example/studio', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(page.headers.get('x-middleware-next'), '1');

  const startPath = await middleware(
    new NextRequest('https://clutch.example/api/auth/google/start'),
  );
  assert.equal(startPath.headers.get('x-middleware-next'), '1');
  const callbackPath = await middleware(
    new NextRequest('https://clutch.example/api/auth/google/callback'),
  );
  assert.equal(callbackPath.headers.get('x-middleware-next'), '1');

  const signedOut = await middleware(new NextRequest('https://clutch.example/studio'));
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.headers.get('location'), 'https://clutch.example/login?returnTo=%2Fstudio');

  process.env.GOOGLE_LOGIN_ALLOWLIST = 'someone@gmail.com';
  const deniedPage = await middleware(
    new NextRequest('https://clutch.example/studio', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(deniedPage.status, 302);
  assert.equal(
    deniedPage.headers.get('location'),
    'https://clutch.example/login?returnTo=%2Fstudio&error=not_allowed',
  );
  const deniedApi = await middleware(
    new NextRequest('https://clutch.example/api/live/status', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(deniedApi.status, 401);

  process.env.GOOGLE_LOGIN_ALLOWLIST = '@STREAMER@gmail.com';
  const allowedPage = await middleware(
    new NextRequest('https://clutch.example/studio', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(allowedPage.headers.get('x-middleware-next'), '1');
  assert.equal(await createClutchSession(googleUser, sessionSecret).then((value) => Boolean(value)), true);
});
