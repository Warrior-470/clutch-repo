# Publish hosted smoke test plan

Use this plan to test real Publish OAuth and posting on the hosted app. Run it
with dedicated test accounts before a release or after a provider change.

CI runs the mocked browser test with `npm run test:publish:browser`. This plan
covers the steps that CI cannot cover: real provider consent screens, real
uploads, real post visibility, and stored data in hosted D1 and R2.

## Scope

Check these items for each provider you configure:

- OAuth connect, cancel, reconnect, and token storage.
- Clip upload to hosted storage.
- Posting with the selected caption/title/text, YouTube description, and
  privacy.
- Duplicate blocking and cross-posting.
- Publish history details and post links.
- Account removal and cleanup.

Do not use a main or brand account. Do not put client secrets, tokens, or
password values in logs, screenshots, tickets, or this document.

## Test data

Prepare these files before the run:

- One 9:16 clip, MP4 or WebM, 5 to 120 seconds, under 95 MB.
- One non-9:16 clip, such as 16:9, for the fit check.
- A unique post text that includes the date and time, for example
  `Clutch smoke test 2026-12-23 14:30`.

Use a fresh browser profile or private window. Sign in to the provider with the
test account when the consent popup opens.

## Clutch preview site checklist

The Clutch preview site is `https://clutch-9s2bbi-preview.freebuff.site`. It
already has `DB` and `FILES`. Do not put secrets in chat, tickets, logs, or this
document.

1. **Turn on Basic Auth.** In Freebuff, open **Sites**, select **Clutch**, switch
to the **Preview** environment, and add `CLUTCH_ACCESS_PASSWORD` and
`CLUTCH_REQUIRE_AUTH=1` in **Secrets**. Add `CLUTCH_ACCESS_USER` only if you
want a user name other than `clutch`. Publish stays off without Basic Auth.
2. **Add the token key.** In the same **Secrets** list, add `PUBLISH_TOKEN_KEY`.
Use a valid 32-byte base64 key. Generate one with
`openssl rand -base64 32`. Keep it stable during the run.
3. **Check the switch.** Leave `PUBLISH_ENABLED` unset, or set it to `1`. Do
not set it to `0`, `false`, `off`, or `no`. Set
`PUBLISH_REDIRECT_BASE=https://clutch-9s2bbi-preview.freebuff.site` only if the
callback origin differs from the preview origin.
4. **Add one provider.** In the same **Secrets** list, add both host settings
for at least one provider. Add the exact callback URL to that provider's app
too.
5. **Prepare a test account.** Add the account to test users, a sandbox, or an
app tester role when the provider console requires it.
6. **Rerun preflight.** Set `CLUTCH_ACCESS_USER` (optional) and
`CLUTCH_ACCESS_PASSWORD` in your shell, then run
`npm run smoke:publish:preflight -- https://clutch-9s2bbi-preview.freebuff.site`.
Check that the script reports HTTP 401 without credentials,
`Publish enabled: yes`, and lists the provider.

### Preview callback URLs and provider needs

| Provider | Callback URL | Host settings | Provider app needs |
| --- | --- | --- | --- |
| YouTube | `https://clutch-9s2bbi-preview.freebuff.site/api/publish/oauth/youtube/callback` | `PUBLISH_YOUTUBE_CLIENT_ID`, `PUBLISH_YOUTUBE_CLIENT_SECRET` | Google Cloud project with the YouTube Data API enabled. OAuth web client with the exact callback URL. Scopes: `youtube.upload`, `youtube.readonly`. A test Google account with channel upload access; add it as a test user if the consent screen is in testing mode. |
| TikTok | `https://clutch-9s2bbi-preview.freebuff.site/api/publish/oauth/tiktok/callback` | `PUBLISH_TIKTOK_CLIENT_KEY`, `PUBLISH_TIKTOK_CLIENT_SECRET` | TikTok developer app with Login Kit and Content Posting API. Exact callback URL. Scopes: `user.info.basic`, `user.info.profile`, `video.publish`. Test account added as a test user or in the sandbox if needed. Unaudited apps may limit posts to private. |
| Instagram | `https://clutch-9s2bbi-preview.freebuff.site/api/publish/oauth/instagram/callback` | `PUBLISH_INSTAGRAM_CLIENT_ID`, `PUBLISH_INSTAGRAM_CLIENT_SECRET`, `PUBLISH_INSTAGRAM_CONFIG_ID` | Meta app with Facebook Login for Business, the Instagram API with Unified Login, and an Instagram Login compatible configuration. Use the Meta app ID and secret, not the Instagram app ID and secret. Exact callback URL in the configuration. Permissions in the configuration: `instagram_basic`, `instagram_content_publish`. Use a test business portfolio with an Instagram professional account. |
| X | `https://clutch-9s2bbi-preview.freebuff.site/api/publish/oauth/x/callback` | `PUBLISH_X_CLIENT_ID`, `PUBLISH_X_CLIENT_SECRET` | X developer app with OAuth 2.0 user authentication and write access. Exact callback URL. Scopes: `tweet.read`, `tweet.write`, `users.read`, `offline.access`, `media.write`. Confirm the API plan allows media upload and post creation. Use a dedicated test account. |

