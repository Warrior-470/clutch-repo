/** Route-level tests for hosted Publish OAuth callback, account list, and clip upload. */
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
  'export async function getCloudflareContext() { return { env: globalThis.__publishTestEnv }; }',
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
const { GET: oauthCallback } = await import(
  '../app/api/publish/oauth/[provider]/callback/route.ts'
);
const { GET: listAccounts } = await import('../app/api/publish/accounts/route.ts');
const { GET: listPrivacyOptions } = await import(
  '../app/api/publish/accounts/[id]/privacy-options/route.ts'
);
const { POST: uploadClip } = await import('../app/api/publish/clips/route.ts');
const { POST: postClipRoute } = await import(
  '../app/api/publish/clips/[id]/post/route.ts'
);
const { POST: recoverClipRoute } = await import(
  '../app/api/publish/clips/[id]/recover/route.ts'
);
const { GET: listRecoverableClips } = await import(
  '../app/api/publish/clips/recoverable/route.ts'
);
const { GET: listHistory } = await import('../app/api/publish/history/route.ts');
const { POST: retryHistoryEntry } = await import(
  '../app/api/publish/history/[id]/retry/route.ts'
);
const { PUBLISH_WORKSPACE_ID, getPublishRuntime } = await import(
  '../lib/server/publish/config.ts'
);
const { postPublishClip } = await import('../lib/server/publish/post.ts');
const { decryptToken, encryptToken } = await import('../lib/server/publish/crypto.ts');
const {
  PUBLISH_OAUTH_COOKIE,
  createPublishOAuthState,
  sealPublishOAuthState,
} = await import('../lib/server/publish/oauth-state.ts');
const { YOUTUBE_OAUTH_SCOPES, PublishUploadError } = await import(
  '../lib/server/publish/providers.ts'
);
const { claimPublishPost, deletePublishAccount, upsertPublishAccount } = await import(
  '../lib/server/publish/store.ts'
);
const {
  PUBLISH_MAX_CLIP_BYTES,
  PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE,
  getPublishPrivacyOptions,
} = await import('../lib/publish.ts');
const { createFakeDb, createFakeFiles } = await import('./publish-test-fakes.mjs');
const {
  makeFragmentedMp4Fixture,
  makeMp4Fixture,
  makeWebmFixture,
} = await import('./publish-media-fixtures.mjs');

const tokenKey = randomBytes(32).toString('base64');
const originalFetch = globalThis.fetch;
const seedAccountId = '123e4567-e89b-42d3-a456-426614174000';

afterEach(() => {
  delete globalThis.__publishTestEnv;
  globalThis.fetch = originalFetch;
});

function publishRequest() {
  return new NextRequest('https://clutch.example/api/publish/accounts');
}

function setHostedEnv(db, files = createFakeFiles()) {
  globalThis.__publishTestEnv = {
    DB: db,
    FILES: files,
    CLUTCH_ACCESS_PASSWORD: 'test-access-password',
    CLUTCH_REQUIRE_AUTH: '1',
    PUBLISH_TOKEN_KEY: tokenKey,
    PUBLISH_REDIRECT_BASE: 'https://clutch.example',
    PUBLISH_YOUTUBE_CLIENT_ID: 'test-client-id',
    PUBLISH_YOUTUBE_CLIENT_SECRET: 'test-client-secret',
    PUBLISH_TIKTOK_CLIENT_KEY: 'tt-client-key',
    PUBLISH_TIKTOK_CLIENT_SECRET: 'tt-client-secret',
    PUBLISH_INSTAGRAM_CLIENT_ID: 'ig-client-id',
    PUBLISH_INSTAGRAM_CLIENT_SECRET: 'ig-client-secret',
    PUBLISH_INSTAGRAM_CONFIG_ID: 'ig-config-id',
    PUBLISH_X_CLIENT_ID: 'x-client-id',
    PUBLISH_X_CLIENT_SECRET: 'x-client-secret',
  };
}

async function silenceErrors(run) {
  const originalError = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = originalError;
  }
}

function stubGoogleFetch({
  scope = YOUTUBE_OAUTH_SCOPES.join(' '),
  refreshToken = '1//refresh-secret',
  channelId = 'UC_test_channel',
} = {}) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({
        access_token: 'ya29.access-secret',
        refresh_token: refreshToken,
        expires_in: 3600,
        scope,
        token_type: 'Bearer',
      });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
      return Response.json({
        items: [
          {
            id: channelId,
            snippet: {
              title: 'Test Channel',
              customUrl: '@testchannel',
              thumbnails: { default: { url: 'https://example.com/avatar.jpg' } },
            },
          },
        ],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  return calls;
}

async function makeCallbackRequest(provider = 'youtube') {
  const oauthState = createPublishOAuthState(provider, '/studio');
  const sealed = await sealPublishOAuthState(oauthState, tokenKey);
  const req = new NextRequest(
    `https://clutch.example/api/publish/oauth/${provider}/callback?state=${encodeURIComponent(
      oauthState.state,
    )}&code=auth-code-123`,
    { headers: { cookie: `${PUBLISH_OAUTH_COOKIE}=${sealed}` } },
  );
  return { req, oauthState };
}

function runCallback(req, provider = 'youtube') {
  return oauthCallback(req, { params: Promise.resolve({ provider }) });
}

test('OAuth callback stores encrypted tokens and closes the popup on success', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  const calls = stubGoogleFetch();
  const { req, oauthState } = await makeCallbackRequest();

  const response = await runCallback(req);
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.ok(html.includes('YouTube is connected.'));
  assert.ok(html.includes('Connected as Test Channel.'));
  assert.match(response.headers.get('set-cookie') ?? '', /clutch_publish_oauth=/);
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/i);
  assert.equal(calls.length, 2);

  const tokenBody = calls[0].init.body;
  assert.equal(tokenBody.get('grant_type'), 'authorization_code');
  assert.equal(tokenBody.get('code'), 'auth-code-123');
  assert.equal(tokenBody.get('code_verifier'), oauthState.verifier);
  assert.equal(
    tokenBody.get('redirect_uri'),
    'https://clutch.example/api/publish/oauth/youtube/callback',
  );
  assert.equal(
    calls[1].url,
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
  );

  const rows = db.all('SELECT * FROM publish_accounts');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.workspace_id, PUBLISH_WORKSPACE_ID);
  assert.equal(row.provider_account_id, 'UC_test_channel');
  assert.equal(row.display_name, 'Test Channel');
  assert.equal(row.handle, '@testchannel');
  assert.match(row.access_token_cipher, /^v1\./);
  assert.match(row.refresh_token_cipher, /^v1\./);
  assert.ok(!row.access_token_cipher.includes('ya29.access-secret'));
  assert.ok(!row.refresh_token_cipher.includes('1//refresh-secret'));
  assert.equal(await decryptToken(row.access_token_cipher, tokenKey), 'ya29.access-secret');
  assert.equal(await decryptToken(row.refresh_token_cipher, tokenKey), '1//refresh-secret');
  assert.ok(row.token_expires_at > Date.now());
});

test('OAuth callback rejects a grant without all YouTube scopes and stores no account', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  const calls = stubGoogleFetch({ scope: YOUTUBE_OAUTH_SCOPES[0] });
  const { req } = await makeCallbackRequest();
  assert.equal((await listAccounts(publishRequest())).status, 200);

  const response = await silenceErrors(() => runCallback(req));
  const html = await response.text();

  assert.equal(response.status, 502);
  assert.ok(html.includes('Allow YouTube upload and channel access to connect.'));
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/i);
  assert.equal(calls.length, 1);
  assert.equal(db.all('SELECT * FROM publish_accounts').length, 0);
});

