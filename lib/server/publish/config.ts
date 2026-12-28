import type { NextRequest } from 'next/server';
import type { PublishStatus } from '@/lib/publish';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { isSameOriginRequest } from '@/lib/server/request';
import { isValidPublishKey } from './crypto';
import {
  getConfiguredPublishProviders,
  type ConfiguredPublishProvider,
  type PublishProviderValues,
} from './providers';
import type { PublishDb, PublishFiles } from './store';

/** One workspace behind the existing Basic Auth gate. Add user accounts later for multi-tenant use. */
export const PUBLISH_WORKSPACE_ID = 'default';

export interface PublishSettingsValues extends PublishProviderValues {
  PUBLISH_ENABLED?: string;
  PUBLISH_TOKEN_KEY?: string;
  PUBLISH_REDIRECT_BASE?: string;
  CLUTCH_ACCESS_PASSWORD?: string;
  CLUTCH_REQUIRE_AUTH?: string;
}

export type PublishUnavailableReason = 'local' | 'disabled' | 'auth' | 'config';

export interface PublishRuntime {
  enabled: boolean;
  reason: PublishUnavailableReason | null;
  db: PublishDb | null;
  files: PublishFiles | null;
  tokenKey: string | null;
  providers: ConfiguredPublishProvider[];
  redirectBase: string | null;
}

const LOCAL_RUNTIME: PublishRuntime = {
  enabled: false,
  reason: 'local',
  db: null,
  files: null,
  tokenKey: null,
  providers: [],
  redirectBase: null,
};

/** Pure settings gate, separate from Workers bindings so it can be tested. */
export function resolvePublishSettings(
  values: PublishSettingsValues,
  bindings: { db: PublishDb | null; files: PublishFiles | null },
): PublishRuntime {
  const db = bindings.db ?? null;
  const files = bindings.files ?? null;
  const flag = (values.PUBLISH_ENABLED ?? '').trim().toLowerCase();
  const killed = flag === '0' || flag === 'false' || flag === 'off' || flag === 'no';
  const rawKey = values.PUBLISH_TOKEN_KEY?.trim() || null;
  const tokenKey = rawKey && isValidPublishKey(rawKey) ? rawKey : null;
  const providers = getConfiguredPublishProviders(values);
  const redirectBase = values.PUBLISH_REDIRECT_BASE?.trim() || null;
  const requireAuthFlag = (values.CLUTCH_REQUIRE_AUTH ?? '').trim().toLowerCase();
  const requireAuth = requireAuthFlag === '1' || requireAuthFlag === 'true';
  const authReady = requireAuth && Boolean(values.CLUTCH_ACCESS_PASSWORD?.trim());
  const configured = Boolean(db && files && tokenKey && providers.length > 0);
  const enabled = !killed && configured && authReady;
  return {
    enabled,
    reason: enabled ? null : killed ? 'disabled' : configured ? 'auth' : 'config',
    db,
    files,
    tokenKey,
    providers,
    redirectBase,
  };
}

function readEnvValue(env: Record<string, unknown>, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' ? value : undefined;
}

function isPublishDb(value: unknown): value is PublishDb {
  return Boolean(value && typeof (value as { prepare?: unknown }).prepare === 'function');
}

function isPublishFiles(value: unknown): value is PublishFiles {
  const files = value as { put?: unknown; get?: unknown; delete?: unknown } | null;
  return Boolean(
    files &&
      typeof files.put === 'function' &&
      typeof files.get === 'function' &&
      typeof files.delete === 'function',
  );
}

export async function getPublishRuntime(): Promise<PublishRuntime> {
  if (!isWorkersRuntime()) return LOCAL_RUNTIME;
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const context = await getCloudflareContext({ async: true });
    const env = (context.env ?? {}) as Record<string, unknown>;
    const rawDb = env.DB;
    const rawFiles = env.FILES;
    return resolvePublishSettings(
      {
        PUBLISH_ENABLED: readEnvValue(env, 'PUBLISH_ENABLED'),
        PUBLISH_TOKEN_KEY: readEnvValue(env, 'PUBLISH_TOKEN_KEY'),
        PUBLISH_REDIRECT_BASE: readEnvValue(env, 'PUBLISH_REDIRECT_BASE'),
        CLUTCH_ACCESS_PASSWORD: readEnvValue(env, 'CLUTCH_ACCESS_PASSWORD'),
        CLUTCH_REQUIRE_AUTH: readEnvValue(env, 'CLUTCH_REQUIRE_AUTH'),
        PUBLISH_YOUTUBE_CLIENT_ID: readEnvValue(env, 'PUBLISH_YOUTUBE_CLIENT_ID'),
        PUBLISH_YOUTUBE_CLIENT_SECRET: readEnvValue(env, 'PUBLISH_YOUTUBE_CLIENT_SECRET'),
        PUBLISH_TIKTOK_CLIENT_KEY: readEnvValue(env, 'PUBLISH_TIKTOK_CLIENT_KEY'),
        PUBLISH_TIKTOK_CLIENT_SECRET: readEnvValue(env, 'PUBLISH_TIKTOK_CLIENT_SECRET'),
        PUBLISH_INSTAGRAM_CLIENT_ID: readEnvValue(env, 'PUBLISH_INSTAGRAM_CLIENT_ID'),
        PUBLISH_INSTAGRAM_CLIENT_SECRET: readEnvValue(env, 'PUBLISH_INSTAGRAM_CLIENT_SECRET'),
        PUBLISH_INSTAGRAM_CONFIG_ID: readEnvValue(env, 'PUBLISH_INSTAGRAM_CONFIG_ID'),
        PUBLISH_X_CLIENT_ID: readEnvValue(env, 'PUBLISH_X_CLIENT_ID'),
        PUBLISH_X_CLIENT_SECRET: readEnvValue(env, 'PUBLISH_X_CLIENT_SECRET'),
      },
      {
        db: isPublishDb(rawDb) ? rawDb : null,
        files: isPublishFiles(rawFiles) ? rawFiles : null,
      },
    );
  } catch (error) {
    console.error(
      '[publish] could not read Cloudflare bindings',
      error instanceof Error ? error.name : 'unknown',
    );
    return { ...LOCAL_RUNTIME, reason: 'config' };
  }
}

export function getPublishStatus(runtime: PublishRuntime): PublishStatus {
  return {
    enabled: runtime.enabled,
    providers: runtime.enabled
      ? runtime.providers.map(({ id, label }) => ({ id, label }))
      : [],
  };
}

export function publishUnavailableResponse(runtime: PublishRuntime): Response {
  const message =
    runtime.reason === 'local'
      ? 'Publishing is only available in the hosted app.'
      : runtime.reason === 'disabled'
        ? 'Publishing is turned off on this host.'
        : runtime.reason === 'auth'
          ? 'Publishing needs sign-in on this host before it can be used.'
          : 'Publishing is not set up on this host yet.';
  return Response.json(
    { error: message },
    {
      status: runtime.reason === 'local' ? 404 : 503,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

export function publishJsonError(message: string, status = 400): Response {
  return Response.json(
    { error: message },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

export function isSecurePublishRequest(req: NextRequest): boolean {
  if (req.nextUrl.protocol === 'https:') return true;
  const forwarded = (req.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim();
  return forwarded.toLowerCase() === 'https';
}

export function publishWriteAllowed(req: NextRequest): boolean {
  return isSameOriginRequest(req);
}
