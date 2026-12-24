/** Route tests for per-Twitch-user Publish workspaces and the login allowlist. */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeUrl = pathToFileURL(path.join(root, 'lib/server/runtime.ts')).href;
const cloudflareMock = `data:text/javascript,${encodeURIComponent(
  'export async function getCloudflareContext() { return { env: globalThis.__publishUsersTestEnv }; }',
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
const { CLUTCH_SESSION_COOKIE, createClutchSession } = await import('../lib/auth.ts');
const { GET: listAccounts } = await import('../app/api/publish/accounts/route.ts');
const { DELETE: deleteAccount } = await import('../app/api/publish/accounts/route.ts');
const { GET: listHistory } = await import('../app/api/publish/history/route.ts');
const { GET: oauthStart } = await import(
  '../app/api/publish/oauth/[provider]/start/route.ts'
);
const { GET: oauthCallback } = await import(
  '../app/api/publish/oauth/[provider]/callback/route.ts'
);
const {
  PUBLISH_OAUTH_COOKIE,
  createPublishOAuthState,
  openPublishOAuthState,
  sealPublishOAuthState,
} = await import('../lib/server/publish/oauth-state.ts');
const { YOUTUBE_OAUTH_SCOPES } = await import('../lib/server/publish/providers.ts');
const { insertPublishClip, insertPublishHistory } = await import(
  '../lib/server/publish/store.ts'
);
const { publishWorkspaceForGoogleUser, publishWorkspaceForTwitchUser } = await import(
  '../lib/server/publish/workspace.ts'
);
const { createFakeDb, createFakeFiles } = await import('./publish-test-fakes.mjs');

const tokenKey = randomBytes(32).toString('base64');
const sessionSecret = 'test-session-secret';
const originalFetch = globalThis.fetch;

afterEach(() => {
  delete globalThis.__publishUsersTestEnv;
  globalThis.fetch = originalFetch;
});

function setHostedEnv(db, extra = {}) {
  globalThis.__publishUsersTestEnv = {
    DB: db,
    FILES: createFakeFiles(),
    CLUTCH_ACCESS_PASSWORD: 'test-access-password',
    CLUTCH_REQUIRE_AUTH: '1',
    CLUTCH_SESSION_SECRET: sessionSecret,
    PUBLISH_TOKEN_KEY: tokenKey,
    PUBLISH_REDIRECT_BASE: 'https://clutch.example',
    PUBLISH_YOUTUBE_CLIENT_ID: 'test-client-id',
    PUBLISH_YOUTUBE_CLIENT_SECRET: 'test-client-secret',
    TWITCH_LOGIN_CLIENT_ID: 'twitch-client-id',
    TWITCH_LOGIN_CLIENT_SECRET: 'twitch-client-secret',
    GOOGLE_LOGIN_CLIENT_ID: 'google-client-id',
    GOOGLE_LOGIN_CLIENT_SECRET: 'google-client-secret',
    ...extra,
  };
}

const alice = { id: '111', login: 'alice', displayName: 'Alice', avatarUrl: null };
const bob = { id: '222', login: 'bob', displayName: 'Bob', avatarUrl: null };
const mallory = { id: '333', login: 'mallory', displayName: 'Mallory', avatarUrl: null };

async function sessionFor(user) {
  return createClutchSession(user, sessionSecret);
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

function getRequest(url, cookie) {
  return new NextRequest(url, {
    headers: cookie ? { cookie: `${CLUTCH_SESSION_COOKIE}=${cookie}` } : {},
  });
}

function accountCount(db) {
  try {
    return db.all('SELECT * FROM publish_accounts').length;
  } catch {
    return 0;
  }
}

function cookieHeader(...pairs) {
  return pairs
    .filter(([value]) => Boolean(value))
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function stubGoogleFetch() {
  let lastUser = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(init.body);
      lastUser = body.get('code') === 'code-alice' ? 'alice' : 'bob';
      return Response.json({
        access_token: `access-${lastUser}`,
        refresh_token: `refresh-${lastUser}`,
        expires_in: 3600,
        scope: YOUTUBE_OAUTH_SCOPES.join(' '),
        token_type: 'Bearer',
      });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
      const name = lastUser === 'alice' ? 'Alice' : 'Bob';
      return Response.json({
        items: [
          {
            id: `UC_${lastUser}`,
            snippet: {
              title: `${name} Channel`,
              customUrl: `@${lastUser}`,
              thumbnails: { default: { url: `https://example.com/${lastUser}.jpg` } },
            },
          },
        ],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
}