test('OAuth callback rejects TikTok without granted scopes and stores no account', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  let calls = 0;
  globalThis.fetch = async (input) => {
    calls += 1;
    const url = String(input);
    if (url === 'https://open.tiktokapis.com/v2/oauth/token/') {
      return Response.json({
        access_token: 'tt-access',
        refresh_token: 'tt-refresh',
        expires_in: 7200,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  assert.equal((await listAccounts(publishRequest())).status, 200);
  const { req } = await makeCallbackRequest('tiktok');
  const response = await silenceErrors(() => runCallback(req, 'tiktok'));
  const html = await response.text();

  assert.equal(response.status, 502);
  assert.ok(html.includes('TikTok connection failed'));
  assert.ok(html.includes('Allow TikTok posting access to connect.'));
  assert.equal(calls, 1);
  assert.equal(db.all('SELECT * FROM publish_accounts').length, 0);
});

test('OAuth callback rejects Instagram without all granted permissions and stores no account', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://graph.facebook.com/v27.0/oauth/access_token')) {
      return Response.json({ access_token: 'ig-page-token' });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/me/permissions')) {
      return Response.json({
        data: [
          { permission: 'instagram_basic', status: 'granted' },
          { permission: 'instagram_content_publish', status: 'declined' },
        ],
      });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/me/assigned_instagram_accounts')) {
      return Response.json({
        data: [{ id: '17841400000000000', username: 'iguser' }],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  assert.equal((await listAccounts(publishRequest())).status, 200);
  const { req } = await makeCallbackRequest('instagram');
  const response = await silenceErrors(() => runCallback(req, 'instagram'));
  const html = await response.text();

  assert.equal(response.status, 502);
  assert.ok(html.includes('Instagram connection failed'));
  assert.ok(html.includes('Allow Instagram posting access to connect.'));
  assert.equal(db.all('SELECT * FROM publish_accounts').length, 0);
});

async function seedConnectedAccount(
  db,
  {
    id = seedAccountId,
    provider = 'youtube',
    providerAccountId = 'UC_seed_channel',
    displayName = 'Seed Channel',
    handle = '@seed',
    accessToken = 'ya29.seed-access',
    refreshToken = '1//seed-refresh',
    expiresAt = Date.now() + 3600_000,
    scopes = [...YOUTUBE_OAUTH_SCOPES],
  } = {},
) {
  return upsertPublishAccount(db, {
    id,
    workspaceId: PUBLISH_WORKSPACE_ID,
    provider,
    providerAccountId,
    displayName,
    handle,
    avatarUrl: null,
    accessTokenCipher: await encryptToken(accessToken, tokenKey),
    refreshTokenCipher: refreshToken ? await encryptToken(refreshToken, tokenKey) : null,
    tokenExpiresAt: expiresAt,
    scopes: [...scopes],
    now: Date.now(),
  });
}

const tiktokAccountId = '666e4567-e89b-42d3-a456-426614174000';

async function seedTikTokAccount(db, overrides = {}) {
  return seedConnectedAccount(db, {
    id: tiktokAccountId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
    ...overrides,
  });
}

test('Publish stays off when host Basic Auth is not configured', async () => {
  const db = createFakeDb();
  await seedConnectedAccount(db);
  setHostedEnv(db);
  delete globalThis.__publishTestEnv.CLUTCH_ACCESS_PASSWORD;
  const noPassword = await listAccounts(publishRequest());
  assert.equal(noPassword.status, 503);
  assert.match((await noPassword.json()).error, /needs sign-in/i);

  setHostedEnv(db);
  delete globalThis.__publishTestEnv.CLUTCH_REQUIRE_AUTH;
  const noRequireAuth = await listAccounts(publishRequest());
  assert.equal(noRequireAuth.status, 503);
  assert.match((await noRequireAuth.json()).error, /needs sign-in/i);
});

test('accounts endpoint never returns token ciphertext', async () => {
  const db = createFakeDb();
  await seedConnectedAccount(db);
  setHostedEnv(db);

  const response = await listAccounts(publishRequest());
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes('ya29.seed-access'));
  assert.ok(!text.includes('1//seed-refresh'));
  assert.ok(!text.includes('v1.'));
  const payload = JSON.parse(text);
  assert.equal(payload.accounts.length, 1);
  assert.deepEqual(Object.keys(payload.accounts[0]).sort(), [
    'avatarUrl',
    'connectedAt',
    'displayName',
    'expiresAt',
    'handle',
    'id',
    'provider',
  ]);
});

test('account privacy options endpoint returns TikTok creator-info choices', async () => {
  const db = createFakeDb();
  const accountId = '666e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  setHostedEnv(db);
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
      calls.push({ method: init.method, authorization: new Headers(init.headers).get('authorization') });
      return Response.json({
        data: {
          privacy_level_options: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS'],
          max_video_post_duration_sec: 300,
          comment_disabled: true,
          duet_disabled: true,
          stitch_disabled: false,
        },
        error: { code: 'ok', message: '' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const response = await runPrivacyOptions(accountId);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') ?? '', /no-store/i);
  assert.deepEqual(await response.json(), {
    privacyOptions: [{ value: 'public', label: 'Public' }],
    tiktokLimits: {
      maxVideoPostDurationSec: 300,
      commentDisabled: true,
      duetDisabled: true,
      stitchDisabled: false,
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].authorization, 'Bearer tt-access');
});

test('account privacy options endpoint rejects invalid and missing accounts', async () => {
  const db = createFakeDb();
  setHostedEnv(db);

  const invalid = await runPrivacyOptions('not-an-id');
  assert.equal(invalid.status, 400);
  const missing = await runPrivacyOptions('123e4567-e89b-42d3-a456-426614174999');
  assert.equal(missing.status, 404);
});

test('account privacy options endpoint returns static choices for non-TikTok accounts', async () => {
  const db = createFakeDb();
  await seedConnectedAccount(db);
  setHostedEnv(db);
  globalThis.fetch = async (input) => {
    throw new Error(`Unexpected fetch: ${String(input)}`);
  };

  const response = await runPrivacyOptions(seedAccountId);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') ?? '', /no-store/i);
  assert.deepEqual(await response.json(), {
    privacyOptions: getPublishPrivacyOptions('youtube'),
    tiktokLimits: null,
  });
});

test('account privacy options endpoint returns 502 when TikTok omits the video limit', async () => {
  const db = createFakeDb();
  await seedTikTokAccount(db);
  setHostedEnv(db);
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
      return Response.json({
        data: { privacy_level_options: ['SELF_ONLY'] },
        error: { code: 'ok', message: '' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const response = await runPrivacyOptions(tiktokAccountId);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE });
});

test('account privacy options endpoint maps TikTok creator-info errors to HTTP statuses', async () => {
  const cases = [
    {
      name: 'rejected request',
      creatorResponse: () =>
        Response.json({
          data: null,
          error: { code: 'spam_risk_too_many_posts', message: '' },
        }),
      status: 400,
      message: /did not allow this account to post/i,
    },
    {
      name: 'rejected access token',
      creatorResponse: () => new Response(null, { status: 401 }),
      status: 409,
      message: /did not accept the connection/i,
    },
    {
      name: 'creator info failure',
      creatorResponse: () => new Response(null, { status: 500 }),
      status: 502,
      message: /did not return the account settings/i,
    },
  ];
  for (const testCase of cases) {
    const db = createFakeDb();
    await seedTikTokAccount(db);
    setHostedEnv(db);
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
        return testCase.creatorResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const response = await runPrivacyOptions(tiktokAccountId);
    assert.equal(response.status, testCase.status, testCase.name);
    assert.match((await response.json()).error, testCase.message, testCase.name);
  }
});

test('account privacy options endpoint maps token failures to HTTP statuses', async () => {
  const cases = [
    {
      name: 'expired connection',
      seed: { expiresAt: Date.now() - 60_000, refreshToken: null },
      status: 409,
      message: /connection expired/i,
    },
    {
      name: 'provider not configured',
      seed: { expiresAt: Date.now() - 60_000 },
      env: (env) => {
        delete env.PUBLISH_TIKTOK_CLIENT_KEY;
        delete env.PUBLISH_TIKTOK_CLIENT_SECRET;
      },
      status: 503,
      message: /not set up on this host/i,
    },
    {
      name: 'refresh failure',
      seed: { expiresAt: Date.now() - 60_000 },
      status: 502,
      message: /Could not reach TikTok to refresh/i,
    },
  ];
  for (const testCase of cases) {
    const db = createFakeDb();
    await seedTikTokAccount(db, testCase.seed);
    setHostedEnv(db);
    testCase.env?.(globalThis.__publishTestEnv);
    globalThis.fetch = async (input) => {
      throw new Error(`Offline fetch: ${String(input)}`);
    };

    const response = await runPrivacyOptions(tiktokAccountId);
    assert.equal(response.status, testCase.status, testCase.name);
    assert.match((await response.json()).error, testCase.message, testCase.name);
  }
});

function makeClipBytes(size, fill = 0) {
  void fill;
  return makeMp4Fixture({ size });
}

function makeUploadRequest({
  accountId = seedAccountId,
  body,
  headers = {},
  duration = '12.5',
  aspectRatio = '9:16',
  mimeType = 'video/mp4',
  fileName,
} = {}) {
  const params = new URLSearchParams({
    accountId,
    title: 'My clip',
    fileName: fileName ?? (mimeType === 'video/webm' ? 'clip.webm' : 'clip.mp4'),
  });
  if (duration !== null) params.set('duration', duration);
  if (aspectRatio !== null) params.set('aspectRatio', aspectRatio);
  const init = {
    method: 'POST',
    headers: {
      'content-type': mimeType,
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body,
  };
  if (body instanceof ReadableStream) init.duplex = 'half';
  return new NextRequest(
    `https://clutch.example/api/publish/clips?${params.toString()}`,
    init,
  );
}

test('clip upload stores bytes in R2 and metadata in D1', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);

  const response = await uploadClip(makeUploadRequest({ body: makeClipBytes(1024, 7) }));
  assert.equal(response.status, 201);
  const payload = await response.json();
  const clip = payload.clip;

  assert.match(clip.id, /^[0-9a-f-]{36}$/i);
  assert.equal(clip.accountId, seedAccountId);
  assert.equal(clip.provider, 'youtube');
  assert.equal(clip.title, 'My clip');
  assert.equal(clip.fileName, 'clip.mp4');
  assert.equal(clip.mimeType, 'video/mp4');
  assert.equal(clip.sizeBytes, 1024);
  assert.equal(clip.durationSeconds, 12.5);
  assert.equal(clip.aspectRatio, '9:16');

  const key = `publish/clips/${PUBLISH_WORKSPACE_ID}/${clip.id}.mp4`;
  assert.equal(files.objects.size, 1);
  const stored = files.objects.get(key);
  assert.equal(stored.size, 1024);
  assert.equal(stored.contentType, 'video/mp4');
  const clips = db.all('SELECT * FROM publish_clips');
  assert.equal(clips.length, 1);
  assert.equal(clips[0].r2_key, key);
  assert.equal(clips[0].size_bytes, 1024);
});

test('clip upload rejects bytes that do not match the declared video type', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);

  const response = await uploadClip(
    makeUploadRequest({ body: new TextEncoder().encode('<html>not a video</html>') }),
  );
  assert.equal(response.status, 415);
  assert.match((await response.json()).error, /MP4 or WebM/);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload rejects an empty chunked body as empty', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = new ReadableStream({
    start(controller) {
      controller.close();
    },
  });

  const response = await uploadClip(makeUploadRequest({ body }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /empty/i);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload requires a valid duration and clip shape', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeClipBytes(1024, 3);

  for (const [options, pattern] of [
    [{ duration: null }, /duration/i],
    [{ duration: '4' }, /duration/i],
    [{ duration: '125' }, /duration/i],
    [{ aspectRatio: null }, /shape/i],
    [{ aspectRatio: '2:1' }, /shape/i],
  ]) {
    const response = await uploadClip(makeUploadRequest({ body, ...options }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, pattern);
  }
  assert.equal(files.putCalls, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload rejects a clip whose real duration does not match the declared duration', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeMp4Fixture({ duration: 12.5, width: 1080, height: 1920 });

  const response = await uploadClip(makeUploadRequest({ body, duration: '30' }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /duration does not match/i);
  assert.equal(files.putCalls, 1);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload rejects a clip whose real shape does not match the declared shape', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeMp4Fixture({ duration: 12.5, width: 1920, height: 1080 });

  const response = await uploadClip(
    makeUploadRequest({ body, duration: '12.5', aspectRatio: '9:16' }),
  );
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /shape does not match/i);
  assert.equal(files.putCalls, 1);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload rejects a WebM clip whose real metadata does not match', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeWebmFixture({ duration: 12.5, width: 1080, height: 1920 });

  const durationResponse = await uploadClip(
    makeUploadRequest({ body, duration: '25', mimeType: 'video/webm' }),
  );
  assert.equal(durationResponse.status, 400);
  assert.match((await durationResponse.json()).error, /duration does not match/i);

  const shapeResponse = await uploadClip(
    makeUploadRequest({ body, duration: '12.5', aspectRatio: '1:1', mimeType: 'video/webm' }),
  );
  assert.equal(shapeResponse.status, 400);
  assert.match((await shapeResponse.json()).error, /shape does not match/i);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload accepts a fragmented MP4 and stores its measured duration', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeFragmentedMp4Fixture({ duration: 12.5, width: 1080, height: 1920 });

  const response = await uploadClip(makeUploadRequest({ body, duration: '12.7' }));
  assert.equal(response.status, 201);
  const clip = (await response.json()).clip;
  assert.equal(clip.durationSeconds, 12.5);
  assert.equal(clip.aspectRatio, '9:16');
});

test('clip upload reads fragmented MP4 duration from trex and trun defaults', async () => {
  for (const options of [
    { durationSource: 'trex' },
    { durationSource: 'trun' },
    { durationSource: 'trun', staleInitDuration: true },
  ]) {
    const db = createFakeDb();
    const files = createFakeFiles();
    await seedConnectedAccount(db);
    setHostedEnv(db, files);
    const body = makeFragmentedMp4Fixture({
      duration: 12.5,
      width: 1080,
      height: 1920,
      ...options,
    });

    const response = await uploadClip(makeUploadRequest({ body, duration: '12.5' }));
    assert.equal(response.status, 201);
    const clip = (await response.json()).clip;
    assert.equal(clip.durationSeconds, 12.5);
    assert.equal(clip.aspectRatio, '9:16');
  }
});

test('clip upload stores measured WebM metadata instead of the client values', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeWebmFixture({ duration: 12.5, width: 1080, height: 1350 });

  const response = await uploadClip(
    makeUploadRequest({ body, duration: '12.8', aspectRatio: '4:5', mimeType: 'video/webm' }),
  );
  assert.equal(response.status, 201);
  const clip = (await response.json()).clip;
  assert.equal(clip.mimeType, 'video/webm');
  assert.equal(clip.durationSeconds, 12.5);
  assert.equal(clip.aspectRatio, '4:5');
  assert.equal(files.objects.size, 1);
  const stored = files.objects.get(`publish/clips/${PUBLISH_WORKSPACE_ID}/${clip.id}.webm`);
  assert.equal(stored.contentType, 'video/webm');
});

test('clip upload rejects WebM for Instagram before storing bytes', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const instagramId = '777e4567-e89b-42d3-a456-426614174123';
  await seedConnectedAccount(db, {
    id: instagramId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-access',
    refreshToken: null,
    expiresAt: null,
    scopes: ['instagram_basic', 'instagram_content_publish'],
  });
  setHostedEnv(db, files);
  const body = makeWebmFixture({ duration: 12.5, width: 1080, height: 1920 });

  const response = await uploadClip(
    makeUploadRequest({
      accountId: instagramId,
      body,
      duration: '12.5',
      mimeType: 'video/webm',
    }),
  );
  assert.equal(response.status, 415);
  assert.match((await response.json()).error, /MP4/);
  assert.equal(files.putCalls, 0);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload measures a WebM duration from frames when Info has no duration', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = makeWebmFixture({
    duration: 12.5,
    width: 1080,
    height: 1920,
    includeDuration: false,
  });

  const response = await uploadClip(
    makeUploadRequest({ body, duration: '12.5', mimeType: 'video/webm' }),
  );
  assert.equal(response.status, 201);
  const clip = (await response.json()).clip;
  assert.equal(clip.durationSeconds, 12.5);
  assert.equal(clip.aspectRatio, '9:16');
});

test('clip upload rejects a video file whose metadata cannot be read', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body = new Uint8Array(256);
  body.set([0x66, 0x74, 0x79, 0x70], 4);

  const response = await uploadClip(makeUploadRequest({ body }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /could not read the clip duration and shape/i);
  assert.equal(files.putCalls, 1);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload rejects video containers with no media payload', async () => {
  const cases = [
    {
      label: 'progressive MP4 without mdat',
      body: makeMp4Fixture({ duration: 12.5, width: 1080, height: 1920, includeMdat: false }),
      mimeType: 'video/mp4',
      duration: '12.5',
    },
    {
      label: 'fragmented MP4 without mdat',
      body: makeFragmentedMp4Fixture({
        duration: 12.5,
        width: 1080,
        height: 1920,
        includeMdat: false,
      }),
      mimeType: 'video/mp4',
      duration: '12.5',
    },
    {
      label: 'WebM with duration but no cluster',
      body: makeWebmFixture({
        duration: 12.5,
        width: 1080,
        height: 1920,
        includeCluster: false,
      }),
      mimeType: 'video/webm',
      duration: '12.5',
    },
    {
      label: 'WebM with only an audio block before tracks',
      body: makeWebmFixture({
        duration: 12.5,
        width: 1080,
        height: 1920,
        leadingAudioCluster: true,
      }),
      mimeType: 'video/webm',
      duration: '12.5',
    },
  ];

  for (const testCase of cases) {
    const db = createFakeDb();
    const files = createFakeFiles();
    await seedConnectedAccount(db);
    setHostedEnv(db, files);
    const response = await uploadClip(
      makeUploadRequest({
        body: testCase.body,
        mimeType: testCase.mimeType,
        duration: testCase.duration,
      }),
    );
    assert.equal(response.status, 400, testCase.label);
    assert.match((await response.json()).error, /could not read the clip duration and shape/i);
    assert.equal(files.objects.size, 0, testCase.label);
    assert.equal(db.all('SELECT * FROM publish_clips').length, 0, testCase.label);
  }
});

test('clip upload deletes the R2 object when the D1 insert fails', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  db.exec(`CREATE TRIGGER fail_clip_insert BEFORE INSERT ON publish_clips
    BEGIN SELECT RAISE(ABORT, 'D1 insert failed'); END;`);
  setHostedEnv(db, files);

  const response = await silenceErrors(() =>
    uploadClip(makeUploadRequest({ body: makeClipBytes(512, 3) })),
  );
  assert.equal(response.status, 500);
  const payload = await response.json();
  assert.equal(payload.error, 'The clip could not be saved. Try again.');

  assert.equal(files.putCalls, 1);
  assert.equal(files.objects.size, 0);
  assert.equal(files.deletedKeys.length, 1);
  assert.match(files.deletedKeys[0], /^publish\/clips\/default\/[0-9a-f-]{36}\.mp4$/);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload rejects a declared size over the limit before touching R2', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);

  const response = await uploadClip(
    makeUploadRequest({
      body: new Uint8Array(16),
      headers: { 'content-length': String(PUBLISH_MAX_CLIP_BYTES + 1) },
    }),
  );
  assert.equal(response.status, 413);
  const payload = await response.json();
  assert.match(payload.error, /larger than 95 MB/);
  assert.equal(files.putCalls, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

test('clip upload stops a streamed body that crosses the size limit', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);

  const chunk = makeClipBytes(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent > PUBLISH_MAX_CLIP_BYTES) {
        controller.close();
        return;
      }
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });

  const response = await uploadClip(makeUploadRequest({ body }));
  assert.equal(response.status, 413);
  const payload = await response.json();
  assert.match(payload.error, /larger than 95 MB/);
  assert.equal(files.putCalls, 1);
  assert.equal(files.objects.size, 0);
  assert.equal(db.all('SELECT * FROM publish_clips').length, 0);
});

