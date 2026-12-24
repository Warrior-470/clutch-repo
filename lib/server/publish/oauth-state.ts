import { isPublishProviderId, type PublishProviderId } from '@/lib/publish';
import { PUBLISH_WORKSPACE_ID } from './config';
import {
  base64UrlDecode,
  base64UrlEncode,
  decodePublishKey,
  randomBase64Url,
} from './crypto';

export const PUBLISH_OAUTH_COOKIE = 'clutch_publish_oauth';
export const PUBLISH_OAUTH_MAX_AGE_SECONDS = 10 * 60;
const PUBLISH_OAUTH_MAX_AGE_MS = PUBLISH_OAUTH_MAX_AGE_SECONDS * 1000;
const STATE_SIGNATURE_CONTEXT = 'clutch-publish-oauth-state-v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface PublishOAuthStatePayload {
  provider: PublishProviderId;
  state: string;
  verifier: string;
  returnTo: string;
  issuedAt: number;
  workspaceId?: string;
}

export function isPublishWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 120 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}

/** Keeps redirects inside this site. Anything unusual falls back to the root page. */
export function normalizePublishReturnTo(value: unknown): string {
  if (typeof value !== 'string') return '/';
  const trimmed = value.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.length > 200
  ) {
    return '/';
  }
  return trimmed;
}

function safeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export function safeEqualStrings(left: string, right: string): boolean {
  return safeEqualBytes(encoder.encode(left), encoder.encode(right));
}

async function signOAuthState(body: string, tokenKey: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    decodePublishKey(tokenKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${STATE_SIGNATURE_CONTEXT}.${body}`),
  );
  return new Uint8Array(signature);
}

export async function sealPublishOAuthState(
  payload: PublishOAuthStatePayload,
  tokenKey: string,
): Promise<string> {
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await signOAuthState(body, tokenKey);
  return `${body}.${base64UrlEncode(signature)}`;
}

export async function openPublishOAuthState(
  cookieValue: string | undefined,
  tokenKey: string,
  now = Date.now(),
): Promise<PublishOAuthStatePayload | null> {
  if (!cookieValue) return null;
  const separator = cookieValue.lastIndexOf('.');
  if (separator <= 0 || separator === cookieValue.length - 1) return null;
  const body = cookieValue.slice(0, separator);
  const signaturePart = cookieValue.slice(separator + 1);
  try {
    const signature = base64UrlDecode(signaturePart);
    const expected = await signOAuthState(body, tokenKey);
    if (!safeEqualBytes(signature, expected)) return null;
    const parsed = JSON.parse(decoder.decode(base64UrlDecode(body))) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (
      !isPublishProviderId(record.provider) ||
      typeof record.state !== 'string' ||
      record.state.length < 20 ||
      typeof record.verifier !== 'string' ||
      record.verifier.length < 20 ||
      typeof record.issuedAt !== 'number' ||
      !Number.isFinite(record.issuedAt)
    ) {
      return null;
    }
    if (record.issuedAt > now + 60_000 || now - record.issuedAt > PUBLISH_OAUTH_MAX_AGE_MS) {
      return null;
    }
    if (record.workspaceId !== undefined && !isPublishWorkspaceId(record.workspaceId)) {
      return null;
    }
    const payload: PublishOAuthStatePayload = {
      provider: record.provider,
      state: record.state,
      verifier: record.verifier,
      returnTo: normalizePublishReturnTo(record.returnTo),
      issuedAt: record.issuedAt,
    };
    if (typeof record.workspaceId === 'string') payload.workspaceId = record.workspaceId;
    return payload;
  } catch {
    return null;
  }
}

export function createPublishOAuthState(
  provider: PublishProviderId,
  returnTo: unknown,
  workspaceId: string = PUBLISH_WORKSPACE_ID,
) {
  return {
    provider,
    state: randomBase64Url(32),
    verifier: randomBase64Url(48),
    returnTo: normalizePublishReturnTo(returnTo),
    issuedAt: Date.now(),
    workspaceId,
  };
}
