const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TOKEN_FORMAT_VERSION = 'v1';
const TOKEN_AAD = encoder.encode('clutch-publish-token-v1');
const KEY_BYTES = 32;
const IV_BYTES = 12;

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64(value: string, errorMessage: string): Uint8Array<ArrayBuffer> {
  const standard = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error(errorMessage);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error('Invalid base64url data.');
  }
  return decodeBase64(value, 'Invalid base64url data.');
}

export function randomBase64Url(bytes = 32): string {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return base64UrlEncode(value);
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return base64UrlEncode(new Uint8Array(digest));
}

/** Reads a base64 (or base64url) 32-byte publishing key. */
export function decodePublishKey(value: string): Uint8Array<ArrayBuffer> {
  const trimmed = value.trim();
  if (!trimmed || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
    throw new Error('PUBLISH_TOKEN_KEY must be a base64-encoded 32-byte key.');
  }
  const bytes = decodeBase64(trimmed, 'PUBLISH_TOKEN_KEY must be a base64-encoded 32-byte key.');
  if (bytes.length !== KEY_BYTES) {
    throw new Error('PUBLISH_TOKEN_KEY must decode to exactly 32 bytes.');
  }
  return bytes;
}

export function isValidPublishKey(value: string): boolean {
  try {
    decodePublishKey(value);
    return true;
  } catch {
    return false;
  }
}

async function importAesKey(key: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    decodePublishKey(key),
    { name: 'AES-GCM' },
    false,
    usages,
  );
}

/** Encrypts a token with AES-256-GCM. Output format: v1.<iv>.<ciphertext>. */
export async function encryptToken(token: string, key: string): Promise<string> {
  if (!token) throw new Error('Cannot encrypt an empty token.');
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const cryptoKey = await importAesKey(key, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: TOKEN_AAD },
    cryptoKey,
    encoder.encode(token),
  );
  return `${TOKEN_FORMAT_VERSION}.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(encrypted))}`;
}

export async function decryptToken(payload: string, key: string): Promise<string> {
  const parts = payload.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_FORMAT_VERSION) {
    throw new Error('Unsupported token format.');
  }
  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = base64UrlDecode(parts[1]);
    ciphertext = base64UrlDecode(parts[2]);
  } catch {
    throw new Error('Invalid token data.');
  }
  if (iv.length !== IV_BYTES || ciphertext.length === 0) {
    throw new Error('Invalid token data.');
  }
  const cryptoKey = await importAesKey(key, ['decrypt']);
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: TOKEN_AAD },
      cryptoKey,
      ciphertext,
    );
    return decoder.decode(decrypted);
  } catch {
    throw new Error('Could not decrypt token.');
  }
}