async function uploadTestClip(db, files, payload) {
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const body =
    payload instanceof Uint8Array
      ? makeClipBytes(payload.byteLength, payload[0] ?? 0)
      : payload;
  const response = await uploadClip(makeUploadRequest({ body }));
  assert.equal(response.status, 201);
  return (await response.json()).clip;
}

function makePostRequest(clipId, accountId, details) {
  const query = accountId ? `?accountId=${encodeURIComponent(accountId)}` : '';
  return new NextRequest(`https://clutch.example/api/publish/clips/${clipId}/post${query}`, {
    method: 'POST',
    headers: {
      'sec-fetch-site': 'same-origin',
      ...(details ? { 'content-type': 'application/json' } : {}),
    },
    body: details ? JSON.stringify(details) : undefined,
  });
}

function runPost(clipId, accountId, details) {
  return postClipRoute(makePostRequest(clipId, accountId, details), {
    params: Promise.resolve({ id: clipId }),
  });
}

function runPrivacyOptions(accountId) {
  return listPrivacyOptions(
    new NextRequest(
      `https://clutch.example/api/publish/accounts/${accountId}/privacy-options`,
    ),
    { params: Promise.resolve({ id: accountId }) },
  );
}

async function expectProcessingTimeout(clipId, accountId) {
  const runtime = await getPublishRuntime();
  await assert.rejects(
    () =>
      postPublishClip({
        db: runtime.db,
        files: runtime.files,
        runtime,
        workspaceId: PUBLISH_WORKSPACE_ID,
        clipId,
        accountId,
        sleep: async () => {},
      }),
    (error) => error instanceof PublishUploadError && /still processing/i.test(error.message),
  );
}

function runRetryHistory(id) {
  const req = new NextRequest(`https://clutch.example/api/publish/history/${id}/retry`, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  return retryHistoryEntry(req, { params: Promise.resolve({ id }) });
}

function runRecover(clipId, videoIdOrOptions) {
  const options =
    typeof videoIdOrOptions === 'string'
      ? { videoId: videoIdOrOptions }
      : (videoIdOrOptions ?? {});
  const params = new URLSearchParams();
  for (const key of ['videoId', 'accountId', 'postUrl', 'action']) {
    const value = options[key];
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  if (options.confirmRelease === true) params.set('confirmRelease', '1');
  const query = params.toString();
  const req = new NextRequest(
    `https://clutch.example/api/publish/clips/${clipId}/recover${query ? `?${query}` : ''}`,
    { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } },
  );
  return recoverClipRoute(req, { params: Promise.resolve({ id: clipId }) });
}

async function readStreamBytes(stream) {
  if (!stream) return new Uint8Array(0);
  if (typeof stream.getReader !== 'function') return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const YOUTUBE_SESSION_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const YOUTUBE_UPLOAD_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=test-session';

function stubYouTubePostFetch({
  sessionStatuses = [200],
  uploadStatuses = [201],
  videoId = 'YT_VIDEO_1',
  refreshedToken = 'ya29.refreshed',
  onUploadStart = null,
  uploadGate = null,
  lookupChannelId = 'UC_seed_channel',
  playlistItems = [],
  videoDetails = {},
} = {}) {
  const tokenCalls = [];
  const sessions = [];
  const uploads = [];
  const lookupCalls = [];
  let sessionIndex = 0;
  let uploadIndex = 0;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);

    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels?part=contentDetails')) {
      lookupCalls.push({ url, authorization: headers.get('authorization') });
      return Response.json({
        items: [
          {
            id: lookupChannelId,
            contentDetails: { relatedPlaylists: { uploads: 'UU_seed_channel' } },
          },
        ],
      });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/playlistItems')) {
      lookupCalls.push({ url, authorization: headers.get('authorization') });
      return Response.json({
        items: playlistItems.map((item) => ({
          snippet: { title: item.title, publishedAt: item.publishedAt },
          contentDetails: { videoId: item.videoId },
        })),
      });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/videos')) {
      lookupCalls.push({ url, authorization: headers.get('authorization') });
      const id = new URL(url).searchParams.get('id') ?? '';
      const detail = videoDetails[id];
      return Response.json({
        items: detail
          ? [
              {
                id,
                snippet: {
                  channelId: detail.channelId ?? lookupChannelId,
                  title: detail.title ?? 'My clip',
                  publishedAt: detail.publishedAt ?? new Date().toISOString(),
                },
              },
            ]
          : [],
      });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      tokenCalls.push(new URLSearchParams(String(init.body)));
      return Response.json({
        access_token: refreshedToken,
        refresh_token: '1//refresh-rotated',
        expires_in: 3600,
        scope: YOUTUBE_OAUTH_SCOPES.join(' '),
      });
    }
    if (url === YOUTUBE_SESSION_URL && method === 'POST') {
      const status = sessionStatuses[Math.min(sessionIndex, sessionStatuses.length - 1)];
      sessionIndex += 1;
      sessions.push({
        status,
        authorization: headers.get('authorization'),
        contentType: headers.get('content-type'),
        uploadContentType: headers.get('x-upload-content-type'),
        uploadContentLength: headers.get('x-upload-content-length'),
        body: JSON.parse(String(init.body)),
      });
      if (status === 401) {
        return Response.json({ error: { code: 401 } }, { status: 401 });
      }
      return new Response(null, { status, headers: { location: YOUTUBE_UPLOAD_URL } });
    }
    if (url === YOUTUBE_UPLOAD_URL && method === 'PUT') {
      const status = uploadStatuses[Math.min(uploadIndex, uploadStatuses.length - 1)];
      uploadIndex += 1;
      const bytes = await readStreamBytes(init.body);
      uploads.push({
        status,
        authorization: headers.get('authorization'),
        contentType: headers.get('content-type'),
        contentLength: headers.get('content-length'),
        bytes,
      });
      if (onUploadStart) onUploadStart();
      if (uploadGate) await uploadGate;
      if (status === 401) {
        return Response.json({ error: { code: 401 } }, { status: 401 });
      }
      if (status < 200 || status >= 300) {
        return Response.json({ error: { code: status } }, { status });
      }
      return Response.json({ id: videoId, kind: 'youtube#video' }, { status });
    }
    throw new Error(`Unexpected fetch: ${url} ${method}`);
  };

  return { tokenCalls, sessions, uploads, lookupCalls };
}

test('posting an uploaded clip sends it to YouTube and stores the post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const payload = new Uint8Array(1024).fill(7);
  const clip = await uploadTestClip(db, files, payload);
  const google = stubYouTubePostFetch({ videoId: 'YT_VIDEO_1' });

  const response = await runPost(clip.id);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.post.clipId, clip.id);
  assert.equal(body.post.provider, 'youtube');
  assert.equal(body.post.videoId, 'YT_VIDEO_1');
  assert.equal(body.post.videoUrl, 'https://www.youtube.com/watch?v=YT_VIDEO_1');
  assert.ok(body.post.postedAt > 0);

  assert.equal(google.tokenCalls.length, 0);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.sessions[0].authorization, 'Bearer ya29.seed-access');
  assert.equal(google.sessions[0].uploadContentType, 'video/mp4');
  assert.equal(google.sessions[0].uploadContentLength, '1024');
  assert.deepEqual(google.sessions[0].body, {
    snippet: { title: 'My clip', categoryId: '22' },
    status: { privacyStatus: 'private', selfDeclaredMadeForKids: false },
  });
  assert.equal(google.uploads.length, 1);
  assert.equal(google.uploads[0].authorization, 'Bearer ya29.seed-access');
  assert.equal(google.uploads[0].contentType, 'video/mp4');
  assert.equal(google.uploads[0].contentLength, '1024');
  assert.equal(google.uploads[0].bytes.byteLength, 1024);
  assert.deepEqual(google.uploads[0].bytes, makeClipBytes(1024, 7));

  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].clip_id, clip.id);
  assert.equal(posts[0].account_id, seedAccountId);
  assert.equal(posts[0].provider_video_id, 'YT_VIDEO_1');

  const again = await runPost(clip.id);
  assert.equal(again.status, 409);
  assert.equal(
    (await again.json()).error,
    'This clip is already posted or is being posted to YouTube.',
  );
  assert.equal(google.sessions.length, 1);
});

test('YouTube post details set title, description, and privacy and stay in history', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(1024).fill(7));
  const google = stubYouTubePostFetch({ videoId: 'YT_DETAIL_1' });

  const response = await runPost(clip.id, undefined, {
    caption: 'Launch clip',
    description: 'Line one.\n\nLine two.',
    privacy: 'unlisted',
  });
  assert.equal(response.status, 201);
  assert.deepEqual(google.sessions[0].body, {
    snippet: {
      title: 'Launch clip',
      categoryId: '22',
      description: 'Line one.\n\nLine two.',
    },
    status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false },
  });

  const listed = await listHistory(publishRequest());
  assert.equal(listed.status, 200);
  const entries = (await listed.json()).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].clipTitle, 'My clip');
  assert.equal(entries[0].caption, 'Launch clip');
  assert.equal(entries[0].description, 'Line one.\n\nLine two.');
  assert.equal(entries[0].privacy, 'unlisted');
});

test('post route rejects an unsupported privacy setting before claiming the clip', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const google = stubYouTubePostFetch();

  const response = await runPost(clip.id, undefined, { privacy: 'friends' });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /post text and privacy setting/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
  assert.equal(db.all('SELECT * FROM publish_history').length, 0);
});

test('a YouTube 401 refreshes the token once and retries the upload once', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(512).fill(4));
  const google = stubYouTubePostFetch({
    uploadStatuses: [401, 201],
    videoId: 'YT_AFTER_REFRESH',
    refreshedToken: 'ya29.refreshed',
  });

  const response = await runPost(clip.id);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.post.videoId, 'YT_AFTER_REFRESH');

  assert.equal(google.tokenCalls.length, 1);
  assert.equal(google.tokenCalls[0].get('grant_type'), 'refresh_token');
  assert.equal(google.tokenCalls[0].get('refresh_token'), '1//seed-refresh');
  assert.equal(google.tokenCalls[0].get('client_id'), 'test-client-id');
  assert.equal(google.tokenCalls[0].get('client_secret'), 'test-client-secret');
  assert.equal(google.sessions.length, 2);
  assert.equal(google.sessions[0].authorization, 'Bearer ya29.seed-access');
  assert.equal(google.sessions[1].authorization, 'Bearer ya29.refreshed');
  assert.equal(google.uploads.length, 2);
  assert.equal(google.uploads[0].authorization, 'Bearer ya29.seed-access');
  assert.equal(google.uploads[0].bytes.byteLength, 512);
  assert.equal(google.uploads[1].authorization, 'Bearer ya29.refreshed');
  assert.equal(google.uploads[1].bytes.byteLength, 512);
  assert.deepEqual(google.uploads[1].bytes, makeClipBytes(512, 4));

  const account = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.equal(await decryptToken(account.access_token_cipher, tokenKey), 'ya29.refreshed');
  assert.equal(await decryptToken(account.refresh_token_cipher, tokenKey), '1//refresh-rotated');
  assert.equal(db.all('SELECT * FROM publish_posts').length, 1);
});

test('a second YouTube 401 after refresh stops and stores no post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const google = stubYouTubePostFetch({ sessionStatuses: [401, 401] });

  const response = await silenceErrors(() => runPost(clip.id));
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.match(body.error, /did not accept the connection/i);
  assert.equal(google.tokenCalls.length, 1);
  assert.equal(google.sessions.length, 2);
  assert.equal(google.uploads.length, 0);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
});

test('concurrent posting of the same clip uploads only once', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(5));
  let releaseUpload;
  let uploadStartedResolve;
  const uploadGate = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  const uploadStarted = new Promise((resolve) => {
    uploadStartedResolve = resolve;
  });
  const google = stubYouTubePostFetch({
    videoId: 'YT_ONCE',
    onUploadStart: uploadStartedResolve,
    uploadGate,
  });

  const firstPromise = runPost(clip.id);
  await uploadStarted;
  const second = await runPost(clip.id);
  assert.equal(second.status, 409);
  assert.match((await second.json()).error, /already posted or is being posted/i);

  releaseUpload();
  const first = await firstPromise;
  assert.equal(first.status, 201);
  assert.equal((await first.json()).post.videoId, 'YT_ONCE');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider_video_id, 'YT_ONCE');
});

test('concurrent claims for one platform account allow only one claim', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(3));
  const now = Date.now();
  const results = await Promise.all([
    claimPublishPost(db, {
      id: 'claim-a',
      workspaceId: PUBLISH_WORKSPACE_ID,
      clipId: clip.id,
      accountId: 'account-a',
      provider: 'youtube',
      providerAccountId: 'UC_seed_channel',
      now,
    }),
    claimPublishPost(db, {
      id: 'claim-b',
      workspaceId: PUBLISH_WORKSPACE_ID,
      clipId: clip.id,
      accountId: 'account-b',
      provider: 'youtube',
      providerAccountId: 'UC_seed_channel',
      now,
    }),
  ]);

  assert.equal(results.filter(Boolean).length, 1);
  const winnerIndex = results.findIndex(Boolean);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].id, winnerIndex === 0 ? 'claim-a' : 'claim-b');
  assert.equal(posts[0].account_id, winnerIndex === 0 ? 'account-a' : 'account-b');
  assert.equal(posts[0].provider_account_id, 'UC_seed_channel');
  assert.equal(posts[0].upload_state, 'claimed');
});