async function connectYouTube(session, code) {
  const startRes = await oauthStart(
    getRequest(
      'https://clutch.example/api/publish/oauth/youtube/start?returnTo=%2Fstudio',
      session,
    ),
    { params: Promise.resolve({ provider: 'youtube' }) },
  );
  assert.equal(startRes.status, 302);
  const sealed = responseCookie(startRes, PUBLISH_OAUTH_COOKIE);
  assert.ok(sealed);
  const openedState = await openPublishOAuthState(sealed, tokenKey);
  assert.match(openedState?.workspaceId ?? '', /^(twitch|google)-/);
  const state = new URL(startRes.headers.get('location')).searchParams.get('state');
  const callbackRes = await oauthCallback(
    new NextRequest(
      `https://clutch.example/api/publish/oauth/youtube/callback?state=${encodeURIComponent(
        state,
      )}&code=${code}`,
      {
        headers: {
          cookie: cookieHeader(
            [CLUTCH_SESSION_COOKIE, session],
            [PUBLISH_OAUTH_COOKIE, sealed],
          ),
        },
      },
    ),
    { params: Promise.resolve({ provider: 'youtube' }) },
  );
  assert.equal(callbackRes.status, 200);
  return { callbackRes, sealed, state };
}

test('Publish OAuth and data routes keep each Twitch user in a separate workspace', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  stubGoogleFetch();
  const aliceSession = await sessionFor(alice);
  const bobSession = await sessionFor(bob);
  assert.equal(publishWorkspaceForTwitchUser(alice.id), 'twitch-111');

  const aliceConnect = await connectYouTube(aliceSession, 'code-alice');
  assert.ok((await aliceConnect.callbackRes.text()).includes('Connected as Alice Channel.'));
  const bobConnect = await connectYouTube(bobSession, 'code-bob');
  assert.ok((await bobConnect.callbackRes.text()).includes('Connected as Bob Channel.'));

  const rows = db.all('SELECT * FROM publish_accounts ORDER BY workspace_id');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].workspace_id, 'twitch-111');
  assert.equal(rows[0].provider_account_id, 'UC_alice');
  assert.equal(rows[1].workspace_id, 'twitch-222');
  assert.equal(rows[1].provider_account_id, 'UC_bob');

  const aliceList = await listAccounts(getRequest('https://clutch.example/api/publish/accounts', aliceSession));
  assert.equal(aliceList.status, 200);
  const aliceAccounts = (await aliceList.json()).accounts;
  assert.deepEqual(aliceAccounts.map((account) => account.displayName), ['Alice Channel']);

  const bobList = await listAccounts(getRequest('https://clutch.example/api/publish/accounts', bobSession));
  const bobAccounts = (await bobList.json()).accounts;
  assert.deepEqual(bobAccounts.map((account) => account.displayName), ['Bob Channel']);

  // Basic Auth alone (no Twitch session) cannot read Publish data when Twitch login is on.
  const basic = `Basic ${Buffer.from('clutch:test-access-password').toString('base64')}`;
  const basicOnly = await listAccounts(
    new NextRequest('https://clutch.example/api/publish/accounts', {
      headers: { authorization: basic },
    }),
  );
  assert.equal(basicOnly.status, 401);
  assert.equal((await basicOnly.json()).error, 'Sign in to use Publish.');

  // History rows stay in the owner's workspace.
  const clipId = '123e4567-e89b-42d3-a456-426614174111';
  await insertPublishClip(db, {
    id: clipId,
    workspaceId: 'twitch-111',
    accountId: aliceAccounts[0].id,
    provider: 'youtube',
    providerAccountId: 'UC_alice',
    title: 'Alice clip',
    fileName: 'alice.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 100,
    durationSeconds: 10,
    aspectRatio: '9:16',
    r2Key: `publish/clips/twitch-111/${clipId}.mp4`,
    createdAt: 1,
  });
  await insertPublishHistory(db, {
    id: '123e4567-e89b-42d3-a456-426614174112',
    workspaceId: 'twitch-111',
    clipId,
    accountId: aliceAccounts[0].id,
    provider: 'youtube',
    providerAccountId: 'UC_alice',
    clipTitle: 'Alice clip',
    fileName: 'alice.mp4',
    accountDisplayName: 'Alice Channel',
    accountHandle: '@alice',
    caption: 'Alice caption',
    description: null,
    privacy: 'public',
    now: 1,
  });

  const aliceHistory = await listHistory(
    getRequest('https://clutch.example/api/publish/history', aliceSession),
  );
  assert.equal(aliceHistory.status, 200);
  assert.deepEqual(
    (await aliceHistory.json()).entries.map((entry) => entry.clipTitle),
    ['Alice clip'],
  );
  const bobHistory = await listHistory(
    getRequest('https://clutch.example/api/publish/history', bobSession),
  );
  assert.equal(bobHistory.status, 200);
  assert.deepEqual((await bobHistory.json()).entries, []);

  // Bob cannot delete Alice's account.
  const bobDelete = await deleteAccount(
    new NextRequest(`https://clutch.example/api/publish/accounts?id=${aliceAccounts[0].id}`, {
      method: 'DELETE',
      headers: {
        cookie: `${CLUTCH_SESSION_COOKIE}=${bobSession}`,
        'sec-fetch-site': 'same-origin',
      },
    }),
  );
  assert.equal(bobDelete.status, 404);
  const rowsAfterBobDelete = db.all('SELECT * FROM publish_accounts WHERE workspace_id = ?', 'twitch-111');
  assert.equal(rowsAfterBobDelete.length, 1);

  const aliceDelete = await deleteAccount(
    new NextRequest(`https://clutch.example/api/publish/accounts?id=${aliceAccounts[0].id}`, {
      method: 'DELETE',
      headers: {
        cookie: `${CLUTCH_SESSION_COOKIE}=${aliceSession}`,
        'sec-fetch-site': 'same-origin',
      },
    }),
  );
  assert.equal(aliceDelete.status, 204);
});

