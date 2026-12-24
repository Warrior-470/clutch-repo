/**
 * Hosted Publish smoke test preflight.
 *
 * Publish requires Basic Auth on the host. The script first checks that
 * GET /api/publish/status returns 401 without credentials, then calls the
 * same endpoint with Basic Auth, lists the configured providers, and checks
 * the shell for host setting names. It warns when values are missing or
 * incomplete. Values and credentials are never printed.
 *
 * Run:
 *   CLUTCH_ACCESS_PASSWORD=... CLUTCH_HOSTED_URL=https://<host> npm run smoke:publish:preflight
 *   CLUTCH_ACCESS_PASSWORD=... npm run smoke:publish:preflight -- https://<host>
 *
 * Env:
 *   CLUTCH_HOSTED_URL         default https://clutch-9s2bbi-preview.freebuff.site
 *   CLUTCH_ACCESS_USER        Basic Auth user (default: clutch)
 *   CLUTCH_ACCESS_PASSWORD    required Basic Auth password
 *   CLUTCH_REQUIRE_AUTH       set to 1 in this shell to match the host (checked as a warning)
 *   PUBLISH_*                 optional host settings to check in this shell
 */
const DEFAULT_HOSTED_URL = 'https://clutch-9s2bbi-preview.freebuff.site';
const REQUEST_TIMEOUT_MS = 20_000;

const PROVIDER_SETTINGS = [
  {
    id: 'youtube',
    label: 'YouTube',
    idVar: 'PUBLISH_YOUTUBE_CLIENT_ID',
    secretVar: 'PUBLISH_YOUTUBE_CLIENT_SECRET',
  },
  {
    id: 'tiktok',
    label: 'TikTok',
    idVar: 'PUBLISH_TIKTOK_CLIENT_KEY',
    secretVar: 'PUBLISH_TIKTOK_CLIENT_SECRET',
  },
  {
    id: 'instagram',
    label: 'Instagram',
    idVar: 'PUBLISH_INSTAGRAM_CLIENT_ID',
    secretVar: 'PUBLISH_INSTAGRAM_CLIENT_SECRET',
    extraVar: 'PUBLISH_INSTAGRAM_CONFIG_ID',
  },
  {
    id: 'x',
    label: 'X',
    idVar: 'PUBLISH_X_CLIENT_ID',
    secretVar: 'PUBLISH_X_CLIENT_SECRET',
  },
];

const PROVIDER_LABELS = Object.fromEntries(
  PROVIDER_SETTINGS.map((provider) => [provider.id, provider.label]),
);

function cleanLabel(value, maxLength = 60) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function isValidPublishKey(value) {
  const trimmed = value.trim();
  if (!trimmed || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return false;
  const standard = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  try {
    return atob(padded).length === 32;
  } catch {
    return false;
  }
}

function parseBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Hosted URL is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Hosted URL must start with http:// or https://.');
  }
  if (url.username || url.password) {
    throw new Error(
      'Do not put credentials in the URL. Use CLUTCH_ACCESS_USER and CLUTCH_ACCESS_PASSWORD.',
    );
  }
  if (url.search || url.hash) {
    throw new Error('Hosted URL must not include a query string or hash.');
  }
  return {
    baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
    protocol: url.protocol,
    hostname: url.hostname,
  };
}

function authHeaders(authenticated) {
  const headers = { Accept: 'application/json' };
  if (!authenticated) return headers;
  const password = process.env.CLUTCH_ACCESS_PASSWORD;
  if (password) {
    const user = process.env.CLUTCH_ACCESS_USER?.trim() || 'clutch';
    headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
  }
  return headers;
}