test('a failed upload releases the post claim so the clip can be retried', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(1));
  stubYouTubePostFetch({ sessionStatuses: [500] });

  const failed = await runPost(clip.id);
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /did not start the upload/i);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);

  const google = stubYouTubePostFetch({ videoId: 'YT_RETRY' });
  const retried = await runPost(clip.id);
  assert.equal(retried.status, 201);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
  assert.equal(db.all('SELECT * FROM publish_posts')[0].provider_video_id, 'YT_RETRY');
});

test('a YouTube upload network failure keeps the claim and blocks a duplicate post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  let uploads = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    if (url === YOUTUBE_SESSION_URL && method === 'POST') {
      return new Response(null, { status: 200, headers: { location: YOUTUBE_UPLOAD_URL } });
    }
    if (url === YOUTUBE_UPLOAD_URL && method === 'PUT') {
      uploads += 1;
      await readStreamBytes(init.body);
      throw new TypeError('fetch failed');
    }
    throw new Error(`Unexpected fetch: ${url} ${method}`);
  };

  const failed = await runPost(clip.id);
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /check youtube/i);
  assert.equal(uploads, 1);
  let posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
  assert.equal(posts[0].provider_video_id, '');
  const history = db.all('SELECT * FROM publish_history');
  assert.equal(history.length, 1);
  assert.equal(history[0].upload_state, 'uploading');
  assert.match(history[0].error, /check youtube/i);

  const google = stubYouTubePostFetch({ videoId: 'YT_DUPLICATE' });
  const retry = await runPost(clip.id);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  assert.equal(uploads, 1);
  posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
});

test('a late TikTok 401 refreshes the token, keeps the claim, and does not upload again', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '666e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  setHostedEnv(db, files);
  let initCalls = 0;
  let uploadCalls = 0;
  let statusCalls = 0;
  const tokenCalls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/' && method === 'POST') {
      return Response.json({
        data: {
          privacy_level_options: ['SELF_ONLY'],
          max_video_post_duration_sec: 300,
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/' && method === 'POST') {
      initCalls += 1;
      return Response.json({
        data: {
          publish_id: 'tt_late_401',
          upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url.startsWith('https://open-upload.tiktokapis.com/video/') && method === 'PUT') {
      uploadCalls += 1;
      return new Response(null, { status: 201 });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/' && method === 'POST') {
      statusCalls += 1;
      return Response.json({ error: { code: 'access_token_invalid' } }, { status: 401 });
    }
    if (url === 'https://open.tiktokapis.com/v2/oauth/token/' && method === 'POST') {
      tokenCalls.push(new URLSearchParams(String(init.body)));
      return Response.json({
        access_token: 'tt-refreshed',
        refresh_token: 'tt-refresh-new',
        expires_in: 7200,
        scope: 'user.info.basic,user.info.profile,video.publish',
      });
    }
    throw new Error(`Unexpected fetch: ${url} ${method}`);
  };

  const failed = await runPost(clip.id, accountId);
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /did not accept the connection/i);
  assert.equal(initCalls, 1);
  assert.equal(uploadCalls, 1);
  assert.equal(statusCalls, 1);
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].get('grant_type'), 'refresh_token');
  assert.equal(tokenCalls[0].get('refresh_token'), 'tt-refresh');

  const row = db.get('SELECT * FROM publish_accounts WHERE id = ?', accountId);
  assert.equal(await decryptToken(row.access_token_cipher, tokenKey), 'tt-refreshed');
  assert.equal(await decryptToken(row.refresh_token_cipher, tokenKey), 'tt-refresh-new');
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
  assert.equal(posts[0].provider_video_id, '');
  const history = db.all('SELECT * FROM publish_history');
  assert.equal(history.length, 1);
  assert.equal(history[0].upload_state, 'uploading');
  assert.match(history[0].error, /did not accept the connection/i);
});

test('posting a clip whose hosted file is missing releases the post claim', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(64).fill(1));
  files.objects.delete(`publish/clips/${PUBLISH_WORKSPACE_ID}/${clip.id}.mp4`);
  const google = stubYouTubePostFetch();

  const response = await runPost(clip.id);
  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /no longer available/i);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 0);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
});

test('posting uses the reconnected account after the original is removed', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(1024).fill(9));
  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);

  await seedConnectedAccount(db, {
    id: '222e4567-e89b-42d3-a456-426614174000',
    providerAccountId: 'UC_other_channel',
    accessToken: 'ya29.other-channel',
    refreshToken: '1//other-refresh',
  });

  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  const callbackResponse = await runCallback(req);
  assert.equal(callbackResponse.status, 200);

  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);
  const newAccountId = String(reconnected.id);

  const google = stubYouTubePostFetch({ videoId: 'YT_RECONNECTED' });
  const response = await runPost(clip.id);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.post.videoId, 'YT_RECONNECTED');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.sessions[0].authorization, 'Bearer ya29.access-secret');
  assert.equal(google.uploads.length, 1);
  assert.equal(google.uploads[0].authorization, 'Bearer ya29.access-secret');
  assert.equal(google.uploads[0].bytes.byteLength, 1024);

  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].account_id, newAccountId);
  assert.equal(posts[0].provider_video_id, 'YT_RECONNECTED');
});

test('a failed post record save blocks retries even after the claim expires', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const google = stubYouTubePostFetch({ videoId: 'YT_SAVE_FAILED' });

  const first = await silenceErrors(() => runPost(clip.id));
  assert.equal(first.status, 502);
  assert.match((await first.json()).error, /could not save the post record/i);
  assert.equal(google.tokenCalls.length, 0);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
  let posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider_video_id, '');
  assert.equal(posts[0].upload_state, 'uploading');

  const retry = await runPost(clip.id);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);

  db.exec('DROP TRIGGER fail_post_save');
  db.exec("UPDATE publish_posts SET posted_at = posted_at - 20 * 60 * 1000");
  const staleRetry = await runPost(clip.id);
  assert.equal(staleRetry.status, 409);
  assert.match((await staleRetry.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
  posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider_video_id, '');
});

test('legacy clips get the channel ID when their account is removed', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(512).fill(8));
  db.exec('UPDATE publish_clips SET provider_account_id = NULL');

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  const storedClip = db.get(
    'SELECT provider_account_id FROM publish_clips WHERE id = ?',
    clip.id,
  );
  assert.equal(storedClip.provider_account_id, 'UC_seed_channel');

  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);

  const google = stubYouTubePostFetch({ videoId: 'YT_LEGACY_BACKFILL' });
  const response = await runPost(clip.id);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).post.videoId, 'YT_LEGACY_BACKFILL');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
});

test('legacy clips without a channel ID do not post to a different connected channel', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(512).fill(3));
  db.exec('UPDATE publish_clips SET provider_account_id = NULL');
  db.exec(`DELETE FROM publish_accounts WHERE id = '${seedAccountId}'`);

  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_other_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);

  const google = stubYouTubePostFetch({ videoId: 'YT_WRONG_CHANNEL' });
  const response = await runPost(clip.id);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /not found/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
});

test('a stale claim that never started an upload can be taken over', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(2));
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, 'youtube', '', 'claimed', ?)`,
    )
    .bind(
      'old-claim',
      PUBLISH_WORKSPACE_ID,
      clip.id,
      seedAccountId,
      Date.now() - 20 * 60 * 1000,
    )
    .run();
  const google = stubYouTubePostFetch({ videoId: 'YT_TAKEN_OVER' });

  const response = await runPost(clip.id);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).post.videoId, 'YT_TAKEN_OVER');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider_video_id, 'YT_TAKEN_OVER');
  assert.equal(posts[0].upload_state, 'posted');
  assert.notEqual(posts[0].id, 'old-claim');
});

test('old post rows gain platform account IDs from the account or clip record', async () => {
  const db = createFakeDb();
  db.exec(`CREATE TABLE publish_accounts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_account_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    handle TEXT,
    avatar_url TEXT,
    access_token_cipher TEXT NOT NULL,
    refresh_token_cipher TEXT,
    token_expires_at INTEGER,
    scopes TEXT,
    connected_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE publish_clips (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_account_id TEXT,
    title TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_seconds REAL,
    aspect_ratio TEXT,
    r2_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE publish_posts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    clip_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_video_id TEXT NOT NULL,
    posted_at INTEGER NOT NULL
  )`);
  await db
    .prepare(
      `INSERT INTO publish_accounts (
        id, workspace_id, provider, provider_account_id, display_name,
        access_token_cipher, connected_at, updated_at
      ) VALUES (?, ?, 'youtube', 'UC_old_account', 'Old Channel', ?, 1, 1)`,
    )
    .bind('old-account', PUBLISH_WORKSPACE_ID, await encryptToken('old-access', tokenKey))
    .run();
  await db
    .prepare(
      `INSERT INTO publish_clips (
        id, workspace_id, account_id, provider, provider_account_id, title, file_name,
        mime_type, size_bytes, r2_key, created_at
      ) VALUES (?, ?, ?, 'youtube', ?, 'Old clip', 'clip.mp4', 'video/mp4', 10, 'key', 1)`,
    )
    .bind('old-clip-account', PUBLISH_WORKSPACE_ID, 'old-account', null)
    .run();
  await db
    .prepare(
      `INSERT INTO publish_clips (
        id, workspace_id, account_id, provider, provider_account_id, title, file_name,
        mime_type, size_bytes, r2_key, created_at
      ) VALUES (?, ?, 'old-removed-account', 'youtube', ?, 'Old clip 2', 'clip.mp4', 'video/mp4', 10, 'key', 1)`,
    )
    .bind('old-clip-removed', PUBLISH_WORKSPACE_ID, 'UC_old_clip')
    .run();
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id, posted_at
      ) VALUES (?, ?, ?, ?, 'youtube', 'old-video', 1)`,
    )
    .bind('old-post-account', PUBLISH_WORKSPACE_ID, 'old-clip-account', 'old-account')
    .run();
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id, posted_at
      ) VALUES (?, ?, ?, ?, 'youtube', 'old-video-2', 2)`,
    )
    .bind('old-post-removed', PUBLISH_WORKSPACE_ID, 'old-clip-removed', 'old-removed-account')
    .run();

  setHostedEnv(db);
  assert.equal((await listAccounts(publishRequest())).status, 200);

  const posts = db.all(
    'SELECT id, provider_account_id, upload_state FROM publish_posts ORDER BY id',
  );
  assert.deepEqual(
    posts.map((row) => [row.id, row.provider_account_id, row.upload_state]),
    [
      ['old-post-account', 'UC_old_account', 'uploading'],
      ['old-post-removed', 'UC_old_clip', 'uploading'],
    ],
  );
});

test('old publish tables gain the new columns with safe defaults', async () => {
  const db = createFakeDb();
  db.exec(`CREATE TABLE publish_clips (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    title TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_seconds REAL,
    aspect_ratio TEXT,
    r2_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE publish_posts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    clip_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_video_id TEXT NOT NULL,
    posted_at INTEGER NOT NULL
  )`);
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id, posted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind('old-post', PUBLISH_WORKSPACE_ID, 'old-clip', 'old-account', 'youtube', '', 1)
    .run();

  setHostedEnv(db);
  assert.equal((await listAccounts(publishRequest())).status, 200);

  const clipColumns = db.all('PRAGMA table_info(publish_clips)').map((row) => row.name);
  const postColumns = db.all('PRAGMA table_info(publish_posts)').map((row) => row.name);
  assert.ok(clipColumns.includes('provider_account_id'));
  assert.ok(postColumns.includes('upload_state'));
  const oldPost = db.get('SELECT upload_state FROM publish_posts WHERE id = ?', 'old-post');
  assert.equal(oldPost.upload_state, 'uploading');
});

test('old publish history tables gain post detail columns', async () => {
  const db = createFakeDb();
  db.exec(`CREATE TABLE publish_history (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    clip_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_account_id TEXT,
    clip_title TEXT NOT NULL,
    file_name TEXT NOT NULL,
    account_display_name TEXT NOT NULL,
    account_handle TEXT,
    upload_state TEXT NOT NULL,
    post_url TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    posted_at INTEGER
  )`);
  await db
    .prepare(
      `INSERT INTO publish_history (
        id, workspace_id, clip_id, account_id, provider, provider_account_id,
        clip_title, file_name, account_display_name, account_handle, upload_state,
        post_url, error, created_at, updated_at, posted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      'old-history',
      PUBLISH_WORKSPACE_ID,
      'old-clip-history',
      'old-account-history',
      'youtube',
      'UC_old_history',
      'Old clip',
      'old.mp4',
      'Old channel',
      '@old',
      'posted',
      'https://www.youtube.com/watch?v=old',
      null,
      1,
      1,
      1,
    )
    .run();

  setHostedEnv(db);
  const listed = await listHistory(publishRequest());
  assert.equal(listed.status, 200);
  const entries = (await listed.json()).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].caption, null);
  assert.equal(entries[0].description, null);
  assert.equal(entries[0].privacy, null);
  const columns = db.all('PRAGMA table_info(publish_history)').map((row) => row.name);
  assert.ok(columns.includes('caption'));
  assert.ok(columns.includes('description'));
  assert.ok(columns.includes('privacy'));
});

