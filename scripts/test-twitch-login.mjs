/** Tests for Twitch login: session cookies, OAuth routes, and middleware. */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeUrl = pathToFileURL(path.join(root, 'lib/server/runtime.ts')).href;
const cloudflareMock = `data:text/javascript,${encodeURIComponent(
  'export async function getCloudflareContext() { return { env: globalThis.__twitchAuthTestEnv }; }',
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
  TWITCH_OAUTH_COOKIE,
  CLUTCH_SESSION_MAX_AGE_SECONDS,
  createClutchSession,
  createTwitchOAuthState,
  isTwitchLoginAllowed,
  normalizeReturnTo,
  openClutchSession,
  openTwitchOAuthState,
  parseTwitchLoginAllowlist,
  sessionSecretFrom,
} = await import('../lib/auth.ts');
const { resolveTwitchLoginSettings } = await import('../lib/server/auth.ts');
const {
  buildTwitchAuthorizeUrl,
  buildTwitchRedirectUri,
  parseTwitchLoginUser,
} = await import('../lib/server/twitch-login.ts');
const { GET: startLogin } = await import('../app/api/auth/twitch/start/route.ts');
const { GET: loginCallback } = await import('../app/api/auth/twitch/callback/route.ts');
const { GET: readSession } = await import('../app/api/auth/session/route.ts');
const { GET: getFollowedChannels } = await import('../app/api/twitch/followed/route.ts');
const { POST: logout } = await import('../app/api/auth/logout/route.ts');
const {
  TwitchFollowsError,
  parseTwitchFollowedPage,
  parseTwitchFollowedStreamPage,
} = await import('../lib/server/twitch-follows.ts');
const { middleware } = await import('../middleware.ts');

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
const originalRuntimeContext = Object.getOwnPropertyDescriptor(
  globalThis,
  Symbol.for('__cloudflare-context__'),
);
const sessionSecret = 'test-session-secret';
const user = {
  id: '12345',
  login: 'streamer',
  displayName: 'Streamer',
  avatarUrl: 'https://static-cdn.jtvnw.net/avatar.png',
};

function resetEnv() {
  for (const key of [
    'TWITCH_LOGIN_CLIENT_ID',
    'TWITCH_LOGIN_CLIENT_SECRET',
    'TWITCH_LOGIN_REDIRECT_BASE',
    'TWITCH_LOGIN_ALLOWLIST',
    'GOOGLE_LOGIN_CLIENT_ID',
    'GOOGLE_LOGIN_CLIENT_SECRET',
    'GOOGLE_LOGIN_REDIRECT_BASE',
    'GOOGLE_LOGIN_ALLOWLIST',
    'CLUTCH_SESSION_SECRET',
    'CLUTCH_ACCESS_PASSWORD',
    'CLUTCH_REQUIRE_AUTH',
  ]) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  delete globalThis.__twitchAuthTestEnv;
  const runtimeSymbol = Symbol.for('__cloudflare-context__');
  if (originalRuntimeContext === undefined) delete globalThis[runtimeSymbol];
  else Object.defineProperty(globalThis, runtimeSymbol, originalRuntimeContext);
}

function setHostedEnv() {
  globalThis.__twitchAuthTestEnv = {
    TWITCH_LOGIN_CLIENT_ID: 'twitch-client-id',
    TWITCH_LOGIN_CLIENT_SECRET: 'twitch-client-secret',
    CLUTCH_ACCESS_PASSWORD: 'test-access-password',
    CLUTCH_REQUIRE_AUTH: '1',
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

test('session cookies verify, expire, and reject tampering', async () => {
  const token = await createClutchSession(user, sessionSecret, 1_000_000);
  const opened = await openClutchSession(token, sessionSecret, 1_000_000);
  assert.deepEqual(opened?.user, user);
  assert.equal(await openClutchSession(`${token}x`, sessionSecret, 1_000_000), null);
  assert.equal(await openClutchSession(token, 'other-secret', 1_000_000), null);
  assert.equal(
    await openClutchSession(token, sessionSecret, 1_000_000 + (CLUTCH_SESSION_MAX_AGE_SECONDS + 1) * 1000),
    null,
  );
  assert.equal(normalizeReturnTo('/studio?x=1'), '/studio?x=1');
  assert.equal(normalizeReturnTo('https://evil.example'), '/');
  assert.equal(normalizeReturnTo('//evil.example'), '/');
  assert.equal(normalizeReturnTo('/api/auth/session'), '/');
  assert.equal(normalizeReturnTo('/login?returnTo=/'), '/');
  assert.equal(sessionSecretFrom({ CLUTCH_SESSION_SECRET: ' a ', CLUTCH_ACCESS_PASSWORD: 'b' }), 'a');
  assert.equal(sessionSecretFrom({ CLUTCH_ACCESS_PASSWORD: 'b' }), 'b');
  assert.equal(sessionSecretFrom({}), null);
});

test('Twitch login needs client id, client secret, and a signing secret', () => {
  assert.equal(resolveTwitchLoginSettings({}).enabled, false);
  assert.equal(
    resolveTwitchLoginSettings({
      TWITCH_LOGIN_CLIENT_ID: 'id',
      TWITCH_LOGIN_CLIENT_SECRET: 'secret',
    }).enabled,
    true,
  );
  assert.equal(
    resolveTwitchLoginSettings({
      TWITCH_LOGIN_CLIENT_ID: 'id',
      TWITCH_LOGIN_CLIENT_SECRET: 'secret',
      CLUTCH_SESSION_SECRET: 'session',
    }).sessionSecret,
    'session',
  );
});

test('Twitch login allowlist accepts chosen logins and fails closed when set', () => {
  assert.equal(parseTwitchLoginAllowlist(''), null);
  assert.equal(parseTwitchLoginAllowlist('   '), null);
  assert.equal(parseTwitchLoginAllowlist(undefined), null);
  assert.deepEqual(parseTwitchLoginAllowlist('Alice, @Bob\ncarol'), ['alice', 'bob', 'carol']);
  assert.deepEqual(parseTwitchLoginAllowlist(' , '), []);
  assert.equal(isTwitchLoginAllowed('anyone', undefined), true);
  assert.equal(isTwitchLoginAllowed('anyone', '  '), true);
  assert.equal(isTwitchLoginAllowed('Alice', '@ALICE, bob'), true);
  assert.equal(isTwitchLoginAllowed('@bob', 'alice, BOB'), true);
  assert.equal(isTwitchLoginAllowed('mallory', 'alice, bob'), false);
  assert.equal(isTwitchLoginAllowed('alice', ' , '), false);
});

test('authorize URL and redirect URI use Twitch OAuth endpoints', () => {
  const url = new URL(
    buildTwitchAuthorizeUrl({
      clientId: 'client-id',
      redirectUri: 'https://clutch.example/api/auth/twitch/callback',
      state: 'state-value',
    }),
  );
  assert.equal(url.origin + url.pathname, 'https://id.twitch.tv/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://clutch.example/api/auth/twitch/callback');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'user:read:email user:read:follows');
  assert.equal(url.searchParams.get('state'), 'state-value');
  assert.equal(
    buildTwitchRedirectUri(new URL('https://clutch.example/login'), null),
    'https://clutch.example/api/auth/twitch/callback',
  );
  assert.equal(
    buildTwitchRedirectUri(new URL('https://clutch.example/login'), 'https://host.example/app/'),
    'https://host.example/app/api/auth/twitch/callback',
  );
  assert.throws(() => buildTwitchRedirectUri(new URL('https://clutch.example'), 'not a url'));
});

test('Twitch user parsing keeps safe profile fields only', () => {
  assert.deepEqual(
    parseTwitchLoginUser({
      data: [
        {
          id: '12345',
          login: 'Streamer',
          display_name: 'Streamer Name',
          profile_image_url: 'https://static-cdn.jtvnw.net/avatar.png',
          email: 'private@example.com',
        },
      ],
    }),
    {
      id: '12345',
      login: 'streamer',
      displayName: 'Streamer Name',
      avatarUrl: 'https://static-cdn.jtvnw.net/avatar.png',
    },
  );
  assert.equal(parseTwitchLoginUser({ data: [] }), null);
  assert.equal(
    parseTwitchLoginUser({
      data: [{ id: 'bad id', login: 'ok' }],
    }),
    null,
  );
  assert.equal(
    parseTwitchLoginUser({
      data: [{ id: '1', login: 'ok', profile_image_url: 'javascript:alert(1)' }],
    })?.avatarUrl,
    null,
  );
});

test('Twitch login start, callback, session, and logout work together', async () => {
  setHostedEnv();
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === 'https://id.twitch.tv/oauth2/token') {
      return Response.json({
        access_token: 'twitch-access-token',
        refresh_token: 'twitch-refresh-token',
        expires_in: 3600,
        token_type: 'bearer',
      });
    }
    if (url === 'https://api.twitch.tv/helix/users') {
      return Response.json({
        data: [
          {
            id: user.id,
            login: user.login,
            display_name: user.displayName,
            profile_image_url: user.avatarUrl,
          },
        ],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const startReq = new NextRequest(
    'https://clutch.example/api/auth/twitch/start?returnTo=%2Fstudio%3Fx%3D1',
  );
  const startRes = await startLogin(startReq);
  assert.equal(startRes.status, 302);
  const authorize = new URL(startRes.headers.get('location'));
  assert.equal(authorize.origin + authorize.pathname, 'https://id.twitch.tv/oauth2/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'twitch-client-id');
  assert.equal(
    authorize.searchParams.get('redirect_uri'),
    'https://clutch.example/api/auth/twitch/callback',
  );
  const state = authorize.searchParams.get('state');
  assert.ok(state && state.length >= 20);
  const stateCookie = responseCookie(startRes, TWITCH_OAUTH_COOKIE);
  assert.ok(stateCookie);
  const savedState = await openTwitchOAuthState(stateCookie, 'test-access-password');
  assert.equal(savedState?.state, state);
  assert.equal(savedState?.returnTo, '/studio?x=1');

  const callbackReq = new NextRequest(
    `https://clutch.example/api/auth/twitch/callback?code=oauth-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: `${TWITCH_OAUTH_COOKIE}=${stateCookie}` } },
  );
  const callbackRes = await loginCallback(callbackReq);
  assert.equal(callbackRes.status, 302);
  assert.equal(callbackRes.headers.get('location'), 'https://clutch.example/studio?x=1');
  const sessionCookie = responseCookie(callbackRes, CLUTCH_SESSION_COOKIE);
  assert.ok(sessionCookie);
  const cleared = callbackRes.headers.getSetCookie().find((header) =>
    header.startsWith(`${TWITCH_OAUTH_COOKIE}=`),
  );
  assert.match(cleared ?? '', /Max-Age=0/i);
  const opened = await openClutchSession(sessionCookie, 'test-access-password');
  assert.deepEqual(opened?.user, user);
  assert.deepEqual(opened?.twitchAccess, {
    accessToken: 'twitch-access-token',
    refreshToken: 'twitch-refresh-token',
    scopes: ['user:read:email', 'user:read:follows'],
  });

  const tokenCall = calls.find((call) => call.url === 'https://id.twitch.tv/oauth2/token');
  assert.ok(tokenCall);
  assert.equal(tokenCall.init.method, 'POST');
  const body = new URLSearchParams(tokenCall.init.body);
  assert.equal(body.get('client_id'), 'twitch-client-id');
  assert.equal(body.get('client_secret'), 'twitch-client-secret');
  assert.equal(body.get('code'), 'oauth-code');
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('redirect_uri'), 'https://clutch.example/api/auth/twitch/callback');
  const userCall = calls.find((call) => call.url === 'https://api.twitch.tv/helix/users');
  assert.ok(userCall);
  const userHeaders = new Headers(userCall.init.headers);
  assert.equal(userHeaders.get('authorization'), 'Bearer twitch-access-token');
  assert.equal(userHeaders.get('client-id'), 'twitch-client-id');
  assert.equal(calls.length, 2);

  const sessionReq = new NextRequest('https://clutch.example/api/auth/session', {
    headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${sessionCookie}` },
  });
  const sessionRes = await readSession(sessionReq);
  assert.equal(sessionRes.status, 200);
  assert.deepEqual(await sessionRes.json(), {
    user,
    twitchLoginEnabled: true,
    googleLoginEnabled: false,
  });

  const anonymousRes = await readSession(new NextRequest('https://clutch.example/api/auth/session'));
  assert.deepEqual(await anonymousRes.json(), {
    user: null,
    twitchLoginEnabled: true,
    googleLoginEnabled: false,
  });

  const crossSiteLogout = await logout(
    new NextRequest('https://clutch.example/api/auth/logout', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    }),
  );
  assert.equal(crossSiteLogout.status, 403);

  const logoutRes = await logout(
    new NextRequest('https://clutch.example/api/auth/logout', {
      method: 'POST',
      headers: {
        cookie: `${CLUTCH_SESSION_COOKIE}=${sessionCookie}`,
        'sec-fetch-site': 'same-origin',
      },
    }),
  );
  assert.equal(logoutRes.status, 200);
  assert.equal(responseCookie(logoutRes, CLUTCH_SESSION_COOKIE), '');
  assert.match(logoutRes.headers.getSetCookie().join('\n'), /Max-Age=0/i);
});

test('Twitch callback rejects missing state, bad state, and cancelled consent', async () => {
  setHostedEnv();
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error('Callback should not call Twitch here.');
  };

  const missing = await loginCallback(
    new NextRequest('https://clutch.example/api/auth/twitch/callback?code=x&state=y'),
  );
  assert.equal(missing.status, 302);
  assert.equal(missing.headers.get('location'), 'https://clutch.example/login?error=expired');

  const sealed = await createTwitchOAuthState('good-state', '/', 'test-access-password');
  const badState = await loginCallback(
    new NextRequest('https://clutch.example/api/auth/twitch/callback?code=x&state=wrong', {
      headers: { cookie: `${TWITCH_OAUTH_COOKIE}=${sealed}` },
    }),
  );
  assert.equal(
    badState.headers.get('location'),
    'https://clutch.example/login?error=failed&reason=state_mismatch',
  );

  const cancelled = await loginCallback(
    new NextRequest('https://clutch.example/api/auth/twitch/callback?error=access_denied&state=good-state', {
      headers: { cookie: `${TWITCH_OAUTH_COOKIE}=${sealed}` },
    }),
  );
  assert.equal(cancelled.headers.get('location'), 'https://clutch.example/login?error=cancelled');
  assert.equal(fetches, 0);
});

test('Twitch callback rejects a login that is not on the allowlist', async () => {
  setHostedEnv();
  globalThis.__twitchAuthTestEnv.TWITCH_LOGIN_ALLOWLIST = '@Alice, bob';
  let fetches = 0;
  globalThis.fetch = async (input) => {
    fetches += 1;
    const url = String(input);
    if (url === 'https://id.twitch.tv/oauth2/token') {
      return Response.json({ access_token: 'twitch-access-token', expires_in: 3600 });
    }
    if (url === 'https://api.twitch.tv/helix/users') {
      return Response.json({
        data: [
          {
            id: user.id,
            login: user.login,
            display_name: user.displayName,
            profile_image_url: user.avatarUrl,
          },
        ],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const sealed = await createTwitchOAuthState('allowed-state', '/studio', 'test-access-password');
  const callbackReq = new NextRequest(
    'https://clutch.example/api/auth/twitch/callback?code=oauth-code&state=allowed-state',
    { headers: { cookie: `${TWITCH_OAUTH_COOKIE}=${sealed}` } },
  );
  const denied = await loginCallback(callbackReq);
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), 'https://clutch.example/login?error=not_allowed');
  assert.equal(responseCookie(denied, CLUTCH_SESSION_COOKIE), null);
  assert.equal(fetches, 2);

  globalThis.__twitchAuthTestEnv.TWITCH_LOGIN_ALLOWLIST = '@STREAMER';
  const allowedCookie = await createClutchSession(user, 'test-access-password');
  const sessionReq = new NextRequest('https://clutch.example/api/auth/session', {
    headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${allowedCookie}` },
  });
  assert.equal((await readSession(sessionReq)).status, 200);
  assert.deepEqual((await readSession(sessionReq).then((res) => res.json())).user, user);
});