test('Publish OAuth start and callback require a matching Twitch session', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error('Provider fetch should not run.');
  };
  const aliceSession = await sessionFor(alice);
  const bobSession = await sessionFor(bob);

  const signedOutStart = await oauthStart(
    new NextRequest('https://clutch.example/api/publish/oauth/youtube/start'),
    { params: Promise.resolve({ provider: 'youtube' }) },
  );
  assert.equal(signedOutStart.status, 401);

  // A state cookie minted for Alice cannot be completed while signed in as Bob.
  const state = createPublishOAuthState('youtube', '/studio', 'twitch-111');
  const sealed = await sealPublishOAuthState(state, tokenKey);
  const crossUser = await oauthCallback(
    new NextRequest(
      `https://clutch.example/api/publish/oauth/youtube/callback?state=${encodeURIComponent(
        state.state,
      )}&code=code-alice`,
      {
        headers: {
          cookie: cookieHeader(
            [CLUTCH_SESSION_COOKIE, bobSession],
            [PUBLISH_OAUTH_COOKIE, sealed],
          ),
        },
      },
    ),
    { params: Promise.resolve({ provider: 'youtube' }) },
  );
  assert.equal(crossUser.status, 400);
  assert.ok((await crossUser.text()).includes('belongs to another sign-in'));
  assert.equal(fetches, 0);
  assert.equal(accountCount(db), 0);

  const signedOutCallback = await oauthCallback(
    new NextRequest(
      `https://clutch.example/api/publish/oauth/youtube/callback?state=${encodeURIComponent(
        state.state,
      )}&code=code-alice`,
      { headers: { cookie: `${PUBLISH_OAUTH_COOKIE}=${sealed}` } },
    ),
    { params: Promise.resolve({ provider: 'youtube' }) },
  );
  assert.equal(signedOutCallback.status, 401);
  assert.equal(fetches, 0);
  assert.equal(accountCount(db), 0);
});