test('a failed post record save can be recovered with the uploaded video ID', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const google = stubYouTubePostFetch({
    videoId: 'dQw4w9WgXcQ',
    videoDetails: {
      dQw4w9WgXcQ: { channelId: 'UC_seed_channel', title: 'My clip' },
    },
  });

  const failed = await silenceErrors(() => runPost(clip.id));
  assert.equal(failed.status, 502);
  const failureBody = await failed.json();
  assert.equal(failureBody.videoId, 'dQw4w9WgXcQ');
  assert.equal(failureBody.videoUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);

  db.exec('DROP TRIGGER fail_post_save');
  const recovered = await runRecover(clip.id, 'dQw4w9WgXcQ');
  assert.equal(recovered.status, 200);
  const recoveredBody = await recovered.json();
  assert.equal(recoveredBody.post.videoId, 'dQw4w9WgXcQ');
  assert.equal(recoveredBody.post.videoUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);

  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider_video_id, 'dQw4w9WgXcQ');
  assert.equal(posts[0].upload_state, 'posted');

  const again = await runPost(clip.id);
  assert.equal(again.status, 409);
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);

  const recoverAgain = await runRecover(clip.id, 'dQw4w9WgXcQ');
  assert.equal(recoverAgain.status, 409);
  assert.match((await recoverAgain.json()).error, /waiting to be recovered/i);
});

test('YouTube recovery uses the reconnected account after the original is removed', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const initial = stubYouTubePostFetch({ videoId: 'dQw4w9WgXcQ' });

  const failed = await silenceErrors(() => runPost(clip.id));
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).accountId, seedAccountId);
  assert.equal(initial.sessions.length, 1);
  assert.equal(initial.uploads.length, 1);
  db.exec('DROP TRIGGER fail_post_save');

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);

  const google = stubYouTubePostFetch({
    videoDetails: {
      dQw4w9WgXcQ: { channelId: 'UC_seed_channel', title: 'My clip' },
    },
  });
  const recovered = await runRecover(clip.id, {
    videoId: 'dQw4w9WgXcQ',
    accountId: seedAccountId,
  });
  assert.equal(recovered.status, 200);
  const body = await recovered.json();
  assert.equal(body.post.videoId, 'dQw4w9WgXcQ');
  assert.equal(body.post.accountId, seedAccountId);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  assert.ok(google.lookupCalls.length >= 1);
  assert.equal(google.lookupCalls[0].authorization, 'Bearer ya29.access-secret');
});

test('a reconnected account cannot upload a duplicate after a recovered post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const first = stubYouTubePostFetch({
    videoId: 'dQw4w9WgXcQ',
    videoDetails: {
      dQw4w9WgXcQ: { channelId: 'UC_seed_channel', title: 'My clip' },
    },
  });

  const failed = await silenceErrors(() => runPost(clip.id));
  assert.equal(failed.status, 502);
  assert.equal(first.uploads.length, 1);
  db.exec('DROP TRIGGER fail_post_save');

  const recovered = await runRecover(clip.id, 'dQw4w9WgXcQ');
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).post.accountId, seedAccountId);

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);

  const google = stubYouTubePostFetch({ videoId: 'YT_DUPLICATE' });
  const response = await runPost(clip.id, String(reconnected.id));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  assert.equal(first.uploads.length, 1);

  const posts = db.all(
    'SELECT account_id, provider_account_id, provider_video_id, upload_state FROM publish_posts',
  );
  assert.equal(posts.length, 1);
  assert.equal(posts[0].account_id, seedAccountId);
  assert.equal(posts[0].provider_account_id, 'UC_seed_channel');
  assert.equal(posts[0].provider_video_id, 'dQw4w9WgXcQ');
  assert.equal(posts[0].upload_state, 'posted');
});

test('a fresh claim under a removed account blocks a post from the reconnected account', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_account_id,
        provider_video_id, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, 'youtube', 'UC_seed_channel', '', 'claimed', ?)`,
    )
    .bind('fresh-claim', PUBLISH_WORKSPACE_ID, clip.id, seedAccountId, Date.now())
    .run();

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);

  const google = stubYouTubePostFetch({ videoId: 'YT_DUPLICATE' });
  const response = await runPost(clip.id, String(reconnected.id));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].id, 'fresh-claim');
  assert.equal(posts[0].account_id, seedAccountId);
  assert.equal(posts[0].upload_state, 'claimed');
  assert.equal(posts[0].provider_video_id, '');
});

test('a stale claim under a removed account does not block the reconnected account', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_account_id,
        provider_video_id, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, 'youtube', 'UC_seed_channel', '', 'claimed', ?)`,
    )
    .bind(
      'stale-claim',
      PUBLISH_WORKSPACE_ID,
      clip.id,
      seedAccountId,
      Date.now() - 20 * 60 * 1000,
    )
    .run();

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);

  const google = stubYouTubePostFetch({ videoId: 'YT_AFTER_STALE' });
  const response = await runPost(clip.id, String(reconnected.id));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.post.videoId, 'YT_AFTER_STALE');
  assert.equal(body.post.accountId, String(reconnected.id));
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);

  const posts = db.all('SELECT * FROM publish_posts ORDER BY upload_state, posted_at');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].id, 'stale-claim');
  assert.equal(posts[0].account_id, seedAccountId);
  assert.equal(posts[0].upload_state, 'claimed');
  assert.equal(posts[0].provider_video_id, '');
  assert.equal(posts[1].account_id, String(reconnected.id));
  assert.equal(posts[1].upload_state, 'posted');
  assert.equal(posts[1].provider_video_id, 'YT_AFTER_STALE');
});

test('account removal saves the platform ID on old post rows and blocks a duplicate', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  const first = stubYouTubePostFetch({ videoId: 'YT_OLD_ROW' });
  const posted = await runPost(clip.id);
  assert.equal(posted.status, 201);
  assert.equal(first.uploads.length, 1);
  db.exec('UPDATE publish_posts SET provider_account_id = NULL');

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  const oldPost = db.get('SELECT provider_account_id FROM publish_posts');
  assert.equal(oldPost.provider_account_id, 'UC_seed_channel');

  setHostedEnv(db, files);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);

  const google = stubYouTubePostFetch({ videoId: 'YT_DUPLICATE' });
  const response = await runPost(clip.id, String(reconnected.id));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 1);
});

test('a cross-posted YouTube post blocks a duplicate after reconnect', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const tiktokId = '333e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: tiktokId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const uploaded = await uploadClip(
    makeUploadRequest({ accountId: tiktokId, body: makeClipBytes(256, 6) }),
  );
  assert.equal(uploaded.status, 201);
  const clip = (await uploaded.json()).clip;
  assert.equal(clip.provider, 'tiktok');

  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const first = stubYouTubePostFetch({
    videoId: 'dQw4w9WgXcQ',
    videoDetails: {
      dQw4w9WgXcQ: { channelId: 'UC_seed_channel', title: 'My clip' },
    },
  });
  const failed = await silenceErrors(() => runPost(clip.id, seedAccountId));
  assert.equal(failed.status, 502);
  const failedBody = await failed.json();
  assert.equal(failedBody.videoId, 'dQw4w9WgXcQ');
  assert.equal(failedBody.accountId, seedAccountId);
  assert.equal(first.uploads.length, 1);
  db.exec('DROP TRIGGER fail_post_save');

  const recovered = await runRecover(clip.id, 'dQw4w9WgXcQ');
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).post.accountId, seedAccountId);
  const recoveredPost = db.get('SELECT * FROM publish_posts');
  assert.equal(recoveredPost.provider, 'youtube');
  assert.equal(recoveredPost.provider_account_id, 'UC_seed_channel');
  assert.equal(recoveredPost.upload_state, 'posted');

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  stubGoogleFetch({ channelId: 'UC_seed_channel' });
  const { req } = await makeCallbackRequest();
  assert.equal((await runCallback(req)).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    'UC_seed_channel',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, seedAccountId);

  const google = stubYouTubePostFetch({ videoId: 'YT_DUPLICATE' });
  const response = await runPost(clip.id, String(reconnected.id));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already posted or is being posted/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  assert.equal(first.uploads.length, 1);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].account_id, seedAccountId);
  assert.equal(posts[0].provider_video_id, 'dQw4w9WgXcQ');
  assert.equal(posts[0].provider_account_id, 'UC_seed_channel');
});

test('a reconnected Instagram account blocks a duplicate after link recovery', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const oldAccountId = '777e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: oldAccountId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: [
      'instagram_basic',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement',
    ],
  });
  setHostedEnv(db, files);
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_account_id,
        provider_video_id, provider_post_url, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, 'instagram', '17841400000000000', '', NULL, 'uploading', ?)`,
    )
    .bind('ig-old-claim', PUBLISH_WORKSPACE_ID, clip.id, oldAccountId, Date.now())
    .run();

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, oldAccountId), true);
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://graph.facebook.com/v27.0/oauth/access_token')) {
      return Response.json({ access_token: 'ig-page-token' });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/me/permissions')) {
      return Response.json({
        data: [
          { permission: 'instagram_basic', status: 'granted' },
          { permission: 'instagram_content_publish', status: 'granted' },
          { permission: 'pages_show_list', status: 'granted' },
          { permission: 'pages_read_engagement', status: 'granted' },
          { permission: 'public_profile', status: 'granted' },
        ],
      });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/me/assigned_instagram_accounts')) {
      return Response.json({
        data: [{ id: '17841400000000000', username: 'iguser' }],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const { req } = await makeCallbackRequest('instagram');
  assert.equal((await runCallback(req, 'instagram')).status, 200);
  const reconnected = db.get(
    'SELECT * FROM publish_accounts WHERE provider_account_id = ?',
    '17841400000000000',
  );
  assert.ok(reconnected);
  assert.notEqual(reconnected.id, oldAccountId);

  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    throw new Error('Recovery and duplicate checks must not call a provider.');
  };
  const recovered = await runRecover(clip.id, {
    accountId: oldAccountId,
    postUrl: 'https://www.instagram.com/reel/NEWREEL123/?igsh=abc',
  });
  assert.equal(recovered.status, 200);
  const post = (await recovered.json()).post;
  assert.equal(post.provider, 'instagram');
  assert.equal(post.accountId, oldAccountId);
  assert.equal(post.videoId, 'NEWREEL123');
  assert.equal(post.videoUrl, 'https://www.instagram.com/reel/NEWREEL123/');

  const response = await runPost(clip.id, String(reconnected.id));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already posted or is being posted/i);
  assert.equal(providerCalls, 0);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].id, 'ig-old-claim');
  assert.equal(posts[0].account_id, oldAccountId);
  assert.equal(posts[0].provider, 'instagram');
  assert.equal(posts[0].provider_account_id, '17841400000000000');
  assert.equal(posts[0].provider_video_id, 'NEWREEL123');
  assert.equal(posts[0].provider_post_url, 'https://www.instagram.com/reel/NEWREEL123/');
  assert.equal(posts[0].upload_state, 'posted');
});

test('recovery rejects an invalid video ID or a clip with no stuck post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(3));

  const badId = await runRecover(clip.id, 'bad-id');
  assert.equal(badId.status, 400);

  const missing = await runRecover(clip.id, 'dQw4w9WgXcQ');
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /waiting to be recovered/i);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
});

test('YouTube recovery matches the cleaned post title, not the clip title', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const uploadedAt = new Date().toISOString();
  const google = stubYouTubePostFetch({
    videoId: 'dQw4w9WgXcQ',
    videoDetails: {
      dQw4w9WgXcQ: {
        channelId: 'UC_seed_channel',
        title: 'Custom post title',
        publishedAt: uploadedAt,
      },
    },
    playlistItems: [
      { videoId: 'dQw4w9WgXcQ', title: 'Custom post title', publishedAt: uploadedAt },
    ],
  });

  const failed = await silenceErrors(() =>
    runPost(clip.id, undefined, { caption: 'Custom post title' }),
  );
  assert.equal(failed.status, 502);
  assert.equal(google.sessions[0].body.snippet.title, 'Custom post title');
  db.exec('DROP TRIGGER fail_post_save');

  const recovered = await runRecover(clip.id);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).post.videoId, 'dQw4w9WgXcQ');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
});

test('a stuck post is recovered without a video ID after the save response is lost', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const uploadedAt = new Date().toISOString();
  const google = stubYouTubePostFetch({
    videoId: 'dQw4w9WgXcQ',
    videoDetails: {
      dQw4w9WgXcQ: { channelId: 'UC_seed_channel', title: 'My clip', publishedAt: uploadedAt },
    },
    playlistItems: [
      { videoId: 'dQw4w9WgXcQ', title: 'My clip', publishedAt: uploadedAt },
    ],
  });

  const failed = await silenceErrors(() => runPost(clip.id));
  assert.equal(failed.status, 502);
  db.exec('DROP TRIGGER fail_post_save');

  const listed = await listRecoverableClips(publishRequest());
  assert.equal(listed.status, 200);
  const listedClips = (await listed.json()).clips;
  assert.equal(listedClips.length, 1);
  assert.equal(listedClips[0].id, clip.id);
  assert.equal(listedClips[0].fileName, 'clip.mp4');

  const recovered = await runRecover(clip.id);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).post.videoId, 'dQw4w9WgXcQ');
  assert.equal(google.sessions.length, 1);
  assert.equal(google.uploads.length, 1);
  assert.ok(google.lookupCalls.length >= 2);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts[0].provider_video_id, 'dQw4w9WgXcQ');
  assert.equal(posts[0].upload_state, 'posted');

  const listedAgain = await listRecoverableClips(publishRequest());
  assert.equal((await listedAgain.json()).clips.length, 0);
});

test('recovery rejects a video that belongs to a different channel', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(6));
  db.exec(`CREATE TRIGGER fail_post_save BEFORE UPDATE OF provider_video_id ON publish_posts
    BEGIN SELECT RAISE(ABORT, 'D1 update failed'); END;`);
  const first = stubYouTubePostFetch({ videoId: 'dQw4w9WgXcQ' });

  const failed = await silenceErrors(() => runPost(clip.id));
  assert.equal(failed.status, 502);
  assert.equal(first.sessions.length, 1);
  assert.equal(first.uploads.length, 1);
  db.exec('DROP TRIGGER fail_post_save');

  const google = stubYouTubePostFetch({
    videoDetails: {
      dQw4w9WgXcQ: { channelId: 'UC_other_channel', title: 'My clip' },
    },
  });
  const response = await runRecover(clip.id, 'dQw4w9WgXcQ');
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /does not belong/i);
  assert.equal(google.sessions.length, 0);
  assert.equal(google.uploads.length, 0);
  const posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider_video_id, '');
  assert.equal(posts[0].upload_state, 'uploading');
});

function stubCrossPostFetch() {
  const tiktok = { initBody: null, uploads: [] };
  const instagram = { containerBody: null, uploadBytes: null, publishBody: null };
  const x = { initBody: null, appendSegments: [], tweetBody: null };
  let instagramContainerId = 'ig_container_1';

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();

    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/' && method === 'POST') {
      return Response.json({
        data: {
          privacy_level_options: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'],
          comment_disabled: false,
          duet_disabled: false,
          stitch_disabled: false,
          max_video_post_duration_sec: 300,
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/' && method === 'POST') {
      tiktok.initBody = JSON.parse(String(init.body));
      return Response.json({
        data: {
          publish_id: 'tt_publish_1',
          upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url.startsWith('https://open-upload.tiktokapis.com/video/') && method === 'PUT') {
      tiktok.uploads.push({
        range: init.headers['Content-Range'],
        contentType: init.headers['Content-Type'],
        bytes: init.body.byteLength,
      });
      return new Response(null, { status: 201 });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/' && method === 'POST') {
      return Response.json({
        data: {
          status: 'PUBLISH_COMPLETE',
          publicaly_available_post_id: ['7150000000000000001'],
        },
      });
    }
    if (
      url === 'https://graph.facebook.com/v27.0/17841400000000000/media' &&
      method === 'POST'
    ) {
      instagram.containerBody = JSON.parse(String(init.body));
      return Response.json({
        id: instagramContainerId,
        uri: `https://rupload.facebook.com/ig-api-upload/v27.0/${instagramContainerId}`,
      });
    }
    if (url.startsWith('https://rupload.facebook.com/ig-api-upload/v27.0/') && method === 'POST') {
      const bytes = await readStreamBytes(init.body);
      instagram.uploadBytes = bytes.byteLength;
      return Response.json({ success: true, message: 'Upload successful.' });
    }
    if (url.includes('?fields=status_code') && method === 'GET') {
      return Response.json({ status_code: 'FINISHED' });
    }
    if (
      url === 'https://graph.facebook.com/v27.0/17841400000000000/media_publish' &&
      method === 'POST'
    ) {
      instagram.publishBody = JSON.parse(String(init.body));
      return Response.json({ id: 'ig_media_1' });
    }
    if (url.includes('/ig_media_1?fields=permalink') && method === 'GET') {
      return Response.json({ permalink: 'https://www.instagram.com/reel/ABC123/' });
    }
    if (url === 'https://api.x.com/2/media/upload/initialize' && method === 'POST') {
      x.initBody = JSON.parse(String(init.body));
      return Response.json({ data: { id: 'x_media_1', media_key: '3_x_media_1' } });
    }
    if (url === 'https://api.x.com/2/media/upload/x_media_1/append' && method === 'POST') {
      const form = init.body;
      const media = form.get('media');
      const bytes = media instanceof Blob ? new Uint8Array(await media.arrayBuffer()) : new Uint8Array();
      x.appendSegments.push({ index: form.get('segment_index'), bytes: bytes.byteLength });
      return Response.json({ data: {} });
    }
    if (url === 'https://api.x.com/2/media/upload/x_media_1/finalize' && method === 'POST') {
      return Response.json({ data: { id: 'x_media_1', processing_info: { state: 'succeeded' } } });
    }
    if (url === 'https://api.x.com/2/tweets' && method === 'POST') {
      x.tweetBody = JSON.parse(String(init.body));
      return Response.json({ data: { id: 'x_tweet_1', text: x.tweetBody.text } });
    }
    throw new Error(`Unexpected fetch: ${url} ${method}`);
  };
  return { tiktok, instagram, x };
}