test('middleware and session route reject a signed-in login removed from the allowlist', async () => {
  setHostedEnv();
  process.env.TWITCH_LOGIN_CLIENT_ID = 'twitch-client-id';
  process.env.TWITCH_LOGIN_CLIENT_SECRET = 'twitch-client-secret';
  process.env.CLUTCH_ACCESS_PASSWORD = 'test-access-password';
  process.env.CLUTCH_REQUIRE_AUTH = '1';
  process.env.TWITCH_LOGIN_ALLOWLIST = 'someone_else';
  delete process.env.CLUTCH_SESSION_SECRET;
  const token = await createClutchSession(user, 'test-access-password');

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

  // Basic Auth must not bypass an active allowlist.
  const basic = `Basic ${Buffer.from('clutch:test-access-password').toString('base64')}`;
  const basicPage = await middleware(
    new NextRequest('https://clutch.example/studio', {
      headers: { authorization: basic },
    }),
  );
  assert.equal(basicPage.status, 302);
  assert.equal(
    basicPage.headers.get('location'),
    'https://clutch.example/login?returnTo=%2Fstudio',
  );

  const api = await middleware(
    new NextRequest('https://clutch.example/api/live/status', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(api.status, 401);

  const sessionRes = await readSession(
    new NextRequest('https://clutch.example/api/auth/session', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  const body = await sessionRes.json();
  assert.equal(body.user, null);
  assert.equal(body.twitchLoginEnabled, true);

  process.env.TWITCH_LOGIN_ALLOWLIST = '@STREAMER';
  const allowedPage = await middleware(
    new NextRequest('https://clutch.example/studio', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${token}` },
    }),
  );
  assert.equal(allowedPage.headers.get('x-middleware-next'), '1');
});

test('middleware sends signed-out pages to Twitch login and accepts a session or Basic Auth', async () => {
  process.env.TWITCH_LOGIN_CLIENT_ID = 'twitch-client-id';
  process.env.TWITCH_LOGIN_CLIENT_SECRET = 'twitch-client-secret';
  process.env.CLUTCH_ACCESS_PASSWORD = 'test-access-password';
  process.env.CLUTCH_REQUIRE_AUTH = '1';
  delete process.env.CLUTCH_SESSION_SECRET;

  const page = await middleware(new NextRequest('https://clutch.example/studio?x=1'));
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), 'https://clutch.example/login?returnTo=%2Fstudio%3Fx%3D1');

  const api = await middleware(new NextRequest('https://clutch.example/api/live/status'));
  assert.equal(api.status, 401);
  assert.equal(await api.json().then((body) => body.error), 'Authentication required.');

  const loginPage = await middleware(new NextRequest('https://clutch.example/login'));
  assert.equal(loginPage.headers.get('x-middleware-next'), '1');

  const sessionEndpoint = await middleware(new NextRequest('https://clutch.example/api/auth/session'));
  assert.equal(sessionEndpoint.headers.get('x-middleware-next'), '1');

  const sessionToken = await createClutchSession(user, 'test-access-password');
  const signedIn = await middleware(
    new NextRequest('https://clutch.example/', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${sessionToken}` },
    }),
  );
  assert.equal(signedIn.headers.get('x-middleware-next'), '1');
  assert.equal(signedIn.headers.get('cache-control'), 'private, no-store');

  const basic = `Basic ${Buffer.from('clutch:test-access-password').toString('base64')}`;
  const basicAllowed = await middleware(
    new NextRequest('https://clutch.example/', { headers: { authorization: basic } }),
  );
  assert.equal(basicAllowed.headers.get('x-middleware-next'), '1');

  const wrongBasic = await middleware(
    new NextRequest('https://clutch.example/', {
      headers: { authorization: `Basic ${Buffer.from('clutch:wrong').toString('base64')}` },
    }),
  );
  assert.equal(wrongBasic.status, 302);
});

test('middleware reads Twitch login settings from the Sites runtime env', async () => {
  delete process.env.TWITCH_LOGIN_CLIENT_ID;
  delete process.env.TWITCH_LOGIN_CLIENT_SECRET;
  delete process.env.CLUTCH_SESSION_SECRET;
  process.env.CLUTCH_ACCESS_PASSWORD = 'stale-build-password';
  process.env.CLUTCH_REQUIRE_AUTH = '1';

  Object.defineProperty(globalThis, Symbol.for('__cloudflare-context__'), {
    configurable: true,
    value: {
      env: {
        TWITCH_LOGIN_CLIENT_ID: 'runtime-client-id',
        TWITCH_LOGIN_CLIENT_SECRET: 'runtime-client-secret',
        CLUTCH_ACCESS_PASSWORD: 'runtime-password',
        CLUTCH_REQUIRE_AUTH: '1',
      },
    },
  });

  const page = await middleware(new NextRequest('https://clutch.example/studio'));
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), 'https://clutch.example/login?returnTo=%2Fstudio');

  const runtimeBasic = `Basic ${Buffer.from('clutch:runtime-password').toString('base64')}`;
  const allowed = await middleware(
    new NextRequest('https://clutch.example/', { headers: { authorization: runtimeBasic } }),
  );
  assert.equal(allowed.headers.get('x-middleware-next'), '1');

  const staleBasic = `Basic ${Buffer.from('clutch:stale-build-password').toString('base64')}`;
  const rejected = await middleware(
    new NextRequest('https://clutch.example/', { headers: { authorization: staleBasic } }),
  );
  assert.equal(rejected.status, 302);
});