test('Publish scopes Google login users to their own workspace and allowlist', async () => {
  const db = createFakeDb();
  setHostedEnv(db, {
    GOOGLE_LOGIN_ALLOWLIST: 'Alice@Gmail.com',
    TWITCH_LOGIN_ALLOWLIST: 'alice',
  });
  stubGoogleFetch();
  const googleAlice = {
    id: 'g-9001',
    login: 'alice@gmail.com',
    displayName: 'Alice Google',
    avatarUrl: null,
    provider: 'google',
  };
  const googleMallory = {
    id: 'g-9002',
    login: 'mallory@gmail.com',
    displayName: 'Mallory Google',
    avatarUrl: null,
    provider: 'google',
  };
  const googleAliceSession = await sessionFor(googleAlice);
  const googleMallorySession = await sessionFor(googleMallory);
  const twitchAliceSession = await sessionFor(alice);
  assert.equal(publishWorkspaceForGoogleUser(googleAlice.id), 'google-g-9001');

  const { callbackRes } = await connectYouTube(googleAliceSession, 'code-alice');
  assert.ok((await callbackRes.text()).includes('Connected as Alice Channel.'));
  const rows = db.all('SELECT * FROM publish_accounts');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workspace_id, 'google-g-9001');

  const googleList = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', googleAliceSession),
  );
  assert.equal(googleList.status, 200);
  assert.deepEqual(
    (await googleList.json()).accounts.map((account) => account.displayName),
    ['Alice Channel'],
  );

  const twitchList = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', twitchAliceSession),
  );
  assert.equal(twitchList.status, 200);
  assert.deepEqual((await twitchList.json()).accounts, []);

  const denied = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', googleMallorySession),
  );
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error, 'Sign in to use Publish.');
});

test('Publish denies Google sessions when only the Twitch allowlist is set', async () => {
  const db = createFakeDb();
  setHostedEnv(db, { TWITCH_LOGIN_ALLOWLIST: 'alice' });
  const googleAlice = {
    id: 'g-9001',
    login: 'alice@gmail.com',
    displayName: 'Alice Google',
    avatarUrl: null,
    provider: 'google',
  };
  const googleSession = await sessionFor(googleAlice);
  const twitchSession = await sessionFor(alice);

  const googleDenied = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', googleSession),
  );
  assert.equal(googleDenied.status, 401);
  assert.equal((await googleDenied.json()).error, 'Sign in to use Publish.');

  const twitchAllowed = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', twitchSession),
  );
  assert.equal(twitchAllowed.status, 200);
});

test('TWITCH_LOGIN_ALLOWLIST restricts Publish routes to listed logins', async () => {
  const db = createFakeDb();
  setHostedEnv(db, { TWITCH_LOGIN_ALLOWLIST: '@Alice, BOB' });
  const aliceSession = await sessionFor(alice);
  const bobSession = await sessionFor(bob);
  const mallorySession = await sessionFor(mallory);

  const allowed = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', aliceSession),
  );
  assert.equal(allowed.status, 200);
  const bobAllowed = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', bobSession),
  );
  assert.equal(bobAllowed.status, 200);
  const denied = await listAccounts(
    getRequest('https://clutch.example/api/publish/accounts', mallorySession),
  );
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error, 'Sign in to use Publish.');

  const startDenied = await oauthStart(
    getRequest(
      'https://clutch.example/api/publish/oauth/youtube/start',
      mallorySession,
    ),
    { params: Promise.resolve({ provider: 'youtube' }) },
  );
  assert.equal(startDenied.status, 401);
});