test('cross-posting posts one uploaded clip to TikTok, Instagram, and X accounts', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const payload = new Uint8Array(1024).fill(5);
  const clip = await uploadTestClip(db, files, payload);
  const tiktokId = '333e4567-e89b-42d3-a456-426614174000';
  const instagramId = '444e4567-e89b-42d3-a456-426614174000';
  const xId = '555e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: tiktokId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  await seedConnectedAccount(db, {
    id: instagramId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: [
      'instagram_basic',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement',
    ],
  });
  await seedConnectedAccount(db, {
    id: xId,
    provider: 'x',
    providerAccountId: 'x_user_1',
    displayName: 'X User',
    handle: '@xuser',
    accessToken: 'x-access',
    refreshToken: 'x-refresh',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'],
  });
  setHostedEnv(db, files);
  const cross = stubCrossPostFetch();

  const tiktok = await runPost(clip.id, tiktokId);
  assert.equal(tiktok.status, 201);
  const tiktokPost = (await tiktok.json()).post;
  assert.equal(tiktokPost.provider, 'tiktok');
  assert.equal(tiktokPost.accountId, tiktokId);
  assert.equal(tiktokPost.videoId, '7150000000000000001');
  assert.equal(
    tiktokPost.videoUrl,
    'https://www.tiktok.com/@creator/video/7150000000000000001',
  );

  const instagram = await runPost(clip.id, instagramId);
  assert.equal(instagram.status, 201);
  const instagramPost = (await instagram.json()).post;
  assert.equal(instagramPost.provider, 'instagram');
  assert.equal(instagramPost.videoId, 'ig_media_1');
  assert.equal(instagramPost.videoUrl, 'https://www.instagram.com/reel/ABC123/');

  const x = await runPost(clip.id, xId);
  assert.equal(x.status, 201);
  const xPost = (await x.json()).post;
  assert.equal(xPost.provider, 'x');
  assert.equal(xPost.videoId, 'x_tweet_1');
  assert.equal(xPost.videoUrl, 'https://x.com/i/web/status/x_tweet_1');

  const posts = db.all('SELECT * FROM publish_posts ORDER BY provider');
  assert.equal(posts.length, 3);
  assert.deepEqual(
    posts.map((row) => [row.provider, row.account_id, row.upload_state]),
    [
      ['instagram', instagramId, 'posted'],
      ['tiktok', tiktokId, 'posted'],
      ['x', xId, 'posted'],
    ],
  );
  assert.equal(cross.tiktok.initBody.post_info.privacy_level, 'SELF_ONLY');
  assert.equal(cross.tiktok.initBody.post_info.title, 'My clip');
  assert.equal(cross.tiktok.initBody.source_info.video_size, 1024);
  assert.equal(cross.tiktok.uploads.length, 1);
  assert.equal(cross.tiktok.uploads[0].bytes, 1024);
  assert.equal(cross.tiktok.uploads[0].range, 'bytes 0-1023/1024');
  assert.equal(cross.instagram.containerBody.media_type, 'REELS');
  assert.equal(cross.instagram.containerBody.upload_type, 'resumable');
  assert.equal(cross.instagram.containerBody.caption, 'My clip');
  assert.equal(cross.instagram.uploadBytes, 1024);
  assert.equal(cross.instagram.publishBody.creation_id, 'ig_container_1');
  assert.equal(cross.x.initBody.media_type, 'video/mp4');
  assert.equal(cross.x.initBody.total_bytes, 1024);
  assert.equal(cross.x.appendSegments.length, 1);
  assert.equal(cross.x.appendSegments[0].bytes, 1024);
  assert.deepEqual(cross.x.tweetBody.media.media_ids, ['x_media_1']);

  const again = await runPost(clip.id, xId);
  assert.equal(again.status, 409);
  assert.equal(cross.x.tweetBody.media.media_ids.length, 1);

  const customClip = await uploadTestClip(db, files, new Uint8Array(512).fill(6));
  const customCross = stubCrossPostFetch();
  const customTikTok = await runPost(customClip.id, tiktokId, {
    caption: 'TikTok public caption',
    privacy: 'public',
  });
  assert.equal(customTikTok.status, 201);
  const customInstagram = await runPost(customClip.id, instagramId, {
    caption: 'Instagram caption',
  });
  assert.equal(customInstagram.status, 201);
  const customX = await runPost(customClip.id, xId, { caption: 'X post text' });
  assert.equal(customX.status, 201);

  assert.equal(customCross.tiktok.initBody.post_info.title, 'TikTok public caption');
  assert.equal(customCross.tiktok.initBody.post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.equal(customCross.instagram.containerBody.caption, 'Instagram caption');
  assert.equal(customCross.x.tweetBody.text, 'X post text');
  const customHistory = db.all(
    'SELECT provider, caption, description, privacy FROM publish_history WHERE clip_id = ? ORDER BY provider',
    customClip.id,
  );
  assert.deepEqual(customHistory, [
    { provider: 'instagram', caption: 'Instagram caption', description: null, privacy: null },
    { provider: 'tiktok', caption: 'TikTok public caption', description: null, privacy: 'public' },
    { provider: 'x', caption: 'X post text', description: null, privacy: null },
  ]);
});

test('post route blocks a clip that does not fit Instagram before any provider call', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(4));
  const instagramId = '666e4567-e89b-42d3-a456-426614174111';
  await seedConnectedAccount(db, {
    id: instagramId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: [
      'instagram_basic',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement',
    ],
  });
  setHostedEnv(db, files);
  await db
    .prepare('UPDATE publish_clips SET aspect_ratio = ? WHERE id = ?')
    .bind('16:9', clip.id)
    .run();
  const cross = stubCrossPostFetch();

  const response = await runPost(clip.id, instagramId);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /9:16/);
  assert.equal(cross.instagram.containerBody, null);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
  assert.equal(db.all('SELECT * FROM publish_history').length, 0);
});

test('post route blocks a WebM clip for Instagram before any provider call', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  await seedConnectedAccount(db);
  setHostedEnv(db, files);
  const uploaded = await uploadClip(
    makeUploadRequest({
      accountId: seedAccountId,
      body: makeWebmFixture({ duration: 12.5, width: 1080, height: 1920 }),
      duration: '12.5',
      mimeType: 'video/webm',
    }),
  );
  assert.equal(uploaded.status, 201);
  const clip = (await uploaded.json()).clip;
  const instagramId = '666e4567-e89b-42d3-a456-426614174122';
  await seedConnectedAccount(db, {
    id: instagramId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: ['instagram_basic', 'instagram_content_publish'],
  });
  setHostedEnv(db, files);
  const cross = stubCrossPostFetch();

  const response = await runPost(clip.id, instagramId);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /MP4/);
  assert.equal(cross.instagram.containerBody, null);
  assert.equal(cross.instagram.uploadBytes, null);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
  assert.equal(db.all('SELECT * FROM publish_history').length, 0);
});

test('post route releases the TikTok claim when creator info blocks the privacy level', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '666e4567-e89b-42d3-a456-426614174121';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  setHostedEnv(db, files);
  let initCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/' && method === 'POST') {
      return Response.json({
        data: {
          privacy_level_options: ['SELF_ONLY'],
          max_video_post_duration_sec: 300,
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/' && method === 'POST') {
      initCalls += 1;
      throw new Error('init should not be called');
    }
    throw new Error(`Unexpected fetch: ${url} ${method}`);
  };

  const response = await runPost(clip.id, accountId, { caption: 'Public clip', privacy: 'public' });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /does not allow public/i);
  assert.equal(initCalls, 0);
  assert.equal(db.all('SELECT * FROM publish_posts').length, 0);
  const history = db.all('SELECT * FROM publish_history');
  assert.equal(history.length, 1);
  assert.equal(history[0].upload_state, 'failed');
  assert.match(history[0].error, /does not allow public/i);
});