test('Twitch login routes prefer Sites runtime settings over process.env', async () => {
  setHostedEnv();
  process.env.TWITCH_LOGIN_CLIENT_ID = 'stale-client-id';
  process.env.TWITCH_LOGIN_CLIENT_SECRET = 'stale-client-secret';
  const res = await startLogin(
    new NextRequest('https://clutch.example/api/auth/twitch/start'),
  );
  assert.equal(res.status, 302);
  const authorize = new URL(res.headers.get('location'));
  assert.equal(authorize.searchParams.get('client_id'), 'twitch-client-id');
  assert.ok(responseCookie(res, TWITCH_OAUTH_COOKIE));
});

test('Twitch login routes fall back to the synchronous Cloudflare runtime env', async () => {
  delete globalThis.__twitchAuthTestEnv;
  delete process.env.TWITCH_LOGIN_CLIENT_ID;
  delete process.env.TWITCH_LOGIN_CLIENT_SECRET;
  delete process.env.CLUTCH_SESSION_SECRET;
  process.env.CLUTCH_ACCESS_PASSWORD = 'stale-build-password';
  Object.defineProperty(globalThis, Symbol.for('__cloudflare-context__'), {
    configurable: true,
    value: {
      env: {
        TWITCH_LOGIN_CLIENT_ID: 'sync-client-id',
        TWITCH_LOGIN_CLIENT_SECRET: 'sync-client-secret',
        CLUTCH_ACCESS_PASSWORD: 'sync-password',
      },
    },
  });
  const res = await startLogin(
    new NextRequest('https://clutch.example/api/auth/twitch/start'),
  );
  assert.equal(res.status, 302);
  const authorize = new URL(res.headers.get('location'));
  assert.equal(authorize.searchParams.get('client_id'), 'sync-client-id');
  assert.ok(responseCookie(res, TWITCH_OAUTH_COOKIE));
});