async function fetchStatus(baseUrl, authenticated = true) {
  let response;
  try {
    response = await fetch(`${baseUrl}/api/publish/status`, {
      cache: 'no-store',
      headers: authHeaders(authenticated),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`GET /api/publish/status timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    const code =
      error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause
        ? String(error.cause.code)
        : '';
    throw new Error(
      `Could not reach the host${code ? ` (${code})` : ''}. Check the URL and network.`,
    );
  }
  return response;
}

function parseStatus(payload) {
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    typeof payload.enabled !== 'boolean' ||
    !Array.isArray(payload.providers)
  ) {
    throw new Error('Status response did not match { enabled, providers }.');
  }
  const providers = [];
  const seen = new Set();
  for (const item of payload.providers) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error('Status response has an invalid provider entry.');
    }
    const id = cleanLabel(item.id, 40);
    if (seen.has(id)) continue;
    seen.add(id);
    const label = cleanLabel(item.label, 60) || PROVIDER_LABELS[id] || id;
    providers.push({ id, label });
  }
  return { enabled: payload.enabled, providers };
}

function checkLocalHostSettings(hostStatus) {
  const warnings = [];
  const requireAuth = (process.env.CLUTCH_REQUIRE_AUTH ?? '').trim().toLowerCase();
  if (requireAuth !== '1' && requireAuth !== 'true') {
    warnings.push(
      'CLUTCH_REQUIRE_AUTH is not set to 1 here. Set CLUTCH_ACCESS_PASSWORD and CLUTCH_REQUIRE_AUTH=1 on the host. Publish stays off without Basic Auth.',
    );
  }
  const tokenKey = process.env.PUBLISH_TOKEN_KEY?.trim();
  if (!tokenKey) {
    warnings.push('PUBLISH_TOKEN_KEY is not set here. The host needs a valid 32-byte base64 key.');
  } else if (!isValidPublishKey(tokenKey)) {
    warnings.push('PUBLISH_TOKEN_KEY is set here but is not a valid 32-byte base64 key.');
  }

  const flag = (process.env.PUBLISH_ENABLED ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off' || flag === 'no') {
    warnings.push('PUBLISH_ENABLED is set to a kill-switch value here. Publish stays off with that value.');
  }

  const redirectBase = process.env.PUBLISH_REDIRECT_BASE?.trim();
  if (!redirectBase) {
    warnings.push(
      'PUBLISH_REDIRECT_BASE is not set here. Set it on the host if the public origin differs from the Worker origin.',
    );
  } else {
    let validRedirect = false;
    try {
      const url = new URL(redirectBase);
      validRedirect = url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
      validRedirect = false;
    }
    if (!validRedirect) {
      warnings.push('PUBLISH_REDIRECT_BASE is set here but is not a full http(s) URL.');
    }
  }

  let completeProviders = 0;
  for (const provider of PROVIDER_SETTINGS) {
    const idValue = process.env[provider.idVar]?.trim();
    const secretValue = process.env[provider.secretVar]?.trim();
    const extraValue = provider.extraVar ? process.env[provider.extraVar]?.trim() : undefined;
    if (idValue && secretValue && (!provider.extraVar || extraValue)) {
      completeProviders += 1;
      if (hostStatus.enabled && !hostStatus.providers.some((item) => item.id === provider.id)) {
        warnings.push(
          `${provider.idVar} and ${provider.secretVar} are set here, but the host status does not list ${provider.label}.`,
        );
      }
    } else if (provider.extraVar && idValue && secretValue && !extraValue) {
      warnings.push(
        `${provider.extraVar} is missing here (${provider.idVar} and ${provider.secretVar} are set).`,
      );
    } else if (idValue) {
      warnings.push(`${provider.secretVar} is missing here (${provider.idVar} is set).`);
    } else if (secretValue) {
      warnings.push(`${provider.idVar} is missing here (${provider.secretVar} is set).`);
    }
  }
  if (completeProviders === 0) {
    warnings.push('No complete provider settings are set here. The host needs at least one provider.');
  }

  return warnings;
}

function printUsage() {
  console.log('Usage: CLUTCH_ACCESS_PASSWORD=... CLUTCH_HOSTED_URL=https://<host> npm run smoke:publish:preflight');
  console.log('   or: CLUTCH_ACCESS_PASSWORD=... npm run smoke:publish:preflight -- https://<host>');
  console.log('');
  console.log('Required env: CLUTCH_ACCESS_PASSWORD for Basic Auth (the host must require auth).');
  console.log('Optional env: CLUTCH_ACCESS_USER (default: clutch), CLUTCH_REQUIRE_AUTH=1 to match the host.');
  console.log('Optional: export PUBLISH_* host settings to check names and pairs in this shell.');
  console.log('Values are never printed.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }
  const unknownFlag = args.find((arg) => arg.startsWith('-'));
  if (unknownFlag) throw new Error(`Unknown option. Run with --help for usage.`);
  const urlArg = args[0];
  const parsedUrl = parseBaseUrl(urlArg || process.env.CLUTCH_HOSTED_URL || DEFAULT_HOSTED_URL);
  const { baseUrl } = parsedUrl;

  const warnings = [];
  if (
    parsedUrl.protocol === 'http:' &&
    parsedUrl.hostname !== 'localhost' &&
    parsedUrl.hostname !== '127.0.0.1'
  ) {
    warnings.push('This host uses http://. Hosted Publish OAuth needs HTTPS for secure cookies.');
  }

  if (!process.env.CLUTCH_ACCESS_PASSWORD?.trim()) {
    throw new Error(
      'CLUTCH_ACCESS_PASSWORD is required. Publish only runs when the host requires Basic Auth. Set CLUTCH_ACCESS_USER too if the host uses another user name.',
    );
  }

  console.log(`Hosted Publish preflight: ${baseUrl}`);
  const unauthenticated = await fetchStatus(baseUrl, false);
  console.log(`Auth check: HTTP ${unauthenticated.status} without credentials`);
  if (unauthenticated.status !== 401) {
    if (unauthenticated.status === 200) {
      throw new Error(
        'Host did not require Basic Auth. Set CLUTCH_ACCESS_PASSWORD and CLUTCH_REQUIRE_AUTH=1 on the host before adding Publish secrets.',
      );
    }
    throw new Error(
      `Expected HTTP 401 without credentials, got HTTP ${unauthenticated.status}. Check the host auth settings.`,
    );
  }

  const response = await fetchStatus(baseUrl);
  console.log(`Status endpoint: HTTP ${response.status}`);

  if (response.status === 401) {
    throw new Error(
      'Host returned 401 with these credentials. Check CLUTCH_ACCESS_USER and CLUTCH_ACCESS_PASSWORD here, and check that Basic Auth is set on the host.',
    );
  }
  if (!response.ok) {
    let detail = '';
    const text = await response.text().catch(() => '');
    try {
      const body = JSON.parse(text);
      if (body && typeof body.error === 'string') detail = `: ${cleanLabel(body.error, 120)}`;
    } catch {
      // Keep the message short and avoid printing HTML or arbitrary bodies.
    }
    throw new Error(`GET /api/publish/status returned HTTP ${response.status}${detail}.`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('GET /api/publish/status did not return JSON.');
  }
  const hostStatus = parseStatus(payload);

  console.log(`Publish enabled: ${hostStatus.enabled ? 'yes' : 'no'}`);
  const providerList = hostStatus.providers.map((item) => `${item.label} (${item.id})`);
  console.log(
    `Configured providers (${providerList.length}): ${providerList.length > 0 ? providerList.join(', ') : 'none'}`,
  );

  warnings.push(...checkLocalHostSettings(hostStatus));

  console.log('');
  console.log('Host settings in this shell (names only; values are never printed):');
  if (warnings.length === 0) {
    console.log('OK    No missing or incomplete Publish settings found in this shell.');
  } else {
    for (const warning of warnings) console.log(`WARN  ${warning}`);
  }

  let failed = false;
  if (!hostStatus.enabled) {
    console.error('');
    console.error('FAIL  Publish is not enabled on this host.');
    console.error(
      '      Check DB and FILES bindings, Basic Auth (CLUTCH_ACCESS_PASSWORD and CLUTCH_REQUIRE_AUTH=1), PUBLISH_TOKEN_KEY, PUBLISH_ENABLED, and at least one complete provider setup.',
    );
    failed = true;
  } else if (hostStatus.providers.length === 0) {
    console.error('');
    console.error('FAIL  Publish reports enabled, but no providers are configured.');
    failed = true;
  }

  console.log('');
  if (failed) {
    process.exitCode = 1;
  } else {
    console.log(
      warnings.length > 0
        ? `PASS  Publish preflight passed with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}. Review the host settings before the smoke test.`
        : 'PASS  Publish preflight passed.',
    );
  }
}

main().catch((error) => {
  console.error(`FAIL  ${error instanceof Error ? error.message : 'Preflight failed.'}`);
  process.exitCode = 1;
});