test('OAuth callbacks connect TikTok, Instagram, and X accounts', async () => {
  const db = createFakeDb();
  setHostedEnv(db);
  const instagramTokenRequestUrls = [];
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://open.tiktokapis.com/v2/oauth/token/') {
      return Response.json({
        access_token: 'tt-access',
        refresh_token: 'tt-refresh',
        expires_in: 7200,
        scope: 'user.info.basic,user.info.profile,video.publish',
      });
    }
    if (url.startsWith('https://open.tiktokapis.com/v2/user/info/')) {
      return Response.json({
        data: {
          user: {
            open_id: 'tt_open_1',
            display_name: 'TT User',
            username: 'ttuser',
            avatar_url: 'https://example.com/tt.jpg',
          },
        },
      });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/oauth/access_token')) {
      instagramTokenRequestUrls.push(url);
      return Response.json({ access_token: 'ig-page-token' });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/me/permissions')) {
      return Response.json({
        data: [
          { permission: 'instagram_basic', status: 'granted' },
          { permission: 'instagram_content_publish', status: 'granted' },
          { permission: 'pages_show_list', status: 'granted' },
          { permission: 'pages_read_engagement', status: 'granted' },
          { permission: 'public_profile', status: 'granted' },
        ],
      });
    }
    if (url.startsWith('https://graph.facebook.com/v27.0/me/assigned_instagram_accounts')) {
      return Response.json({
        data: [{ id: '17841400000000000', username: 'iguser' }],
      });
    }
    if (url === 'https://api.x.com/2/oauth2/token') {
      return Response.json({
        access_token: 'x-access',
        refresh_token: 'x-refresh',
        expires_in: 7200,
        scope: 'tweet.read tweet.write users.read offline.access media.write',
      });
    }
    if (url === 'https://api.x.com/2/users/me') {
      return Response.json({
        data: {
          id: 'x_user_1',
          name: 'X User',
          username: 'xuser',
          profile_image_url: 'https://example.com/x.jpg',
        },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  for (const [provider, label] of [
    ['tiktok', 'TikTok'],
    ['instagram', 'Instagram'],
    ['x', 'X'],
  ]) {
    const { req } = await makeCallbackRequest(provider);
    const response = await runCallback(req, provider);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`${label} is connected.`));
  }

  assert.equal(instagramTokenRequestUrls.length, 1);
  const instagramTokenRequest = new URL(instagramTokenRequestUrls[0]);
  assert.equal(instagramTokenRequest.searchParams.get('client_id'), 'ig-client-id');
  assert.equal(instagramTokenRequest.searchParams.get('client_secret'), 'ig-client-secret');
  assert.equal(instagramTokenRequest.searchParams.get('code'), 'auth-code-123');
  assert.equal(instagramTokenRequest.searchParams.get('redirect_uri'), 'https://clutch.example/api/publish/oauth/instagram/callback');
  assert.equal(instagramTokenRequest.searchParams.get('grant_type'), null);

  const rows = db.all('SELECT * FROM publish_accounts ORDER BY provider');
  assert.deepEqual(
    rows.map((row) => [row.provider, row.provider_account_id, row.display_name, row.handle]),
    [
      ['instagram', '17841400000000000', 'iguser', '@iguser'],
      ['tiktok', 'tt_open_1', 'TT User', '@ttuser'],
      ['x', 'x_user_1', 'X User', '@xuser'],
    ],
  );
  const tiktok = rows.find((row) => row.provider === 'tiktok');
  assert.match(tiktok.access_token_cipher, /^v1\./);
  assert.equal(await decryptToken(tiktok.access_token_cipher, tokenKey), 'tt-access');
  assert.equal(await decryptToken(tiktok.refresh_token_cipher, tokenKey), 'tt-refresh');
  const instagram = rows.find((row) => row.provider === 'instagram');
  assert.equal(await decryptToken(instagram.access_token_cipher, tokenKey), 'ig-page-token');
  assert.equal(instagram.refresh_token_cipher, null);
  assert.equal(instagram.token_expires_at, null);
  const x = rows.find((row) => row.provider === 'x');
  assert.equal(await decryptToken(x.access_token_cipher, tokenKey), 'x-access');
  assert.equal(await decryptToken(x.refresh_token_cipher, tokenKey), 'x-refresh');
});

function stubProcessingTimeoutFetch() {
  const calls = {
    tiktokInit: 0,
    tiktokUploads: 0,
    instagramContainers: 0,
    instagramUploads: 0,
    instagramPublishes: 0,
    xInitializes: 0,
    xAppends: 0,
    xFinalizes: 0,
    xTweets: 0,
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/' && method === 'POST') {
      return Response.json({
        data: {
          privacy_level_options: ['SELF_ONLY'],
          max_video_post_duration_sec: 300,
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/' && method === 'POST') {
      calls.tiktokInit += 1;
      return Response.json({
        data: {
          publish_id: 'tt_pending',
          upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url.startsWith('https://open-upload.tiktokapis.com/video/') && method === 'PUT') {
      calls.tiktokUploads += 1;
      return new Response(null, { status: 201 });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/' && method === 'POST') {
      return Response.json({ data: { status: 'PROCESSING_UPLOAD' } });
    }
    if (
      url === 'https://graph.facebook.com/v27.0/17841400000000000/media' &&
      method === 'POST'
    ) {
      calls.instagramContainers += 1;
      return Response.json({
        id: 'ig_pending',
        uri: 'https://rupload.facebook.com/ig-api-upload/v27.0/ig_pending',
      });
    }
    if (url.startsWith('https://rupload.facebook.com/ig-api-upload/') && method === 'POST') {
      calls.instagramUploads += 1;
      return Response.json({ success: true });
    }
    if (url.includes('?fields=status_code') && method === 'GET') {
      return Response.json({ status_code: 'IN_PROGRESS' });
    }
    if (url.endsWith('/media_publish') && method === 'POST') {
      calls.instagramPublishes += 1;
      return Response.json({ id: 'ig_media_should_not_post' });
    }
    if (url === 'https://api.x.com/2/media/upload/initialize' && method === 'POST') {
      calls.xInitializes += 1;
      return Response.json({ data: { id: 'x_media_pending' } });
    }
    if (url === 'https://api.x.com/2/media/upload/x_media_pending/append' && method === 'POST') {
      calls.xAppends += 1;
      return Response.json({ data: {} });
    }
    if (url === 'https://api.x.com/2/media/upload/x_media_pending/finalize' && method === 'POST') {
      calls.xFinalizes += 1;
      return Response.json({
        data: { id: 'x_media_pending', processing_info: { state: 'pending' } },
      });
    }
    if (url.startsWith('https://api.x.com/2/media/upload?command=STATUS') && method === 'GET') {
      return Response.json({ data: { processing_info: { state: 'in_progress' } } });
    }
    if (url === 'https://api.x.com/2/tweets' && method === 'POST') {
      calls.xTweets += 1;
      return Response.json({ data: { id: 'x_tweet_should_not_post' } });
    }
    throw new Error(`Unexpected fetch: ${url} ${method}`);
  };
  return calls;
}

test('a TikTok processing timeout keeps the claim and blocks a duplicate post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '666e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  setHostedEnv(db, files);
  const calls = stubProcessingTimeoutFetch();

  await expectProcessingTimeout(clip.id, accountId);
  let posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
  assert.equal(posts[0].provider_video_id, '');

  const retry = await runPost(clip.id, accountId);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /already posted or is being posted/i);
  assert.equal(calls.tiktokInit, 1);
  assert.equal(calls.tiktokUploads, 1);
  posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
});

test('an Instagram processing timeout keeps the claim and blocks a duplicate post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '777e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: [
      'instagram_basic',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement',
    ],
  });
  setHostedEnv(db, files);
  const calls = stubProcessingTimeoutFetch();

  await expectProcessingTimeout(clip.id, accountId);
  let posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
  assert.equal(posts[0].provider_video_id, '');

  const retry = await runPost(clip.id, accountId);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /already posted or is being posted/i);
  assert.equal(calls.instagramContainers, 1);
  assert.equal(calls.instagramUploads, 1);
  assert.equal(calls.instagramPublishes, 0);
  posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
});

test('an X processing timeout keeps the claim and blocks a duplicate post', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '888e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'x',
    providerAccountId: 'x_user_1',
    displayName: 'X User',
    handle: '@xuser',
    accessToken: 'x-access',
    refreshToken: 'x-refresh',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'],
  });
  setHostedEnv(db, files);
  const calls = stubProcessingTimeoutFetch();

  await expectProcessingTimeout(clip.id, accountId);
  let posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
  assert.equal(posts[0].provider_video_id, '');

  const retry = await runPost(clip.id, accountId);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /already posted or is being posted/i);
  assert.equal(calls.xInitializes, 1);
  assert.equal(calls.xAppends, 1);
  assert.equal(calls.xFinalizes, 1);
  assert.equal(calls.xTweets, 0);
  posts = db.all('SELECT * FROM publish_posts');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].upload_state, 'uploading');
});

test('old one-post-per-clip index migrates to one post per account', async () => {
  const db = createFakeDb();
  db.exec(`CREATE TABLE publish_posts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    clip_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_video_id TEXT NOT NULL,
    upload_state TEXT NOT NULL,
    posted_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE UNIQUE INDEX idx_publish_posts_clip
    ON publish_posts (workspace_id, clip_id)`);
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind('post-1', PUBLISH_WORKSPACE_ID, 'clip-1', 'account-1', 'youtube', 'video-1', 'posted', 1)
    .run();

  setHostedEnv(db);
  assert.equal((await listAccounts(publishRequest())).status, 200);

  const indexNames = db
    .all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'publish_posts'")
    .map((row) => row.name);
  assert.ok(!indexNames.includes('idx_publish_posts_clip'));
  assert.ok(indexNames.includes('idx_publish_posts_clip_account'));
  const indexColumns = db
    .all("PRAGMA index_info('idx_publish_posts_clip_account')")
    .map((row) => row.name);
  assert.deepEqual(indexColumns, ['workspace_id', 'clip_id', 'account_id']);
  const postColumns = db.all('PRAGMA table_info(publish_posts)').map((row) => row.name);
  assert.ok(postColumns.includes('provider_post_url'));
  assert.equal(db.all('SELECT * FROM publish_posts').length, 1);
  const migratedHistory = db.all('SELECT * FROM publish_history');
  assert.equal(migratedHistory.length, 1);
  assert.equal(migratedHistory[0].id, 'post-1');
  assert.equal(migratedHistory[0].account_id, 'account-1');
  assert.equal(migratedHistory[0].upload_state, 'posted');
  assert.equal(migratedHistory[0].provider_account_id, null);

  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind('post-2', PUBLISH_WORKSPACE_ID, 'clip-1', 'account-2', 'x', 'tweet-2', 'posted', 2)
    .run();
  assert.equal(db.all('SELECT * FROM publish_posts').length, 2);
  assert.throws(() =>
    db.exec(`INSERT INTO publish_posts (
      id, workspace_id, clip_id, account_id, provider, provider_video_id, upload_state, posted_at
    ) VALUES ('post-3', '${PUBLISH_WORKSPACE_ID}', 'clip-1', 'account-1', 'youtube', 'video-3', 'posted', 3)`),
  /UNIQUE/i);
});