test('Twitch followed channel parsing keeps safe fields and pages', () => {
  const page = parseTwitchFollowedPage({
    data: [
      {
        broadcaster_id: '1001',
        broadcaster_login: 'Alpha_1',
        broadcaster_name: 'Alpha',
        followed_at: '2026-12-01T00:00:00Z',
      },
      { broadcaster_id: 'bad id', broadcaster_login: 'bad', broadcaster_name: 'Bad' },
      { broadcaster_id: '1002', broadcaster_login: 'beta', broadcaster_name: '' },
    ],
    pagination: { cursor: 'next-page' },
  });
  assert.deepEqual(page, {
    channels: [
      {
        id: '1001',
        login: 'alpha_1',
        displayName: 'Alpha',
        followedAt: '2026-12-01T00:00:00Z',
      },
      { id: '1002', login: 'beta', displayName: 'beta', followedAt: null },
    ],
    cursor: 'next-page',
  });
  assert.throws(
    () => parseTwitchFollowedPage({ data: 'not-a-list' }),
    (error) => error instanceof TwitchFollowsError && error.code === 'follows_response',
  );
});

test('followed channels route lists live and offline channels and refreshes an expired token', async () => {
  setHostedEnv();
  const oldCookie = await createClutchSession(user, 'test-access-password', Date.now(), {
    accessToken: 'expired-token',
    refreshToken: 'old-refresh',
    scopes: ['user:read:email', 'user:read:follows'],
  });
  const followedCalls = [];
  const streamCalls = [];
  let avatarCall = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === 'https://id.twitch.tv/oauth2/token') {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token'), 'old-refresh');
      assert.equal(body.get('client_id'), 'twitch-client-id');
      assert.equal(body.get('client_secret'), 'twitch-client-secret');
      return Response.json({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        scope: ['user:read:email', 'user:read:follows'],
        expires_in: 3600,
      });
    }
    if (url.startsWith('https://api.twitch.tv/helix/users')) {
      const parsedUrl = new URL(url);
      avatarCall = {
        ids: parsedUrl.searchParams.getAll('id'),
        authorization: new Headers(init.headers).get('authorization'),
      };
      return Response.json({
        data: [
          { id: '2001', profile_image_url: 'https://static-cdn.jtvnw.net/alpha.png' },
          { id: '2002', profile_image_url: 'https://static-cdn.jtvnw.net/beta.png' },
        ],
      });
    }
    if (url.startsWith('https://api.twitch.tv/helix/streams/followed')) {
      const parsedUrl = new URL(url);
      const headers = new Headers(init.headers);
      streamCalls.push({
        after: parsedUrl.searchParams.get('after'),
        userId: parsedUrl.searchParams.get('user_id'),
        first: parsedUrl.searchParams.get('first'),
        authorization: headers.get('authorization'),
      });
      if (headers.get('authorization') === 'Bearer expired-token') {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      assert.equal(headers.get('authorization'), 'Bearer new-access');
      assert.equal(headers.get('client-id'), 'twitch-client-id');
      return Response.json({
        data: [
          {
            user_id: '2001',
            user_login: 'alpha',
            user_name: 'Alpha',
            game_id: '509658',
            game_name: 'Just Chatting',
            title: 'Live now',
            viewer_count: 1234,
            started_at: '2026-12-28T20:00:00Z',
            thumbnail_url: 'https://static-cdn.jtvnw.net/live_user_alpha-{width}x{height}.jpg',
          },
        ],
        pagination: {},
      });
    }
    if (url.startsWith('https://api.twitch.tv/helix/channels/followed')) {
      const parsedUrl = new URL(url);
      const headers = new Headers(init.headers);
      followedCalls.push({
        after: parsedUrl.searchParams.get('after'),
        userId: parsedUrl.searchParams.get('user_id'),
        first: parsedUrl.searchParams.get('first'),
        authorization: headers.get('authorization'),
        clientId: headers.get('client-id'),
      });
      if (headers.get('authorization') === 'Bearer expired-token') {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      assert.equal(headers.get('authorization'), 'Bearer new-access');
      assert.equal(headers.get('client-id'), 'twitch-client-id');
      if (parsedUrl.searchParams.get('after') === 'next-page') {
        return Response.json({
          data: [
            {
              broadcaster_id: '2002',
              broadcaster_login: 'beta',
              broadcaster_name: 'Beta',
              followed_at: '2026-12-02T00:00:00Z',
            },
          ],
          pagination: {},
        });
      }
      return Response.json({
        data: [
          {
            broadcaster_id: '2001',
            broadcaster_login: 'alpha',
            broadcaster_name: 'Alpha',
            followed_at: '2026-12-01T00:00:00Z',
          },
        ],
        pagination: { cursor: 'next-page' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const response = await getFollowedChannels(
    new NextRequest('https://clutch.example/api/twitch/followed', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${oldCookie}` },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(body, {
    live: [
      {
        id: '2001',
        login: 'alpha',
        displayName: 'Alpha',
        title: 'Live now',
        gameId: '509658',
        gameName: 'Just Chatting',
        viewerCount: 1234,
        startedAt: '2026-12-28T20:00:00Z',
        thumbnailUrl: 'https://static-cdn.jtvnw.net/live_user_alpha-{width}x{height}.jpg',
        avatarUrl: 'https://static-cdn.jtvnw.net/alpha.png',
      },
    ],
    offline: [
      {
        id: '2002',
        login: 'beta',
        displayName: 'Beta',
        followedAt: '2026-12-02T00:00:00Z',
        avatarUrl: 'https://static-cdn.jtvnw.net/beta.png',
      },
    ],
    total: 2,
  });
  assert.equal(streamCalls.length, 2);
  assert.equal(streamCalls[0].authorization, 'Bearer expired-token');
  assert.equal(streamCalls[1].authorization, 'Bearer new-access');
  assert.equal(followedCalls.length, 3);
  assert.deepEqual(followedCalls[0], {
    after: null,
    userId: '12345',
    first: '100',
    authorization: 'Bearer expired-token',
    clientId: 'twitch-client-id',
  });
  assert.deepEqual(followedCalls[1], {
    after: null,
    userId: '12345',
    first: '100',
    authorization: 'Bearer new-access',
    clientId: 'twitch-client-id',
  });
  assert.equal(followedCalls[2].after, 'next-page');
  assert.equal(followedCalls[2].authorization, 'Bearer new-access');
  assert.deepEqual(avatarCall, {
    ids: ['2001', '2002'],
    authorization: 'Bearer new-access',
  });

  const updatedCookie = responseCookie(response, CLUTCH_SESSION_COOKIE);
  assert.ok(updatedCookie);
  const opened = await openClutchSession(updatedCookie, 'test-access-password');
  assert.deepEqual(opened?.twitchAccess, {
    accessToken: 'new-access',
    refreshToken: 'new-refresh',
    scopes: ['user:read:email', 'user:read:follows'],
  });
});

test('Twitch followed stream parsing sorts by viewers and keeps safe fields', () => {
  const page = parseTwitchFollowedStreamPage({
    data: [
      {
        user_id: '2001',
        user_login: 'alpha',
        user_name: 'Alpha',
        game_id: '1',
        game_name: 'Just Chatting',
        title: '  Chatting  ',
        viewer_count: 10,
        started_at: '2026-12-28T20:00:00Z',
        thumbnail_url: 'https://static-cdn.jtvnw.net/a-{width}x{height}.jpg',
      },
      {
        user_id: '2002',
        user_login: 'beta',
        user_name: 'Beta',
        game_name: 'Chess',
        title: 'Big match',
        viewer_count: '2500',
        thumbnail_url: 'http://not-secure.example/thumb.jpg',
      },
      { user_id: 'bad id', user_login: 'skipped', user_name: 'Skipped' },
    ],
    pagination: { cursor: 'live-next' },
  });
  assert.equal(page.cursor, 'live-next');
  assert.deepEqual(
    page.streams.map((stream) => ({
      id: stream.id,
      login: stream.login,
      viewerCount: stream.viewerCount,
      gameName: stream.gameName,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      startedAt: stream.startedAt,
    })),
    [
      {
        id: '2002',
        login: 'beta',
        viewerCount: 2500,
        gameName: 'Chess',
        title: 'Big match',
        thumbnailUrl: null,
        startedAt: null,
      },
      {
        id: '2001',
        login: 'alpha',
        viewerCount: 10,
        gameName: 'Just Chatting',
        title: 'Chatting',
        thumbnailUrl: 'https://static-cdn.jtvnw.net/a-{width}x{height}.jpg',
        startedAt: '2026-12-28T20:00:00Z',
      },
    ],
  );
  assert.throws(
    () => parseTwitchFollowedStreamPage({ data: null }),
    (error) => error instanceof TwitchFollowsError && error.code === 'follows_response',
  );
});

test('followed channels route asks old Twitch sessions to log in again', async () => {
  setHostedEnv();
  const oldCookie = await createClutchSession(user, 'test-access-password');
  const stale = await getFollowedChannels(
    new NextRequest('https://clutch.example/api/twitch/followed', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${oldCookie}` },
    }),
  );
  assert.equal(stale.status, 401);
  const staleBody = await stale.json();
  assert.equal(staleBody.code, 'reconnect_required');
  assert.match(staleBody.error, /Log in with Twitch again/);

  globalThis.__twitchAuthTestEnv.GOOGLE_LOGIN_CLIENT_ID = 'google-client-id';
  globalThis.__twitchAuthTestEnv.GOOGLE_LOGIN_CLIENT_SECRET = 'google-client-secret';
  const googleUser = { ...user, id: 'google-1', login: 'viewer@example.com', provider: 'google' };
  const googleCookie = await createClutchSession(googleUser, 'test-access-password');
  const google = await getFollowedChannels(
    new NextRequest('https://clutch.example/api/twitch/followed', {
      headers: { cookie: `${CLUTCH_SESSION_COOKIE}=${googleCookie}` },
    }),
  );
  assert.equal(google.status, 403);
  assert.equal((await google.json()).code, 'not_twitch');

  const anonymous = await getFollowedChannels(
    new NextRequest('https://clutch.example/api/twitch/followed'),
  );
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).code, 'login_required');
});

test('middleware keeps Basic Auth challenges when Twitch login is not configured', async () => {
  process.env.CLUTCH_ACCESS_PASSWORD = 'test-access-password';
  process.env.CLUTCH_REQUIRE_AUTH = '1';
  delete process.env.TWITCH_LOGIN_CLIENT_ID;
  delete process.env.TWITCH_LOGIN_CLIENT_SECRET;

  const res = await middleware(new NextRequest('https://clutch.example/'));
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /^Basic /);
});
