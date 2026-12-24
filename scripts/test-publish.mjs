/** Regression tests for hosted Publish phase 1: gate, token crypto, OAuth state, provider URL. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveSource(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = null;
    if (specifier.startsWith('@/')) {
      target = resolveSource(path.join(root, specifier.slice(2)));
    } else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const {
  decodePublishKey,
  decryptToken,
  encryptToken,
  isValidPublishKey,
  sha256Base64Url,
} = await import('../lib/server/publish/crypto.ts');
const {
  normalizePublishReturnTo,
  openPublishOAuthState,
  sealPublishOAuthState,
} = await import('../lib/server/publish/oauth-state.ts');
const {
  buildPublishAuthorizeUrl,
  buildPublishRedirectUri,
  buildYouTubeAuthorizeUrl,
  cleanYouTubeTitle,
  createYouTubeUploadSession,
  getConfiguredPublishProviders,
  hasPublishProviderScopes,
  hasYouTubeScopes,
  mapTikTokPrivacyOptions,
  PublishUploadError,
  refreshPublishProviderToken,
  uploadInstagramReel,
  uploadTikTokVideo,
  uploadXVideo,
  uploadYouTubeVideo,
  YouTubeUploadError,
  YOUTUBE_OAUTH_SCOPES,
  TIKTOK_OAUTH_SCOPES,
  INSTAGRAM_OAUTH_SCOPES,
  X_OAUTH_SCOPES,
  TIKTOK_PROCESSING_POLL_ATTEMPTS,
  TIKTOK_PROCESSING_POLL_INTERVAL_MS,
  INSTAGRAM_PROCESSING_POLL_ATTEMPTS,
  INSTAGRAM_PROCESSING_POLL_INTERVAL_MS,
  X_PROCESSING_POLL_ATTEMPTS,
} = await import('../lib/server/publish/providers.ts');
const { getPublishStatus, resolvePublishSettings } = await import(
  '../lib/server/publish/config.ts'
);
const {
  cleanPublishClipFileName,
  cleanPublishClipTitle,
  isPublishRecordId,
  matchesPublishClipSignature,
  normalizePublishClipMime,
  parsePublishClipAspectRatio,
  parsePublishClipDuration,
  parsePublishPostDetails,
  parsePublishedPostUrl,
} = await import('../lib/server/publish/validation.ts');
const { checkPublishClipFit } = await import('../lib/publish.ts');
const { buildPublishOAuthResultPage } = await import('../lib/server/publish/oauth-page.ts');
const {
  PUBLISH_TOKEN_REFRESH_MARGIN_MS,
  PublishTokenError,
  getPublishAccessToken,
} = await import('../lib/server/publish/tokens.ts');
const { upsertPublishAccount } = await import('../lib/server/publish/store.ts');
const { createFakeDb } = await import('./publish-test-fakes.mjs');

const validKey = randomBytes(32).toString('base64');

test('publishing key must be base64 for exactly 32 bytes', () => {
  assert.equal(isValidPublishKey(validKey), true);
  assert.equal(decodePublishKey(validKey).length, 32);
  assert.equal(isValidPublishKey(''), false);
  assert.equal(isValidPublishKey('not-a-key'), false);
  assert.equal(isValidPublishKey(randomBytes(16).toString('base64')), false);
  assert.equal(isValidPublishKey(randomBytes(31).toString('base64')), false);
  assert.throws(() => decodePublishKey('bad'), /32 bytes/);
});

test('tokens encrypt with AES-GCM and reject tampering or a wrong key', async () => {
  const token = 'ya29.test-access-token-value';
  const encrypted = await encryptToken(token, validKey);
  assert.match(encrypted, /^v1\./);
  assert.ok(!encrypted.includes(token));
  assert.equal(await decryptToken(encrypted, validKey), token);

  const again = await encryptToken(token, validKey);
  assert.notEqual(again, encrypted);

  const wrongKey = randomBytes(32).toString('base64');
  await assert.rejects(() => decryptToken(encrypted, wrongKey), /decrypt/i);

  const parts = encrypted.split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  await assert.rejects(() => decryptToken(parts.join('.'), validKey), /decrypt/i);
  await assert.rejects(() => encryptToken('', validKey), /empty token/);
});

test('OAuth state cookie is signed, bound to time, and keeps redirects local', async () => {
  const now = 1_700_000_000_000;
  const payload = {
    provider: 'youtube',
    state: 's'.repeat(43),
    verifier: 'v'.repeat(64),
    returnTo: '/studio?x=1',
    issuedAt: now,
  };
  const sealed = await sealPublishOAuthState(payload, validKey);
  assert.deepEqual(await openPublishOAuthState(sealed, validKey, now + 5_000), payload);

  const wrongKey = randomBytes(32).toString('base64');
  assert.equal(await openPublishOAuthState(sealed, wrongKey, now + 5_000), null);

  const [stateBody, stateSignature] = sealed.split('.');
  const tampered = `${stateBody[0] === 'A' ? 'B' : 'A'}${stateBody.slice(1)}.${stateSignature}`;
  assert.equal(await openPublishOAuthState(tampered, validKey, now + 5_000), null);
  assert.equal(await openPublishOAuthState(sealed, validKey, now + 11 * 60 * 1000), null);
  assert.equal(await openPublishOAuthState('', validKey, now), null);

  const external = await sealPublishOAuthState(
    { ...payload, returnTo: 'https://evil.example/steal' },
    validKey,
  );
  const opened = await openPublishOAuthState(external, validKey, now + 5_000);
  assert.equal(opened?.returnTo, '/');

  assert.equal(normalizePublishReturnTo('/clips?filter=new'), '/clips?filter=new');
  assert.equal(normalizePublishReturnTo('//evil.example'), '/');
  assert.equal(normalizePublishReturnTo('/\\evil.example'), '/');
  assert.equal(normalizePublishReturnTo('https://evil.example'), '/');
  assert.equal(normalizePublishReturnTo(null), '/');
});

test('Publish turns on only on a configured hosted runtime with Basic Auth', () => {
  const fakeDb = { prepare() { throw new Error('not called'); } };
  const fakeFiles = { put: async () => {}, delete: async () => {} };
  const auth = {
    CLUTCH_ACCESS_PASSWORD: 'test-access-password',
    CLUTCH_REQUIRE_AUTH: '1',
  };
  const providers = {
    PUBLISH_YOUTUBE_CLIENT_ID: 'client-id',
    PUBLISH_YOUTUBE_CLIENT_SECRET: 'client-secret',
  };

  const missingBindings = resolvePublishSettings(
    { ...auth, ...providers, PUBLISH_TOKEN_KEY: validKey },
    { db: fakeDb, files: null },
  );
  assert.equal(missingBindings.enabled, false);
  assert.equal(missingBindings.reason, 'config');

  const badKey = resolvePublishSettings(
    { ...auth, ...providers, PUBLISH_TOKEN_KEY: 'bad-key' },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(badKey.enabled, false);

  const missingProvider = resolvePublishSettings(
    { ...auth, PUBLISH_TOKEN_KEY: validKey },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(missingProvider.enabled, false);
  assert.deepEqual(getConfiguredPublishProviders({}), []);

  const noAuth = resolvePublishSettings(
    { ...providers, PUBLISH_TOKEN_KEY: validKey },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(noAuth.enabled, false);
  assert.equal(noAuth.reason, 'auth');

  const passwordOnly = resolvePublishSettings(
    { ...providers, PUBLISH_TOKEN_KEY: validKey, CLUTCH_ACCESS_PASSWORD: 'test-access-password' },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(passwordOnly.enabled, false);
  assert.equal(passwordOnly.reason, 'auth');

  const flagOnly = resolvePublishSettings(
    { ...providers, PUBLISH_TOKEN_KEY: validKey, CLUTCH_REQUIRE_AUTH: '1' },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(flagOnly.enabled, false);
  assert.equal(flagOnly.reason, 'auth');

  const killed = resolvePublishSettings(
    { ...auth, ...providers, PUBLISH_TOKEN_KEY: validKey, PUBLISH_ENABLED: '0' },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(killed.enabled, false);
  assert.equal(killed.reason, 'disabled');

  const enabled = resolvePublishSettings(
    {
      ...auth,
      ...providers,
      PUBLISH_TOKEN_KEY: validKey,
      PUBLISH_REDIRECT_BASE: 'https://clutch.example',
    },
    { db: fakeDb, files: fakeFiles },
  );
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.reason, null);
  assert.equal(enabled.redirectBase, 'https://clutch.example');
  assert.deepEqual(getPublishStatus(enabled), {
    enabled: true,
    providers: [{ id: 'youtube', label: 'YouTube' }],
  });

  assert.deepEqual(
    getPublishStatus(resolvePublishSettings({}, { db: null, files: null })),
    { enabled: false, providers: [] },
  );
});

test('YouTube authorize URL carries PKCE, offline access, and upload scopes', async () => {
  const verifier = 'a'.repeat(64);
  const challenge = await sha256Base64Url(verifier);
  const redirectUri = 'https://clutch.example/api/publish/oauth/youtube/callback';
  const authorize = new URL(
    buildYouTubeAuthorizeUrl({
      clientId: 'client-id',
      redirectUri,
      state: 'state-value',
      codeChallenge: challenge,
    }),
  );
  assert.equal(authorize.origin + authorize.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(authorize.searchParams.get('client_id'), 'client-id');
  assert.equal(authorize.searchParams.get('redirect_uri'), redirectUri);
  assert.equal(authorize.searchParams.get('response_type'), 'code');
  assert.equal(authorize.searchParams.get('state'), 'state-value');
  assert.equal(authorize.searchParams.get('code_challenge'), challenge);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('access_type'), 'offline');
  assert.match(authorize.searchParams.get('prompt') ?? '', /consent/);
  assert.equal(authorize.searchParams.get('scope'), YOUTUBE_OAUTH_SCOPES.join(' '));
  assert.ok(authorize.searchParams.get('scope')?.includes('youtube.upload'));
  assert.ok(!authorize.toString().includes(verifier));
  assert.equal(hasYouTubeScopes([...YOUTUBE_OAUTH_SCOPES]), true);
  assert.equal(hasYouTubeScopes([YOUTUBE_OAUTH_SCOPES[0]]), false);
  assert.equal(hasYouTubeScopes([]), false);

  assert.equal(
    buildPublishRedirectUri(new URL('https://clutch.example/api/x'), 'youtube'),
    redirectUri,
  );
  assert.equal(
    buildPublishRedirectUri(
      new URL('http://localhost:3000/api/x'),
      'youtube',
      'https://clutch.example/base/',
    ),
    'https://clutch.example/base/api/publish/oauth/youtube/callback',
  );
  assert.throws(
    () => buildPublishRedirectUri(new URL('https://clutch.example/'), 'youtube', 'javascript:alert(1)'),
    /full http/,
  );
});

test('clip upload metadata is cleaned and bounded', () => {
  assert.equal(isPublishRecordId('123e4567-e89b-12d3-a456-426614174000'), true);
  assert.equal(isPublishRecordId('not-an-id'), false);
  assert.deepEqual(normalizePublishClipMime('video/mp4;codecs=avc1,opus'), {
    mimeType: 'video/mp4',
    extension: 'mp4',
  });
  assert.deepEqual(normalizePublishClipMime('video/webm'), {
    mimeType: 'video/webm',
    extension: 'webm',
  });
  assert.equal(normalizePublishClipMime('text/html'), null);

  assert.equal(cleanPublishClipTitle('  Best\u0000 moment  '), 'Best moment');
  assert.equal(cleanPublishClipTitle(''), 'Untitled clip');
  assert.equal(cleanPublishClipTitle('x'.repeat(300)).length, 160);
  assert.equal(parsePublishClipAspectRatio('9:16'), '9:16');
  assert.equal(parsePublishClipAspectRatio('2:1'), null);
  assert.equal(parsePublishClipDuration('60.1234'), 60.123);
  assert.equal(parsePublishClipDuration('5'), 5);
  assert.equal(parsePublishClipDuration('120'), 120);
  assert.equal(parsePublishClipDuration(null), null);
  assert.equal(parsePublishClipDuration(''), null);
  assert.equal(parsePublishClipDuration('0'), null);
  assert.equal(parsePublishClipDuration('4.5'), null);
  assert.equal(parsePublishClipDuration('125'), null);
  assert.equal(parsePublishClipDuration('-1'), null);
  assert.equal(parsePublishClipDuration('9999'), null);
  assert.equal(parsePublishClipDuration('1e2'), null);
  assert.equal(parsePublishClipDuration('nope'), null);

  const mp4Prefix = new Uint8Array(16);
  mp4Prefix.set([0x66, 0x74, 0x79, 0x70], 4);
  assert.equal(matchesPublishClipSignature(mp4Prefix, 'video/mp4'), true);
  assert.equal(matchesPublishClipSignature(mp4Prefix.slice(0, 8), 'video/mp4'), false);
  assert.equal(matchesPublishClipSignature(mp4Prefix, 'video/webm'), false);
  assert.equal(
    matchesPublishClipSignature(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'video/webm'),
    true,
  );
  assert.equal(matchesPublishClipSignature(new Uint8Array([0x1a, 0x45, 0xdf]), 'video/webm'), false);

  const fileName = cleanPublishClipFileName('../../evil/clip.webm', 'mp4');
  assert.ok(!fileName.includes('/'));
  assert.ok(!fileName.includes('\\'));
  assert.ok(fileName.endsWith('.mp4'));
  assert.equal(cleanPublishClipFileName('', 'webm'), 'clutch-clip.webm');
});

const refreshProviders = getConfiguredPublishProviders({
  PUBLISH_YOUTUBE_CLIENT_ID: 'client-id',
  PUBLISH_YOUTUBE_CLIENT_SECRET: 'client-secret',
});

async function seedTokenAccount(
  db,
  {
    accessToken = 'ya29.token',
    refreshToken = '1//refresh',
    expiresAt = null,
    providerAccountId = 'UC_refresh',
    scopes = [...YOUTUBE_OAUTH_SCOPES],
    now = Date.now(),
  } = {},
) {
  return upsertPublishAccount(db, {
    id: crypto.randomUUID(),
    workspaceId: 'default',
    provider: 'youtube',
    providerAccountId,
    displayName: 'Refresh Channel',
    handle: '@refresh',
    avatarUrl: null,
    accessTokenCipher: await encryptToken(accessToken, validKey),
    refreshTokenCipher: refreshToken ? await encryptToken(refreshToken, validKey) : null,
    tokenExpiresAt: expiresAt,
    scopes,
    now,
  });
}

test('stored access token is reused until it nears expiry', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const expiresAt = now + PUBLISH_TOKEN_REFRESH_MARGIN_MS + 60_000;
  const account = await seedTokenAccount(db, {
    accessToken: 'ya29.current',
    refreshToken: '1//refresh',
    expiresAt,
    now,
  });
  let fetchCalls = 0;
  const result = await getPublishAccessToken({
    db,
    runtime: { tokenKey: validKey, providers: refreshProviders },
    workspaceId: 'default',
    accountId: account.id,
    now,
    fetcher: async () => {
      fetchCalls += 1;
      throw new Error('should not refresh');
    },
  });

  assert.equal(result.accessToken, 'ya29.current');
  assert.equal(result.refreshed, false);
  assert.equal(result.expiresAt, expiresAt);
  assert.equal(fetchCalls, 0);
});

test('expired access token refreshes and stores new encrypted tokens', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const account = await seedTokenAccount(db, {
    accessToken: 'ya29.old',
    refreshToken: '1//old-refresh',
    expiresAt: now - 1000,
    now,
  });
  const requests = [];
  const result = await getPublishAccessToken({
    db,
    runtime: { tokenKey: validKey, providers: refreshProviders },
    workspaceId: 'default',
    accountId: account.id,
    now,
    fetcher: async (url, init) => {
      requests.push({ url: String(url), body: init.body });
      return Response.json({
        access_token: 'ya29.new-access',
        refresh_token: '1//new-refresh',
        expires_in: 3600,
        scope: YOUTUBE_OAUTH_SCOPES.join(' '),
        token_type: 'Bearer',
      });
    },
  });

  assert.equal(result.accessToken, 'ya29.new-access');
  assert.equal(result.refreshed, true);
  assert.equal(result.expiresAt, now + 3600_000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(requests[0].body.get('grant_type'), 'refresh_token');
  assert.equal(requests[0].body.get('refresh_token'), '1//old-refresh');
  assert.equal(requests[0].body.get('client_id'), 'client-id');
  assert.equal(requests[0].body.get('client_secret'), 'client-secret');

  const row = db.get('SELECT * FROM publish_accounts WHERE provider_account_id = ?', 'UC_refresh');
  assert.match(row.access_token_cipher, /^v1\./);
  assert.match(row.refresh_token_cipher, /^v1\./);
  assert.ok(!row.access_token_cipher.includes('ya29.new-access'));
  assert.ok(!row.refresh_token_cipher.includes('1//new-refresh'));
  assert.equal(await decryptToken(row.access_token_cipher, validKey), 'ya29.new-access');
  assert.equal(await decryptToken(row.refresh_token_cipher, validKey), '1//new-refresh');
  assert.equal(row.token_expires_at, now + 3600_000);
  assert.equal(row.updated_at, now);
});

test('refresh keeps the stored refresh token when Google does not rotate it', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const account = await seedTokenAccount(db, {
    accessToken: 'ya29.old',
    refreshToken: '1//keep-refresh',
    expiresAt: now + PUBLISH_TOKEN_REFRESH_MARGIN_MS,
    now,
  });
  const result = await getPublishAccessToken({
    db,
    runtime: { tokenKey: validKey, providers: refreshProviders },
    workspaceId: 'default',
    accountId: account.id,
    now,
    fetcher: async () =>
      Response.json({
        access_token: 'ya29.mid-life',
        expires_in: 1800,
        scope: YOUTUBE_OAUTH_SCOPES.join(' '),
      }),
  });

  assert.equal(result.accessToken, 'ya29.mid-life');
  assert.equal(result.refreshed, true);
  assert.equal(result.expiresAt, now + 1800_000);
  const row = db.get('SELECT * FROM publish_accounts WHERE provider_account_id = ?', 'UC_refresh');
  assert.equal(await decryptToken(row.access_token_cipher, validKey), 'ya29.mid-life');
  assert.equal(await decryptToken(row.refresh_token_cipher, validKey), '1//keep-refresh');
});

test('refresh failures report whether the account must reconnect', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const shared = {
    db,
    runtime: { tokenKey: validKey, providers: refreshProviders },
    workspaceId: 'default',
    now,
  };
  const isCode = (code, pattern) => (error) =>
    error instanceof PublishTokenError &&
    error.code === code &&
    (!pattern || pattern.test(error.message));

  const noRefresh = await seedTokenAccount(db, {
    refreshToken: null,
    expiresAt: now - 1,
    providerAccountId: 'UC_no_refresh',
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...shared,
        accountId: noRefresh.id,
        fetcher: async () => {
          throw new Error('should not call Google');
        },
      }),
    isCode('reauth_required', /expired/i),
  );

  const revoked = await seedTokenAccount(db, {
    refreshToken: '1//revoked',
    expiresAt: now - 1,
    providerAccountId: 'UC_revoked',
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...shared,
        accountId: revoked.id,
        fetcher: async () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
      }),
    isCode('reauth_required', /expired/i),
  );

  const down = await seedTokenAccount(db, {
    refreshToken: '1//down',
    expiresAt: now - 1,
    providerAccountId: 'UC_down',
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...shared,
        accountId: down.id,
        fetcher: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    isCode('refresh_failed'),
  );

  const reduced = await seedTokenAccount(db, {
    refreshToken: '1//reduced',
    expiresAt: now - 1,
    providerAccountId: 'UC_reduced',
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...shared,
        accountId: reduced.id,
        fetcher: async () =>
          Response.json({
            access_token: 'ya29.new',
            expires_in: 3600,
            scope: YOUTUBE_OAUTH_SCOPES[0],
          }),
      }),
    isCode('reauth_required'),
  );

  const unscoped = await seedTokenAccount(db, {
    refreshToken: '1//unscoped',
    expiresAt: now - 1,
    providerAccountId: 'UC_unscoped',
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...shared,
        accountId: unscoped.id,
        fetcher: async () =>
          Response.json({
            access_token: 'ya29.new',
            expires_in: 3600,
          }),
      }),
    isCode('reauth_required'),
  );

  const row = db.get('SELECT * FROM publish_accounts WHERE provider_account_id = ?', 'UC_reduced');
  assert.equal(await decryptToken(row.access_token_cipher, validKey), 'ya29.token');
  assert.equal(row.token_expires_at, now - 1);
  assert.equal(row.updated_at, now);
});

test('forceRefresh refreshes a still-valid stored token once', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const account = await seedTokenAccount(db, {
    accessToken: 'ya29.valid',
    refreshToken: '1//refresh',
    expiresAt: now + 3600_000,
    now,
  });
  let calls = 0;
  const result = await getPublishAccessToken({
    db,
    runtime: { tokenKey: validKey, providers: refreshProviders },
    workspaceId: 'default',
    accountId: account.id,
    now,
    forceRefresh: true,
    fetcher: async () => {
      calls += 1;
      return Response.json({
        access_token: 'ya29.forced',
        expires_in: 3600,
        scope: YOUTUBE_OAUTH_SCOPES.join(' '),
      });
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.refreshed, true);
  assert.equal(result.accessToken, 'ya29.forced');
});

test('YouTube upload sessions clean titles and reject non-Google upload links', async () => {
  assert.equal(cleanYouTubeTitle('  Best <clip>  '), 'Best clip');
  assert.equal(cleanYouTubeTitle('x'.repeat(150)).length, 100);
  assert.equal(cleanYouTubeTitle('   '), 'Untitled clip');

  const requests = [];
  const session = await createYouTubeUploadSession({
    accessToken: 'ya29.token',
    title: 'My <clip>',
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    fetcher: async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(null, {
        status: 200,
        headers: {
          location:
            'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc',
        },
      });
    },
  });
  assert.equal(
    session.sessionUrl,
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc',
  );
  assert.equal(JSON.parse(requests[0].init.body).snippet.title, 'My clip');
  assert.equal(requests[0].init.headers['X-Upload-Content-Type'], 'video/mp4');
  assert.equal(requests[0].init.headers['X-Upload-Content-Length'], '1024');

  const customRequests = [];
  await createYouTubeUploadSession({
    accessToken: 'ya29.token',
    title: 'Custom title',
    description: 'More info.\n\nSecond line.',
    privacy: 'public',
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    fetcher: async (url, init) => {
      customRequests.push({ url: String(url), init });
      return new Response(null, {
        status: 200,
        headers: {
          location:
            'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=custom',
        },
      });
    },
  });
  assert.deepEqual(JSON.parse(customRequests[0].init.body), {
    snippet: {
      title: 'Custom title',
      categoryId: '22',
      description: 'More info.\n\nSecond line.',
    },
    status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
  });

  await assert.rejects(
    () =>
      createYouTubeUploadSession({
        accessToken: 'ya29.token',
        title: 'Clip',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        fetcher: async () =>
          new Response(null, {
            status: 200,
            headers: { location: 'https://evil.example/upload/youtube/v3/videos' },
          }),
      }),
    (error) => error instanceof YouTubeUploadError && /valid upload link/i.test(error.message),
  );
});

test('TikTok uploads stay private by default and accept a public caption', async () => {
  const initBodies = [];
  const calls = [];
  const fetcher = async (input, init = {}) => {
    const url = String(input);
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
      calls.push('creator_info');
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
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/') {
      calls.push('init');
      initBodies.push(JSON.parse(String(init.body)));
      return Response.json({
        data: {
          publish_id: 'tt_publish_1',
          upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url.startsWith('https://open-upload.tiktokapis.com/video/')) {
      return new Response(null, { status: 201 });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/') {
      return Response.json({
        data: {
          status: 'PUBLISH_COMPLETE',
          publicaly_available_post_id: ['7150000000000000001'],
        },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const makeBody = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });

  await uploadTikTokVideo({
    accessToken: 'tt-access',
    title: 'My clip',
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    durationSeconds: 12.5,
    body: makeBody(),
    fetcher,
  });
  await uploadTikTokVideo({
    accessToken: 'tt-access',
    title: 'Public caption',
    privacy: 'public',
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    durationSeconds: 12.5,
    body: makeBody(),
    fetcher,
  });
  await uploadTikTokVideo({
    accessToken: 'tt-access',
    title: 'x'.repeat(2300),
    privacy: 'public',
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    durationSeconds: 12.5,
    body: makeBody(),
    fetcher,
  });

  assert.equal(calls[0], 'creator_info');
  assert.equal(calls[1], 'init');
  assert.equal(initBodies[0].post_info.title, 'My clip');
  assert.equal(initBodies[0].post_info.privacy_level, 'SELF_ONLY');
  assert.equal(initBodies[1].post_info.title, 'Public caption');
  assert.equal(initBodies[1].post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.equal(initBodies[2].post_info.title.length, 2200);
});

test('TikTok creator info blocks disallowed privacy and too-long clips before init', async () => {
  const makeBody = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
  const makeFetcher = (creatorData) => {
    const state = { initCalls: 0, lastInitBody: null };
    state.fetcher = async (input, init = {}) => {
      const url = String(input);
      if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
        return Response.json({ data: creatorData, error: { code: 'ok', message: '' } });
      }
      if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/') {
        state.initCalls += 1;
        state.lastInitBody = JSON.parse(String(init.body));
        return Response.json({
          data: {
            publish_id: 'tt_publish_2',
            upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
          },
          error: { code: 'ok', message: '' },
        });
      }
      if (url.startsWith('https://open-upload.tiktokapis.com/video/')) {
        return new Response(null, { status: 201 });
      }
      if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/') {
        return Response.json({
          data: {
            status: 'PUBLISH_COMPLETE',
            publicaly_available_post_id: ['7150000000000000002'],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    return state;
  };
  const base = {
    accessToken: 'tt-access',
    title: 'Clip',
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    durationSeconds: 30,
    body: makeBody(),
  };

  const privateOnly = makeFetcher({
    privacy_level_options: ['SELF_ONLY'],
    max_video_post_duration_sec: 60,
  });
  await assert.rejects(
    () => uploadTikTokVideo({ ...base, privacy: 'public', fetcher: privateOnly.fetcher }),
    (error) =>
      error instanceof PublishUploadError &&
      error.status === 400 &&
      error.keepClaim === false &&
      /does not allow public/i.test(error.message),
  );
  assert.equal(privateOnly.initCalls, 0);

  const shortLimit = makeFetcher({
    privacy_level_options: ['SELF_ONLY'],
    max_video_post_duration_sec: 20,
  });
  await assert.rejects(
    () => uploadTikTokVideo({ ...base, durationSeconds: 30, fetcher: shortLimit.fetcher }),
    (error) =>
      error instanceof PublishUploadError &&
      error.status === 400 &&
      /longer than TikTok allows/i.test(error.message),
  );
  assert.equal(shortLimit.initCalls, 0);

  const restricted = makeFetcher({
    privacy_level_options: ['SELF_ONLY'],
    comment_disabled: true,
    duet_disabled: true,
    stitch_disabled: false,
    max_video_post_duration_sec: 30,
  });
  await uploadTikTokVideo({ ...base, privacy: 'private', fetcher: restricted.fetcher });
  assert.equal(restricted.initCalls, 1);
  assert.equal(restricted.lastInitBody.post_info.privacy_level, 'SELF_ONLY');
  assert.equal(restricted.lastInitBody.post_info.disable_comment, true);
  assert.equal(restricted.lastInitBody.post_info.disable_duet, true);
  assert.equal(restricted.lastInitBody.post_info.disable_stitch, false);
});

test('TikTok creator privacy options map only to supported choices', () => {
  assert.deepEqual(
    mapTikTokPrivacyOptions([
      'PUBLIC_TO_EVERYONE',
      'SELF_ONLY',
      'MUTUAL_FOLLOW_FRIENDS',
      'FOLLOWER_OF_CREATOR',
    ]),
    [
      { value: 'private', label: 'Private (default)' },
      { value: 'public', label: 'Public' },
    ],
  );
  assert.deepEqual(mapTikTokPrivacyOptions(['PUBLIC_TO_EVERYONE']), [
    { value: 'public', label: 'Public' },
  ]);
  assert.deepEqual(mapTikTokPrivacyOptions(['SELF_ONLY']), [
    { value: 'private', label: 'Private (default)' },
  ]);
  assert.deepEqual(
    mapTikTokPrivacyOptions(['MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR']),
    [],
  );
});

test('TikTok uploads over 64 MB use floor chunk count and put the rest in the last chunk', async () => {
  const sizeBytes = 65 * 1024 * 1024;
  const initBodies = [];
  const uploads = [];
  const fetcher = async (input, init = {}) => {
    const url = String(input);
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
      return Response.json({
        data: {
          privacy_level_options: ['SELF_ONLY'],
          max_video_post_duration_sec: 300,
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/') {
      initBodies.push(JSON.parse(String(init.body)));
      return Response.json({
        data: {
          publish_id: 'tt_publish_chunks',
          upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url.startsWith('https://open-upload.tiktokapis.com/video/')) {
      uploads.push({
        range: init.headers['Content-Range'],
        length: init.body.byteLength,
      });
      return new Response(null, { status: 201 });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/') {
      return Response.json({
        data: {
          status: 'PUBLISH_COMPLETE',
          publicaly_available_post_id: ['7150000000000000003'],
        },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  let remaining = sizeBytes;
  const body = new ReadableStream({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const size = Math.min(remaining, 1024 * 1024);
      remaining -= size;
      controller.enqueue(new Uint8Array(size));
    },
  });

  await uploadTikTokVideo({
    accessToken: 'tt-access',
    title: 'Long clip',
    mimeType: 'video/mp4',
    sizeBytes,
    durationSeconds: 30,
    body,
    fetcher,
  });

  assert.equal(initBodies[0].source_info.chunk_size, 10 * 1024 * 1024);
  assert.equal(initBodies[0].source_info.total_chunk_count, 6);
  assert.deepEqual(
    uploads.map((upload) => upload.length),
    [
      10 * 1024 * 1024,
      10 * 1024 * 1024,
      10 * 1024 * 1024,
      10 * 1024 * 1024,
      10 * 1024 * 1024,
      15 * 1024 * 1024,
    ],
  );
  assert.equal(uploads[uploads.length - 1].range, `bytes 52428800-68157439/${sizeBytes}`);
});

test('TikTok, Instagram, and X keep polling through longer processing windows', async () => {
  let sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  const makeBody = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
  {
    let tiktokStatuses = 0;
    await assert.rejects(
      () =>
        uploadTikTokVideo({
          accessToken: 'tt-access',
          title: 'Pending clip',
          mimeType: 'video/mp4',
          sizeBytes: 1024,
          durationSeconds: 12,
          body: makeBody(),
          sleep,
          fetcher: async (input) => {
            const url = String(input);
            if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
              return Response.json({
                data: {
                  privacy_level_options: ['SELF_ONLY'],
                  max_video_post_duration_sec: 300,
                },
                error: { code: 'ok', message: '' },
              });
            }
            if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/') {
              return Response.json({
                data: {
                  publish_id: 'tt_pending',
                  upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
                },
                error: { code: 'ok', message: '' },
              });
            }
            if (url.startsWith('https://open-upload.tiktokapis.com/video/')) {
              return new Response(null, { status: 201 });
            }
            if (url === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/') {
              tiktokStatuses += 1;
              return Response.json({ data: { status: 'PROCESSING_UPLOAD' } });
            }
            throw new Error(`Unexpected fetch: ${url}`);
          },
        }),
      /still processing/i,
    );
    assert.equal(tiktokStatuses, TIKTOK_PROCESSING_POLL_ATTEMPTS);
    assert.equal(sleeps.length, TIKTOK_PROCESSING_POLL_ATTEMPTS - 1);
    assert.ok(sleeps.every((ms) => ms === TIKTOK_PROCESSING_POLL_INTERVAL_MS));

    sleeps = [];
    let instagramStatuses = 0;
    let instagramPublishes = 0;
    await assert.rejects(
      () =>
        uploadInstagramReel({
          accessToken: 'ig-access',
          igUserId: '17841400000000000',
          title: 'Pending reel',
          mimeType: 'video/mp4',
          sizeBytes: 1024,
          body: makeBody(),
          sleep,
          fetcher: async (input, init = {}) => {
            const url = String(input);
            const method = (init.method ?? 'GET').toUpperCase();
            if (url.endsWith('/media') && method === 'POST') {
              return Response.json({
                id: 'ig_pending',
                uri: 'https://rupload.facebook.com/ig-api-upload/v27.0/ig_pending',
              });
            }
            if (url.startsWith('https://rupload.facebook.com/ig-api-upload/')) {
              return Response.json({ success: true });
            }
            if (url.includes('?fields=status_code') && method === 'GET') {
              instagramStatuses += 1;
              return Response.json({ status_code: 'IN_PROGRESS' });
            }
            if (url.endsWith('/media_publish') && method === 'POST') {
              instagramPublishes += 1;
              return Response.json({ id: 'ig_should_not_publish' });
            }
            throw new Error(`Unexpected fetch: ${url} ${method}`);
          },
        }),
      /still processing/i,
    );
    assert.equal(instagramStatuses, INSTAGRAM_PROCESSING_POLL_ATTEMPTS);
    assert.equal(sleeps.length, INSTAGRAM_PROCESSING_POLL_ATTEMPTS - 1);
    assert.ok(sleeps.every((ms) => ms === INSTAGRAM_PROCESSING_POLL_INTERVAL_MS));
    assert.equal(instagramPublishes, 0);

    sleeps = [];
    let xStatuses = 0;
    let xTweets = 0;
    await assert.rejects(
      () =>
        uploadXVideo({
          accessToken: 'x-access',
          title: 'Pending post',
          mimeType: 'video/mp4',
          sizeBytes: 1024,
          body: makeBody(),
          sleep,
          fetcher: async (input, init = {}) => {
            const url = String(input);
            const method = (init.method ?? 'GET').toUpperCase();
            if (url === 'https://api.x.com/2/media/upload/initialize' && method === 'POST') {
              return Response.json({ data: { id: 'x_pending' } });
            }
            if (url.endsWith('/append') && method === 'POST') {
              return Response.json({ data: {} });
            }
            if (url.endsWith('/finalize') && method === 'POST') {
              return Response.json({
                data: {
                  id: 'x_pending',
                  processing_info: {
                    state: 'pending',
                    check_after_secs: 4,
                  },
                },
              });
            }
            if (url.startsWith('https://api.x.com/2/media/upload?command=STATUS') && method === 'GET') {
              xStatuses += 1;
              return Response.json({
                data: {
                  processing_info: {
                    state: 'in_progress',
                    check_after_secs: 3,
                  },
                },
              });
            }
            if (url === 'https://api.x.com/2/tweets' && method === 'POST') {
              xTweets += 1;
              return Response.json({ data: { id: 'x_should_not_post' } });
            }
            throw new Error(`Unexpected fetch: ${url} ${method}`);
          },
        }),
      /still processing/i,
    );
    assert.equal(xStatuses, X_PROCESSING_POLL_ATTEMPTS - 1);
    assert.equal(sleeps.length, X_PROCESSING_POLL_ATTEMPTS - 1);
    assert.equal(sleeps[0], 4_000);
    assert.ok(sleeps.slice(1).every((ms) => ms === 3_000));
    assert.equal(xTweets, 0);
  }
});

test('lost upload responses keep the claim so a retry cannot post twice', async () => {
  const makeBody = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
  const kept = (pattern) => (error) =>
    error instanceof PublishUploadError &&
    error.keepClaim === true &&
    pattern.test(error.message);

  await assert.rejects(
    () =>
      uploadYouTubeVideo({
        sessionUrl:
          'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=lost',
        accessToken: 'ya29.token',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        body: makeBody(),
        fetcher: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    kept(/check youtube/i),
  );

  await assert.rejects(
    () =>
      uploadYouTubeVideo({
        sessionUrl:
          'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=lost',
        accessToken: 'ya29.token',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        body: makeBody(),
        fetcher: async () => Response.json({ error: { code: 500 } }, { status: 500 }),
      }),
    kept(/check youtube/i),
  );

  await assert.rejects(
    () =>
      uploadYouTubeVideo({
        sessionUrl:
          'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=lost',
        accessToken: 'ya29.token',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        body: makeBody(),
        fetcher: async () => Response.json({ error: { code: 400 } }, { status: 400 }),
      }),
    (error) => error instanceof PublishUploadError && error.keepClaim === false,
  );

  const tiktokLost = async (input) => {
    const url = String(input);
    if (url === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
      return Response.json({
        data: {
          privacy_level_options: ['SELF_ONLY'],
          max_video_post_duration_sec: 300,
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url === 'https://open.tiktokapis.com/v2/post/publish/video/init/') {
      return Response.json({
        data: {
          publish_id: 'tt_publish_lost',
          upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=x',
        },
        error: { code: 'ok', message: '' },
      });
    }
    if (url.startsWith('https://open-upload.tiktokapis.com/video/')) {
      throw new TypeError('fetch failed');
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await assert.rejects(
    () =>
      uploadTikTokVideo({
        accessToken: 'tt-access',
        title: 'Lost clip',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        durationSeconds: 12,
        body: makeBody(),
        fetcher: tiktokLost,
      }),
    kept(/check tiktok/i),
  );
});

test('post details apply safe defaults and reject unsupported privacy', () => {
  const youtube = parsePublishPostDetails('youtube', null, 'My clip');
  assert.deepEqual(youtube, { caption: 'My clip', description: '', privacy: 'private' });
  const tiktok = parsePublishPostDetails('tiktok', undefined, 'My clip');
  assert.equal(tiktok.privacy, 'private');
  const instagram = parsePublishPostDetails('instagram', {}, 'My clip');
  assert.equal(instagram.privacy, null);
  const x = parsePublishPostDetails('x', { caption: 'x'.repeat(400) }, 'My clip');
  assert.equal(x.caption.length, 280);

  const custom = parsePublishPostDetails(
    'youtube',
    { caption: '  Launch clip  ', description: 'Line one.\n\n\nLine two.', privacy: 'unlisted' },
    'My clip',
  );
  assert.deepEqual(custom, {
    caption: 'Launch clip',
    description: 'Line one.\n\nLine two.',
    privacy: 'unlisted',
  });
  assert.equal(parsePublishPostDetails('youtube', { privacy: 'friends' }, 'My clip'), null);
  assert.equal(parsePublishPostDetails('tiktok', { privacy: 'unlisted' }, 'My clip'), null);
  assert.equal(parsePublishPostDetails('instagram', { privacy: 'public' }, 'My clip'), null);
  assert.equal(parsePublishPostDetails('x', { privacy: 'private' }, 'My clip'), null);
});

test('clip fit checks block bad shapes on Instagram and warn on TikTok', () => {
  assert.deepEqual(checkPublishClipFit({ provider: 'instagram', aspectRatio: '9:16' }), []);
  assert.deepEqual(
    checkPublishClipFit({ provider: 'instagram', aspectRatio: '9:16', mimeType: 'video/mp4' }),
    [],
  );
  assert.deepEqual(checkPublishClipFit({ provider: 'youtube', aspectRatio: '16:9' }), []);
  assert.deepEqual(checkPublishClipFit({ provider: 'x', aspectRatio: '4:5' }), []);
  const webmInstagram = checkPublishClipFit({
    provider: 'instagram',
    aspectRatio: '9:16',
    mimeType: 'video/webm',
  });
  assert.equal(webmInstagram.length, 1);
  assert.equal(webmInstagram[0].blocking, true);
  assert.match(webmInstagram[0].message, /MP4/);

  for (const aspectRatio of ['16:9', null]) {
    const instagram = checkPublishClipFit({ provider: 'instagram', aspectRatio });
    assert.equal(instagram.length, 1);
    assert.equal(instagram[0].blocking, true);
    assert.match(instagram[0].message, /9:16/);
  }

  const tiktok = checkPublishClipFit({ provider: 'tiktok', aspectRatio: '16:9' });
  assert.equal(tiktok.length, 1);
  assert.equal(tiktok[0].blocking, false);
  assert.match(tiktok[0].message, /9:16/);
});

test('unreadable stored tokens require reconnect', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const shared = {
    db,
    runtime: { tokenKey: validKey, providers: refreshProviders },
    workspaceId: 'default',
    now,
  };
  const isUnreadable = (error) =>
    error instanceof PublishTokenError &&
    error.code === 'reauth_required' &&
    /could not be opened/i.test(error.message);
  const noFetch = async () => {
    throw new Error('should not call Google');
  };

  const badAccess = await seedTokenAccount(db, {
    providerAccountId: 'UC_bad_access',
    now,
  });
  await db
    .prepare('UPDATE publish_accounts SET access_token_cipher = ? WHERE provider_account_id = ?')
    .bind('v1.bad.bad', 'UC_bad_access')
    .run();
  await assert.rejects(
    () => getPublishAccessToken({ ...shared, accountId: badAccess.id, fetcher: noFetch }),
    isUnreadable,
  );

  const badRefresh = await seedTokenAccount(db, {
    providerAccountId: 'UC_bad_refresh',
    expiresAt: now - 1,
    now,
  });
  await db
    .prepare('UPDATE publish_accounts SET refresh_token_cipher = ? WHERE provider_account_id = ?')
    .bind('v1.bad.bad', 'UC_bad_refresh')
    .run();
  await assert.rejects(
    () => getPublishAccessToken({ ...shared, accountId: badRefresh.id, fetcher: noFetch }),
    isUnreadable,
  );
});

test('refresh reports missing provider setup and accounts removed mid-refresh', async () => {
  const db = createFakeDb();
  const now = 1_700_000_000_000;
  const base = { db, workspaceId: 'default', now };
  const isCode = (code, pattern) => (error) =>
    error instanceof PublishTokenError &&
    error.code === code &&
    (!pattern || pattern.test(error.message));

  const unconfigured = await seedTokenAccount(db, {
    providerAccountId: 'UC_unconfigured',
    expiresAt: now - 1,
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...base,
        runtime: { tokenKey: validKey, providers: [] },
        accountId: unconfigured.id,
        fetcher: async () => {
          throw new Error('should not call Google');
        },
      }),
    isCode('not_available'),
  );

  const removed = await seedTokenAccount(db, {
    providerAccountId: 'UC_removed',
    expiresAt: now - 1,
    now,
  });
  await assert.rejects(
    () =>
      getPublishAccessToken({
        ...base,
        runtime: { tokenKey: validKey, providers: refreshProviders },
        accountId: removed.id,
        fetcher: async () => {
          await db.prepare('DELETE FROM publish_accounts WHERE id = ?').bind(removed.id).run();
          return Response.json({
            access_token: 'ya29.late',
            expires_in: 3600,
            scope: YOUTUBE_OAUTH_SCOPES.join(' '),
          });
        },
      }),
    isCode('reauth_required', /not found/i),
  );
});

test('OAuth popup result page escapes content and closes cleanly', () => {
  const errorHtml = buildPublishOAuthResultPage({
    ok: false,
    providerLabel: 'Instagram',
    message: 'Bad <script>alert(1)</script>',
    returnTo: '/studio?x=1',
    nonce: 'test-nonce',
  });
  assert.ok(!errorHtml.includes('<script>alert(1)</script>'));
  assert.ok(errorHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(errorHtml.includes('nonce="test-nonce"'));
  assert.ok(errorHtml.includes('href="/studio?x=1"'));
  assert.ok(errorHtml.includes('id="close"'));
  assert.ok(errorHtml.includes('<title>Instagram connection failed</title>'));
  assert.ok(errorHtml.includes('Could not connect Instagram.'));

  const okHtml = buildPublishOAuthResultPage({
    ok: true,
    providerLabel: 'TikTok',
    message: 'Connected as Test Channel.',
    returnTo: '/',
    nonce: 'test-nonce',
  });
  assert.ok(okHtml.includes('window.close()'));
  assert.ok(!okHtml.includes('id="close"'));
  assert.ok(okHtml.includes('href="/"'));
  assert.ok(okHtml.includes('<title>TikTok connected</title>'));
  assert.ok(okHtml.includes('TikTok is connected.'));
});

test('TikTok, Instagram, and X providers build authorize URLs and scope checks', async () => {
  const configured = getConfiguredPublishProviders({
    PUBLISH_YOUTUBE_CLIENT_ID: 'yt-id',
    PUBLISH_YOUTUBE_CLIENT_SECRET: 'yt-secret',
    PUBLISH_TIKTOK_CLIENT_KEY: 'tt-key',
    PUBLISH_TIKTOK_CLIENT_SECRET: 'tt-secret',
    PUBLISH_INSTAGRAM_CLIENT_ID: 'ig-id',
    PUBLISH_INSTAGRAM_CLIENT_SECRET: 'ig-secret',
    PUBLISH_INSTAGRAM_CONFIG_ID: 'ig-config',
    PUBLISH_X_CLIENT_ID: 'x-id',
    PUBLISH_X_CLIENT_SECRET: 'x-secret',
  });
  assert.deepEqual(
    configured.map((provider) => [provider.id, provider.label]),
    [
      ['youtube', 'YouTube'],
      ['tiktok', 'TikTok'],
      ['instagram', 'Instagram'],
      ['x', 'X'],
    ],
  );
  assert.equal(configured.find((provider) => provider.id === 'instagram')?.configId, 'ig-config');
  assert.deepEqual(
    getConfiguredPublishProviders({
      PUBLISH_INSTAGRAM_CLIENT_ID: 'ig-id',
      PUBLISH_INSTAGRAM_CLIENT_SECRET: 'ig-secret',
    }),
    [],
  );

  const verifier = 'a'.repeat(64);
  const challenge = await sha256Base64Url(verifier);
  const redirectUri = 'https://clutch.example/api/publish/oauth/callback';
  const tiktok = new URL(
    buildPublishAuthorizeUrl('tiktok', {
      clientId: 'tt-key',
      redirectUri,
      state: 'state-tt',
      codeChallenge: challenge,
    }),
  );
  assert.equal(tiktok.origin + tiktok.pathname, 'https://www.tiktok.com/v2/auth/authorize/');
  assert.equal(tiktok.searchParams.get('client_key'), 'tt-key');
  assert.equal(tiktok.searchParams.get('scope'), TIKTOK_OAUTH_SCOPES.join(','));
  assert.equal(tiktok.searchParams.get('response_type'), 'code');
  assert.equal(tiktok.searchParams.get('redirect_uri'), redirectUri);

  const instagram = new URL(
    buildPublishAuthorizeUrl('instagram', {
      clientId: 'ig-id',
      configId: 'ig-config',
      redirectUri,
      state: 'state-ig',
      codeChallenge: challenge,
    }),
  );
  assert.equal(
    instagram.origin + instagram.pathname,
    'https://www.facebook.com/v27.0/dialog/oauth',
  );
  assert.equal(instagram.searchParams.get('client_id'), 'ig-id');
  assert.equal(instagram.searchParams.get('config_id'), 'ig-config');
  assert.equal(instagram.searchParams.get('scope'), null);
  assert.equal(instagram.searchParams.get('response_type'), 'code');
  assert.equal(instagram.searchParams.get('display'), 'popup');
  assert.equal(instagram.searchParams.get('prompt'), 'login');
  assert.equal(instagram.searchParams.get('redirect_uri'), redirectUri);
  assert.throws(
    () =>
      buildPublishAuthorizeUrl('instagram', {
        clientId: 'ig-id',
        redirectUri,
        state: 'state-ig',
        codeChallenge: challenge,
      }),
    /not configured/i,
  );

  const x = new URL(
    buildPublishAuthorizeUrl('x', {
      clientId: 'x-id',
      redirectUri,
      state: 'state-x',
      codeChallenge: challenge,
    }),
  );
  assert.equal(x.origin + x.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(x.searchParams.get('client_id'), 'x-id');
  assert.equal(x.searchParams.get('scope'), X_OAUTH_SCOPES.join(' '));
  assert.equal(x.searchParams.get('code_challenge'), challenge);
  assert.equal(x.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(!x.toString().includes(verifier));

  assert.equal(hasPublishProviderScopes('tiktok', [...TIKTOK_OAUTH_SCOPES]), true);
  assert.equal(
    hasPublishProviderScopes('tiktok', ['user.info.basic', 'video.publish']),
    false,
  );
  assert.equal(hasPublishProviderScopes('tiktok', ['user.info.basic']), false);
  assert.equal(hasPublishProviderScopes('tiktok', []), false);
  assert.ok(TIKTOK_OAUTH_SCOPES.includes('user.info.profile'));
  assert.equal(hasPublishProviderScopes('instagram', [...INSTAGRAM_OAUTH_SCOPES]), true);
  assert.equal(hasPublishProviderScopes('instagram', ['instagram_basic']), false);
  assert.equal(hasPublishProviderScopes('instagram', []), false);
  assert.equal(hasPublishProviderScopes('x', [...X_OAUTH_SCOPES]), true);
  assert.equal(hasPublishProviderScopes('x', ['tweet.read', 'tweet.write']), false);
  assert.equal(hasPublishProviderScopes('x', []), false);
});

test('TikTok and X token refreshes use the right provider credentials', async () => {
  const now = 1_700_000_000_000;
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url) === 'https://open.tiktokapis.com/v2/oauth/token/') {
      return Response.json({
        access_token: 'tt-new',
        refresh_token: 'tt-new-refresh',
        expires_in: 7200,
        scope: 'user.info.basic,user.info.profile,video.publish',
      });
    }
    return Response.json({
      access_token: 'x-new',
      refresh_token: 'x-new-refresh',
      expires_in: 7200,
      scope: X_OAUTH_SCOPES.join(' '),
    });
  };

  const tiktok = await refreshPublishProviderToken('tiktok', {
    refreshToken: 'tt-old-refresh',
    clientId: 'tt-key',
    clientSecret: 'tt-secret',
    fetcher,
    now,
  });
  assert.equal(tiktok.accessToken, 'tt-new');
  assert.equal(tiktok.refreshToken, 'tt-new-refresh');
  assert.equal(tiktok.expiresAt, now + 7200_000);
  assert.deepEqual(tiktok.scopes, ['user.info.basic', 'user.info.profile', 'video.publish']);
  assert.equal(requests[0].url, 'https://open.tiktokapis.com/v2/oauth/token/');
  assert.equal(requests[0].init.body.get('client_key'), 'tt-key');
  assert.equal(requests[0].init.body.get('client_secret'), 'tt-secret');
  assert.equal(requests[0].init.body.get('grant_type'), 'refresh_token');
  assert.equal(requests[0].init.body.get('refresh_token'), 'tt-old-refresh');

  const x = await refreshPublishProviderToken('x', {
    refreshToken: 'x-old-refresh',
    clientId: 'x-id',
    clientSecret: 'x-secret',
    fetcher,
    now,
  });
  assert.equal(x.accessToken, 'x-new');
  assert.equal(x.refreshToken, 'x-new-refresh');
  assert.equal(x.expiresAt, now + 7200_000);
  assert.equal(requests[1].url, 'https://api.x.com/2/oauth2/token');
  assert.equal(
    requests[1].init.headers.Authorization,
    `Basic ${Buffer.from('x-id:x-secret').toString('base64')}`,
  );
  assert.equal(requests[1].init.body.get('grant_type'), 'refresh_token');
  assert.equal(requests[1].init.body.get('refresh_token'), 'x-old-refresh');
});

test('recovery links accept only full TikTok, Instagram, and X post URLs', () => {
  assert.deepEqual(
    parsePublishedPostUrl('tiktok', 'https://www.tiktok.com/@creator/video/7150000000000000123?is_from_webapp=1', {
      handle: '@creator',
    }),
    {
      videoId: '7150000000000000123',
      videoUrl: 'https://www.tiktok.com/@creator/video/7150000000000000123',
    },
  );
  assert.deepEqual(parsePublishedPostUrl('tiktok', 'https://www.tiktok.com/video/7150000000000000123'), {
    videoId: '7150000000000000123',
    videoUrl: 'https://www.tiktok.com/video/7150000000000000123',
  });
  assert.equal(parsePublishedPostUrl('tiktok', 'https://vm.tiktok.com/ZM123456/'), null);
  assert.equal(parsePublishedPostUrl('tiktok', 'https://evil.example/@creator/video/7150000000000000123'), null);
  assert.equal(parsePublishedPostUrl('tiktok', 'http://www.tiktok.com/@creator/video/7150000000000000123'), null);

  assert.deepEqual(parsePublishedPostUrl('instagram', 'https://www.instagram.com/reel/ABC123xyz/?igsh=abc'), {
    videoId: 'ABC123xyz',
    videoUrl: 'https://www.instagram.com/reel/ABC123xyz/',
  });
  assert.deepEqual(parsePublishedPostUrl('instagram', 'https://instagram.com/p/ABC123xyz/'), {
    videoId: 'ABC123xyz',
    videoUrl: 'https://www.instagram.com/p/ABC123xyz/',
  });
  assert.equal(parsePublishedPostUrl('instagram', 'https://m.instagram.com/reel/ABC123xyz/'), null);
  assert.equal(parsePublishedPostUrl('instagram', 'https://www.instagram.com/stories/ABC123xyz/'), null);

  assert.deepEqual(parsePublishedPostUrl('x', 'https://twitter.com/creator/status/1234567890123456789?s=20'), {
    videoId: '1234567890123456789',
    videoUrl: 'https://x.com/i/web/status/1234567890123456789',
  });
  assert.deepEqual(parsePublishedPostUrl('x', 'https://x.com/i/web/status/1234567890123456789'), {
    videoId: '1234567890123456789',
    videoUrl: 'https://x.com/i/web/status/1234567890123456789',
  });
  assert.equal(parsePublishedPostUrl('x', 'https://x.com/creator/status/abc'), null);
  assert.equal(parsePublishedPostUrl('x', 'https://evil.example/creator/status/1234567890123456789'), null);
  assert.equal(parsePublishedPostUrl('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
});