async function seedUploadingClaim(
  db,
  { clipId, accountId, provider, id = crypto.randomUUID(), postedAt = Date.now() },
) {
  await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_video_id,
        provider_post_url, upload_state, posted_at
      ) VALUES (?, ?, ?, ?, ?, '', NULL, 'uploading', ?)`,
    )
    .bind(id, PUBLISH_WORKSPACE_ID, clipId, accountId, provider, postedAt)
    .run();
  return id;
}

test('TikTok, Instagram, and X uploading claims can be finished with a platform link', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(3));
  const tiktokId = '999e4567-e89b-42d3-a456-426614174000';
  const instagramId = 'aaae4567-e89b-42d3-a456-426614174000';
  const xId = 'bbbe4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: tiktokId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  await seedConnectedAccount(db, {
    id: instagramId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: [
      'instagram_basic',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement',
    ],
  });
  await seedConnectedAccount(db, {
    id: xId,
    provider: 'x',
    providerAccountId: 'x_user_1',
    displayName: 'X User',
    handle: '@xuser',
    accessToken: 'x-access',
    refreshToken: 'x-refresh',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'],
  });
  setHostedEnv(db, files);
  await seedUploadingClaim(db, { clipId: clip.id, accountId: tiktokId, provider: 'tiktok' });
  await seedUploadingClaim(db, { clipId: clip.id, accountId: instagramId, provider: 'instagram' });
  await seedUploadingClaim(db, { clipId: clip.id, accountId: xId, provider: 'x' });

  const listed = await listRecoverableClips(publishRequest());
  assert.equal(listed.status, 200);
  const listedClips = (await listed.json()).clips;
  assert.deepEqual(
    listedClips.map((clip) => [clip.id, clip.accountId, clip.provider]).sort(),
    [
      [clip.id, instagramId, 'instagram'],
      [clip.id, tiktokId, 'tiktok'],
      [clip.id, xId, 'x'],
    ].sort(),
  );

  const ambiguous = await runRecover(clip.id, {
    postUrl: 'https://x.com/i/web/status/1234567890123456789',
  });
  assert.equal(ambiguous.status, 409);
  assert.match((await ambiguous.json()).error, /More than one post/i);

  const badTikTok = await runRecover(clip.id, {
    accountId: tiktokId,
    postUrl: 'https://vm.tiktok.com/ZM123456/',
  });
  assert.equal(badTikTok.status, 400);
  assert.match((await badTikTok.json()).error, /full link to the post on TikTok/i);
  const stillUploading = await db
    .prepare('SELECT * FROM publish_posts WHERE account_id = ?')
    .bind(tiktokId)
    .all();
  assert.equal(stillUploading.results.length, 1);
  assert.equal(stillUploading.results[0].upload_state, 'uploading');

  globalThis.fetch = async () => {
    throw new Error('Recovery and duplicate checks must not call a provider.');
  };
  const tiktok = await runRecover(clip.id, {
    accountId: tiktokId,
    postUrl: 'https://www.tiktok.com/@creator/video/7150000000000000123?is_from_webapp=1',
  });
  assert.equal(tiktok.status, 200);
  assert.deepEqual((await tiktok.json()).post, {
    clipId: clip.id,
    accountId: tiktokId,
    provider: 'tiktok',
    videoId: '7150000000000000123',
    videoUrl: 'https://www.tiktok.com/@creator/video/7150000000000000123',
    postedAt: (await db.prepare('SELECT posted_at FROM publish_posts WHERE account_id = ?').bind(tiktokId).first()).posted_at,
  });
  const tiktokAgain = await runPost(clip.id, tiktokId);
  assert.equal(tiktokAgain.status, 409);

  const instagram = await runRecover(clip.id, {
    accountId: instagramId,
    postUrl: 'https://www.instagram.com/reel/ABC123xyz/?igsh=abc',
  });
  assert.equal(instagram.status, 200);
  const instagramPost = (await instagram.json()).post;
  assert.equal(instagramPost.provider, 'instagram');
  assert.equal(instagramPost.accountId, instagramId);
  assert.equal(instagramPost.videoId, 'ABC123xyz');
  assert.equal(instagramPost.videoUrl, 'https://www.instagram.com/reel/ABC123xyz/');
  assert.equal((await runPost(clip.id, instagramId)).status, 409);

  const x = await runRecover(clip.id, {
    accountId: xId,
    postUrl: 'https://twitter.com/creator/status/1234567890123456789?s=20',
  });
  assert.equal(x.status, 200);
  const xPost = (await x.json()).post;
  assert.equal(xPost.provider, 'x');
  assert.equal(xPost.accountId, xId);
  assert.equal(xPost.videoId, '1234567890123456789');
  assert.equal(xPost.videoUrl, 'https://x.com/i/web/status/1234567890123456789');
  assert.equal((await runPost(clip.id, xId)).status, 409);

  const rows = db.all('SELECT * FROM publish_posts ORDER BY provider');
  assert.deepEqual(
    rows.map((row) => [row.provider, row.provider_video_id, row.provider_post_url, row.upload_state]),
    [
      [
        'instagram',
        'ABC123xyz',
        'https://www.instagram.com/reel/ABC123xyz/',
        'posted',
      ],
      [
        'tiktok',
        '7150000000000000123',
        'https://www.tiktok.com/@creator/video/7150000000000000123',
        'posted',
      ],
      [
        'x',
        '1234567890123456789',
        'https://x.com/i/web/status/1234567890123456789',
        'posted',
      ],
    ],
  );
  const listedAgain = await listRecoverableClips(publishRequest());
  assert.equal((await listedAgain.json()).clips.length, 0);
});

test('TikTok, Instagram, and X uploading claims can be released only after confirmation', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(3));
  const tiktokId = 'ccce4567-e89b-42d3-a456-426614174000';
  const instagramId = 'ddde4567-e89b-42d3-a456-426614174000';
  const xId = 'eeee4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: tiktokId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  await seedConnectedAccount(db, {
    id: instagramId,
    provider: 'instagram',
    providerAccountId: '17841400000000000',
    displayName: 'IG User',
    handle: '@iguser',
    accessToken: 'ig-page-token',
    refreshToken: null,
    expiresAt: null,
    scopes: [
      'instagram_basic',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement',
    ],
  });
  await seedConnectedAccount(db, {
    id: xId,
    provider: 'x',
    providerAccountId: 'x_user_1',
    displayName: 'X User',
    handle: '@xuser',
    accessToken: 'x-access',
    refreshToken: 'x-refresh',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'],
  });
  setHostedEnv(db, files);
  const staleClaimTime = Date.now() - 16 * 60 * 1000;
  const youtubeClaimId = await seedUploadingClaim(db, {
    clipId: clip.id,
    accountId: seedAccountId,
    provider: 'youtube',
    postedAt: staleClaimTime,
  });
  const tiktokClaimId = await seedUploadingClaim(db, {
    clipId: clip.id,
    accountId: tiktokId,
    provider: 'tiktok',
    postedAt: staleClaimTime,
  });
  const instagramClaimId = await seedUploadingClaim(db, {
    clipId: clip.id,
    accountId: instagramId,
    provider: 'instagram',
    postedAt: staleClaimTime,
  });
  const xClaimId = await seedUploadingClaim(db, {
    clipId: clip.id,
    accountId: xId,
    provider: 'x',
    postedAt: staleClaimTime,
  });

  const noConfirm = await runRecover(clip.id, { action: 'release', accountId: xId });
  assert.equal(noConfirm.status, 400);
  assert.match((await noConfirm.json()).error, /Confirm that you checked/i);
  assert.ok(db.all('SELECT id FROM publish_posts').some((row) => row.id === xClaimId));

  const noAccount = await runRecover(clip.id, {
    action: 'release',
    confirmRelease: true,
  });
  assert.equal(noAccount.status, 409);
  assert.match((await noAccount.json()).error, /More than one post/i);

  const youtubeRelease = await runRecover(clip.id, {
    action: 'release',
    accountId: seedAccountId,
    confirmRelease: true,
  });
  assert.equal(youtubeRelease.status, 409);
  assert.match((await youtubeRelease.json()).error, /YouTube posts cannot be released/i);
  assert.ok(db.all('SELECT id FROM publish_posts').some((row) => row.id === youtubeClaimId));

  const wrongAccount = await runRecover(clip.id, {
    action: 'release',
    accountId: crypto.randomUUID(),
    confirmRelease: true,
  });
  assert.equal(wrongAccount.status, 409);
  assert.ok(db.all('SELECT id FROM publish_posts').some((row) => row.id === xClaimId));

  const tiktok = await runRecover(clip.id, {
    action: 'release',
    accountId: tiktokId,
    confirmRelease: true,
  });
  assert.equal(tiktok.status, 200);
  assert.deepEqual(await tiktok.json(), {
    released: true,
    clipId: clip.id,
    accountId: tiktokId,
    provider: 'tiktok',
  });
  assert.ok(!db.all('SELECT id FROM publish_posts').some((row) => row.id === tiktokClaimId));

  const instagram = await runRecover(clip.id, {
    action: 'release',
    accountId: instagramId,
    confirmRelease: true,
  });
  assert.equal(instagram.status, 200);
  assert.ok(!db.all('SELECT id FROM publish_posts').some((row) => row.id === instagramClaimId));

  const x = await runRecover(clip.id, {
    action: 'release',
    accountId: xId,
    confirmRelease: true,
  });
  assert.equal(x.status, 200);
  assert.ok(!db.all('SELECT id FROM publish_posts').some((row) => row.id === xClaimId));

  const listed = await listRecoverableClips(publishRequest());
  const listedClips = (await listed.json()).clips;
  assert.equal(listedClips.length, 1);
  assert.equal(listedClips[0].accountId, seedAccountId);
  assert.equal(listedClips[0].provider, 'youtube');

  stubCrossPostFetch();
  const retry = await runPost(clip.id, xId);
  assert.equal(retry.status, 201);
  const retryPost = (await retry.json()).post;
  assert.equal(retryPost.provider, 'x');
  assert.equal(retryPost.accountId, xId);
  assert.equal(retryPost.videoId, 'x_tweet_1');
  const rows = db.all('SELECT * FROM publish_posts ORDER BY provider');
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.id === youtubeClaimId && row.upload_state === 'uploading'));
  assert.ok(
    rows.some(
      (row) =>
        row.account_id === xId && row.provider === 'x' && row.upload_state === 'posted',
    ),
  );
  assert.equal((await runPost(clip.id, xId)).status, 409);
});

test('a fresh uploading claim cannot be released while the post may still be running', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(3));
  const tiktokId = 'ffff4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: tiktokId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  setHostedEnv(db, files);
  const claimId = await seedUploadingClaim(db, {
    clipId: clip.id,
    accountId: tiktokId,
    provider: 'tiktok',
  });

  const response = await runRecover(clip.id, {
    action: 'release',
    accountId: tiktokId,
    confirmRelease: true,
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /still uploading/i);
  assert.ok(db.all('SELECT id FROM publish_posts').some((row) => row.id === claimId));
});

test('publish history keeps failed attempts and retries a safe failure', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(128).fill(1));
  const failedGoogle = stubYouTubePostFetch({ sessionStatuses: [500] });

  const failed = await runPost(clip.id, undefined, {
    caption: 'Retry title',
    description: 'Retry description',
    privacy: 'unlisted',
  });
  assert.equal(failed.status, 502);
  assert.equal(failedGoogle.sessions[0].body.snippet.title, 'Retry title');
  const failedError = (await failed.json()).error;

  const listed = await listHistory(publishRequest());
  assert.equal(listed.status, 200);
  let entries = (await listed.json()).entries;
  assert.equal(entries.length, 1);
  const failedEntry = entries[0];
  assert.equal(failedEntry.clipId, clip.id);
  assert.equal(failedEntry.accountId, seedAccountId);
  assert.equal(failedEntry.provider, 'youtube');
  assert.equal(failedEntry.clipTitle, 'My clip');
  assert.equal(failedEntry.caption, 'Retry title');
  assert.equal(failedEntry.description, 'Retry description');
  assert.equal(failedEntry.privacy, 'unlisted');
  assert.equal(failedEntry.fileName, 'clip.mp4');
  assert.equal(failedEntry.accountDisplayName, 'Seed Channel');
  assert.equal(failedEntry.accountHandle, '@seed');
  assert.equal(failedEntry.state, 'failed');
  assert.equal(failedEntry.postUrl, null);
  assert.equal(failedEntry.error, failedError);
  assert.equal(failedEntry.postedAt, null);

  const retryGoogle = stubYouTubePostFetch({ videoId: 'YT_HISTORY_1' });
  const retried = await runRetryHistory(failedEntry.id);
  assert.equal(retried.status, 201);
  const post = (await retried.json()).post;
  assert.equal(post.videoUrl, 'https://www.youtube.com/watch?v=YT_HISTORY_1');
  assert.deepEqual(retryGoogle.sessions[0].body, {
    snippet: {
      title: 'Retry title',
      categoryId: '22',
      description: 'Retry description',
    },
    status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false },
  });

  const listedAgain = await listHistory(publishRequest());
  entries = (await listedAgain.json()).entries;
  assert.equal(entries.length, 2);
  const postedEntry = entries.find((entry) => entry.state === 'posted');
  const oldEntry = entries.find((entry) => entry.id === failedEntry.id);
  assert.ok(postedEntry);
  assert.ok(oldEntry);
  assert.equal(postedEntry.postUrl, post.videoUrl);
  assert.equal(postedEntry.caption, 'Retry title');
  assert.equal(postedEntry.description, 'Retry description');
  assert.equal(postedEntry.privacy, 'unlisted');
  assert.equal(postedEntry.error, null);
  assert.equal(postedEntry.postedAt, post.postedAt);
  assert.equal(oldEntry.state, 'failed');
  assert.equal(oldEntry.error, failedError);

  const retryAgain = await runRetryHistory(failedEntry.id);
  assert.equal(retryAgain.status, 409);
  assert.match((await retryAgain.json()).error, /already posted/i);
  const postedRetry = await runRetryHistory(postedEntry.id);
  assert.equal(postedRetry.status, 409);
  assert.match((await postedRetry.json()).error, /already saved/i);

  assert.equal(await deletePublishAccount(db, PUBLISH_WORKSPACE_ID, seedAccountId), true);
  const afterRemoval = await listHistory(publishRequest());
  entries = (await afterRemoval.json()).entries;
  assert.ok(entries.every((entry) => entry.accountDisplayName === 'Seed Channel'));
});

test('publish history records a stuck claim and finishes it with recovery', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '888e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'tiktok',
    providerAccountId: 'tt_open_1',
    displayName: 'TT User',
    handle: '@creator',
    accessToken: 'tt-access',
    refreshToken: 'tt-refresh',
    scopes: ['user.info.basic', 'user.info.profile', 'video.publish'],
  });
  setHostedEnv(db, files);
  const calls = stubProcessingTimeoutFetch();

  await expectProcessingTimeout(clip.id, accountId);
  const listed = await listHistory(publishRequest());
  const entries = (await listed.json()).entries;
  assert.equal(entries.length, 1);
  const stuck = entries[0];
  assert.equal(stuck.state, 'uploading');
  assert.equal(stuck.postUrl, null);
  assert.match(stuck.error, /still processing/i);

  const retry = await runRetryHistory(stuck.id);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /needs checking/i);

  const recovered = await runRecover(clip.id, {
    accountId,
    postUrl: 'https://www.tiktok.com/@creator/video/7150000000000000123',
  });
  assert.equal(recovered.status, 200);
  const post = (await recovered.json()).post;

  const afterRecovery = await listHistory(publishRequest());
  const updatedEntries = (await afterRecovery.json()).entries;
  assert.equal(updatedEntries.length, 1);
  assert.equal(updatedEntries[0].id, stuck.id);
  assert.equal(updatedEntries[0].state, 'posted');
  assert.equal(updatedEntries[0].postUrl, post.videoUrl);
  assert.equal(updatedEntries[0].error, null);
  assert.equal(updatedEntries[0].postedAt, post.postedAt);
  assert.equal(calls.tiktokInit, 1);
});

test('publish history marks released claims and allows a safe retry', async () => {
  const db = createFakeDb();
  const files = createFakeFiles();
  const clip = await uploadTestClip(db, files, new Uint8Array(256).fill(2));
  const accountId = '999e4567-e89b-42d3-a456-426614174000';
  await seedConnectedAccount(db, {
    id: accountId,
    provider: 'x',
    providerAccountId: 'x_user_1',
    displayName: 'X User',
    handle: '@xuser',
    accessToken: 'x-access',
    refreshToken: 'x-refresh',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'],
  });
  setHostedEnv(db, files);
  stubProcessingTimeoutFetch();

  await expectProcessingTimeout(clip.id, accountId);
  const listed = await listHistory(publishRequest());
  const entries = (await listed.json()).entries;
  assert.equal(entries.length, 1);
  const stuck = entries[0];
  assert.equal(stuck.state, 'uploading');

  const released = await runRecover(clip.id, {
    action: 'release',
    accountId,
    confirmRelease: true,
  });
  assert.equal(released.status, 200);

  const afterRelease = await listHistory(publishRequest());
  const releasedEntries = (await afterRelease.json()).entries;
  assert.equal(releasedEntries.length, 1);
  assert.equal(releasedEntries[0].id, stuck.id);
  assert.equal(releasedEntries[0].state, 'released');
  assert.equal(releasedEntries[0].error, null);

  stubCrossPostFetch();
  const retried = await runRetryHistory(stuck.id);
  assert.equal(retried.status, 201);
  const post = (await retried.json()).post;
  assert.equal(post.provider, 'x');
  assert.equal(post.accountId, accountId);

  const afterRetry = await listHistory(publishRequest());
  const finalEntries = (await afterRetry.json()).entries;
  assert.equal(finalEntries.length, 2);
  assert.equal(finalEntries.find((entry) => entry.id === stuck.id).state, 'released');
  const posted = finalEntries.find((entry) => entry.state === 'posted');
  assert.ok(posted);
  assert.equal(posted.postUrl, post.videoUrl);
});