## Host setup

Deploy the commit under test to the hosted Workers app with real `DB` (D1) and
`FILES` (R2) bindings. Do not use the local Node build: Publish is hidden in
local export mode.

Set these values in the hosting dashboard or Worker secret store:

| Setting | Value |
| --- | --- |
| `CLUTCH_ACCESS_PASSWORD` | Required. Basic Auth password for the host. |
| `CLUTCH_REQUIRE_AUTH` | `1` or `true`. Keeps the host locked when the password is missing. |
| `CLUTCH_ACCESS_USER` | Optional Basic Auth user. Default `clutch`. |
| `PUBLISH_TOKEN_KEY` | 32 random bytes, base64. Generate with `openssl rand -base64 32`. Keep it stable during the run. |
| `PUBLISH_ENABLED` | Unset, `1`, or `true`. Do not set `0`, `false`, `off`, or `no`. |
| `PUBLISH_REDIRECT_BASE` | Public HTTPS origin, for example `https://clutch.example.com`. Set this when the callback origin differs from the request origin. |
| Provider credentials | All values for each provider you test. Instagram also needs `PUBLISH_INSTAGRAM_CONFIG_ID`. See the provider table below. |

Publish is enabled only when `DB`, `FILES`, Basic Auth
(`CLUTCH_ACCESS_PASSWORD` and `CLUTCH_REQUIRE_AUTH=1`), a valid
`PUBLISH_TOKEN_KEY`, and at least one complete provider credential set are
present. Basic Auth also protects the hosted app and Publish routes.

The app creates or migrates the `publish_*` tables in D1 on the first Publish
request. Check the Worker logs for schema errors after the first check.

### Provider setup

Use these callback URLs:

`https://<host>/api/publish/oauth/<provider>/callback`

| Provider | Host settings | Scopes or permissions used by the app | Test account needs |
| --- | --- | --- | --- |
| YouTube | `PUBLISH_YOUTUBE_CLIENT_ID`, `PUBLISH_YOUTUBE_CLIENT_SECRET` | `youtube.upload`, `youtube.readonly` | A Google Cloud OAuth web client with the YouTube Data API enabled. Add the exact callback URI. Add the test Google account as a test user if the consent screen is in testing mode. Use a channel with upload access. |
| TikTok | `PUBLISH_TIKTOK_CLIENT_KEY`, `PUBLISH_TIKTOK_CLIENT_SECRET` | `user.info.basic`, `user.info.profile`, `video.publish` | A TikTok developer app with Login Kit and Content Posting API. Add the exact callback URI. Add the test account to the app's test users or sandbox if required. Unaudited apps may limit posts to private. |
| Instagram | `PUBLISH_INSTAGRAM_CLIENT_ID`, `PUBLISH_INSTAGRAM_CLIENT_SECRET`, `PUBLISH_INSTAGRAM_CONFIG_ID` | `instagram_basic`, `instagram_content_publish` | A Meta app with Facebook Login for Business and the Instagram API with Unified Login. Create an Instagram Login compatible configuration with the exact callback URI and those permissions. Use the Meta app ID and secret. Use a test business portfolio with an Instagram professional account. |
| X | `PUBLISH_X_CLIENT_ID`, `PUBLISH_X_CLIENT_SECRET` | `tweet.read`, `tweet.write`, `users.read`, `offline.access`, `media.write` | An X developer app with OAuth 2.0 and write access. Add the exact callback URI. Confirm the API plan allows media upload and post creation. Use a dedicated test account. |

Console labels can change. Match the callback URL and scopes above to what the
code sends.

## Run procedure

### 1. Pre-flight

1. Set `CLUTCH_ACCESS_USER` (or use the default `clutch`) and
   `CLUTCH_ACCESS_PASSWORD` in your shell. Basic Auth is required. Run the
   preflight script from the repo:

   ```sh
   CLUTCH_HOSTED_URL=https://<host> npm run smoke:publish:preflight
   ```

   The script first checks that `GET /api/publish/status` returns 401 without
   credentials. Then it calls the same endpoint with Basic Auth, lists the
   configured providers, and warns about missing or incomplete `PUBLISH_*`
   setting names in your shell. It never prints values. It exits with an error
   when the host does not require Basic Auth, when Publish is off, or when no
   provider is ready. Export the host settings in your shell if you want the
   script to check the token key shape and complete provider pairs.
2. Open the hosted app in a fresh browser profile. Sign in with Basic Auth.
3. Check that the Publish panel is visible only after a clip export. Confirm the
   title and controls load without console errors.
4. Open the Worker logs and confirm no token, secret, or authorization code is
   printed.

### 2. OAuth connect

Repeat for each configured provider.

1. In the Publish panel, click **Connect <Provider>**.
2. A popup opens the provider consent page. Sign in with the provider's test
   account.
3. Approve all requested scopes. The callback page must show
   `Connected as <name>. You can close this window and upload your clip.`
4. Close the popup. The account must appear in the Publish panel with the
   expected name and handle.
5. Run the cancel case once: click **Connect <Provider>** again, deny access,
   and confirm the popup shows a cancellation message. Confirm no duplicate
   account appears.
6. If you have D1 access, check `publish_accounts` for the test row. Confirm
   `access_token_cipher` and `refresh_token_cipher` contain ciphertext, not a
   readable token. Do not print full values.
7. Optional: if the provider expires tokens quickly, wait for expiry and post
   once to confirm refresh works. If refresh fails, the app should ask for a
   new connection.

### 3. Upload the clip

1. Export the 9:16 test clip in Clutch.
2. Open **Publish** for that clip.
3. Select one connected test account and click **Upload clip**.
4. Wait for the target picker. Check that the uploaded clip title appears and
   that the connected unposted accounts are available as targets.
5. Try the 16:9 clip on a separate export. Confirm:
   - Instagram shows a blocking fit message and cannot be posted.
   - TikTok shows a non-blocking warning and can still be posted.
   - YouTube and X add no clip-shape warning.

### 4. Post and verify

For each provider, select one target at a time unless you are testing
cross-posting.

1. Enter the unique text in the provider field:
   - YouTube: **Title** and optional **Description**.
   - TikTok: **Caption**.
   - Instagram: **Caption**.
   - X: **Post text**.
2. Check the privacy default:
   - YouTube: **Private (default)**.
   - TikTok: **Private (default)** when the account allows it. Otherwise, choose a privacy level the panel shows and confirm it before posting.
   - Instagram and X: **Uses the account privacy setting**.
3. Click the post button. Wait for the UI to show the post as complete and
   show the post link.
4. Open the link and verify on the provider:
   - The post exists on the test account.
   - The title, caption, and description match the entered text.
   - Visibility is private by default on YouTube. On TikTok, use a privacy
     level the account allows; Clutch selects Private when it is available.
     Use the account privacy for Instagram and X.
5. Check **Publish history**:
   - The entry shows **Posted**, the provider, account, text, and link.
   - For YouTube, the description and privacy also appear.
   - Reload the page. The history entry must remain.
6. Duplicate check: return to the same uploaded clip. Confirm the account is
   marked **Posted** and cannot be selected again. Confirm the API rejects a
   second post for the same clip and account.
7. Cross-post check: if two test accounts are connected, upload one fresh clip
   and post it to both. Confirm both posts succeed and history has one entry
   for each account.
8. Failure and recovery check: do not force a failure on purpose. If a real
   upload fails or times out, follow the UI prompt. Check the provider first.
   Save the post record or use **Retry** from history, and confirm the saved
   caption, description, and privacy are reused. Never post the same clip
   again until you confirm it is absent on the provider.

### 5. Cleanup

1. Delete the smoke-test posts in each provider's UI.
2. In Clutch, click **Remove** for each test account. This calls
   `DELETE /api/publish/accounts?id=<id>` and removes the stored account.
3. Revoke the app connection in each provider's security settings.
4. If the test used a dedicated staging database and bucket, clear the test
   rows in `publish_accounts`, `publish_clips`, `publish_posts`, and
   `publish_history`, and delete the matching `publish/clips/` objects in R2.
   Do not clear shared production data.

## Acceptance criteria

The smoke test passes when all of these are true for every configured provider:

- OAuth connects with the required scopes, cancel does not add an account, and
  tokens are stored encrypted.
- A 9:16 clip uploads and posts from the hosted app.
- The post link opens a real post on the test account.
- Caption/title, YouTube description, and privacy match the selected values.
- Duplicate posting is blocked, and cross-posting works when tested.
- History shows the saved details and keeps them after reload.
- Worker logs contain no secrets and no unhandled errors.

## Results record

Fill one row per provider for each run. Do not include secrets.

| Date | Commit | Host | Provider | Test account | Connect | Upload | Post | Privacy | Link | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | | YouTube | | | | | | | |
| | | | TikTok | | | | | | | |
| | | | Instagram | | | | | | | |
| | | | X | | | | | | | |
