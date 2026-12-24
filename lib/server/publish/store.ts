import {
  buildPublishPostUrl,
  isPublishPostPrivacy,
  isPublishProviderId,
  type PublishAccount,
  type PublishClip,
  type PublishHistoryEntry,
  type PublishHistoryState,
  type PublishPost,
  type PublishPostPrivacy,
  type PublishProviderId,
  type PublishRecoverableClip,
} from '@/lib/publish';

export interface PublishD1Result {
  meta?: { changes?: number };
}

export interface PublishD1Statement {
  bind(...values: unknown[]): PublishD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<PublishD1Result | unknown>;
}

export interface PublishDb {
  prepare(query: string): PublishD1Statement;
}

export interface PublishStoredFile {
  body: ReadableStream | null;
}

export interface PublishFiles {
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<PublishStoredFile | null>;
  delete(key: string): Promise<void>;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS publish_accounts (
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
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_accounts_unique
    ON publish_accounts (workspace_id, provider, provider_account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_publish_accounts_workspace
    ON publish_accounts (workspace_id, connected_at)`,
  `CREATE TABLE IF NOT EXISTS publish_clips (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_publish_clips_workspace
    ON publish_clips (workspace_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS publish_posts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    clip_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_account_id TEXT,
    provider_video_id TEXT NOT NULL,
    provider_post_url TEXT,
    upload_state TEXT NOT NULL,
    posted_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_posts_clip_account
    ON publish_posts (workspace_id, clip_id, account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_publish_posts_workspace
    ON publish_posts (workspace_id, posted_at)`,
  `CREATE TABLE IF NOT EXISTS publish_history (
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
    caption TEXT,
    description TEXT,
    privacy TEXT,
    post_url TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    posted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_publish_history_workspace
    ON publish_history (workspace_id, created_at)`,
];

const SCHEMA_MIGRATIONS = [
  'ALTER TABLE publish_clips ADD COLUMN provider_account_id TEXT',
  "ALTER TABLE publish_posts ADD COLUMN upload_state TEXT NOT NULL DEFAULT 'uploading'",
  'ALTER TABLE publish_posts ADD COLUMN provider_post_url TEXT',
  'ALTER TABLE publish_posts ADD COLUMN provider_account_id TEXT',
  'ALTER TABLE publish_history ADD COLUMN caption TEXT',
  'ALTER TABLE publish_history ADD COLUMN description TEXT',
  'ALTER TABLE publish_history ADD COLUMN privacy TEXT',
  `UPDATE publish_posts
   SET provider_account_id = COALESCE(
     (SELECT a.provider_account_id FROM publish_accounts a
      WHERE a.workspace_id = publish_posts.workspace_id
        AND a.id = publish_posts.account_id
        AND a.provider = publish_posts.provider),
     (SELECT c.provider_account_id FROM publish_clips c
      WHERE c.workspace_id = publish_posts.workspace_id
        AND c.id = publish_posts.clip_id
        AND c.account_id = publish_posts.account_id
        AND c.provider = publish_posts.provider)
   )
   WHERE provider_account_id IS NULL OR provider_account_id = ''`,
  'DROP INDEX IF EXISTS idx_publish_posts_clip',
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_posts_clip_account
    ON publish_posts (workspace_id, clip_id, account_id)`,
  `INSERT OR IGNORE INTO publish_history (
     id, workspace_id, clip_id, account_id, provider, provider_account_id,
     clip_title, file_name, account_display_name, account_handle, upload_state,
     post_url, error, created_at, updated_at, posted_at
   )
   SELECT p.id, p.workspace_id, p.clip_id, p.account_id, p.provider, p.provider_account_id,
          COALESCE(c.title, 'Untitled clip'), COALESCE(c.file_name, 'clip.mp4'),
          COALESCE(a.display_name, 'Connected account'), a.handle,
          CASE
            WHEN p.upload_state = 'posted' OR p.provider_video_id != '' THEN 'posted'
            WHEN p.upload_state = 'uploading' THEN 'uploading'
            ELSE 'failed'
          END,
          p.provider_post_url, NULL, p.posted_at, p.posted_at,
          CASE WHEN p.upload_state = 'posted' OR p.provider_video_id != '' THEN p.posted_at ELSE NULL END
   FROM publish_posts p
   LEFT JOIN publish_clips c
     ON c.id = p.clip_id AND c.workspace_id = p.workspace_id
   LEFT JOIN publish_accounts a
     ON a.id = p.account_id AND a.workspace_id = p.workspace_id`,
];

function isDuplicateColumnError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error);
  return /duplicate column name/i.test(message);
}

const schemaReady = new WeakMap<object, Promise<void>>();

function ensurePublishSchema(db: PublishDb): Promise<void> {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = (async () => {
      for (const statement of SCHEMA_STATEMENTS) {
        await db.prepare(statement).run();
      }
      for (const statement of SCHEMA_MIGRATIONS) {
        try {
          await db.prepare(statement).run();
        } catch (error) {
          if (!isDuplicateColumnError(error)) throw error;
        }
      }
    })().catch((error) => {
      schemaReady.delete(db);
      throw error;
    });
    schemaReady.set(db, ready);
  }
  return ready;
}

interface PublishAccountRecord {
  id: string;
  provider: string;
  provider_account_id: string;
  display_name: string;
  handle: string | null;
  avatar_url: string | null;
  token_expires_at: number | null;
  connected_at: number;
}

function toPublishAccount(record: PublishAccountRecord): PublishAccount | null {
  if (!isPublishProviderId(record.provider)) return null;
  const expiresAt = Number(record.token_expires_at);
  return {
    id: String(record.id),
    provider: record.provider,
    displayName: String(record.display_name || 'Connected account'),
    handle: record.handle ? String(record.handle) : null,
    avatarUrl: record.avatar_url ? String(record.avatar_url) : null,
    expiresAt: record.token_expires_at !== null && Number.isFinite(expiresAt) ? expiresAt : null,
    connectedAt: Number(record.connected_at) || 0,
  };
}

const ACCOUNT_COLUMNS =
  'id, provider, provider_account_id, display_name, handle, avatar_url, token_expires_at, connected_at';

export async function listPublishAccounts(
  db: PublishDb,
  workspaceId: string,
): Promise<PublishAccount[]> {
  await ensurePublishSchema(db);
  const result = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM publish_accounts
       WHERE workspace_id = ?
       ORDER BY connected_at DESC, id ASC`,
    )
    .bind(workspaceId)
    .all<PublishAccountRecord>();
  const accounts: PublishAccount[] = [];
  for (const record of result.results ?? []) {
    const account = toPublishAccount(record);
    if (account) accounts.push(account);
  }
  return accounts;
}

export interface PublishAccountForUpload extends PublishAccount {
  providerAccountId: string;
}

export async function getPublishAccountForUpload(
  db: PublishDb,
  workspaceId: string,
  accountId: string,
): Promise<PublishAccountForUpload | null> {
  await ensurePublishSchema(db);
  const record = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM publish_accounts
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`,
    )
    .bind(workspaceId, accountId)
    .first<PublishAccountRecord>();
  const account = record ? toPublishAccount(record) : null;
  if (!account || !record?.provider_account_id) return null;
  return { ...account, providerAccountId: String(record.provider_account_id) };
}

interface PublishAccountTokenRow {
  id: string;
  provider: string;
  access_token_cipher: string;
  refresh_token_cipher: string | null;
  token_expires_at: number | null;
}

export interface PublishAccountTokens {
  id: string;
  provider: PublishProviderId;
  accessTokenCipher: string;
  refreshTokenCipher: string | null;
  tokenExpiresAt: number | null;
}

/** Reads encrypted token columns for server-side token use only. */
export async function getPublishAccountTokens(
  db: PublishDb,
  workspaceId: string,
  accountId: string,
): Promise<PublishAccountTokens | null> {
  await ensurePublishSchema(db);
  const record = await db
    .prepare(
      `SELECT id, provider, access_token_cipher, refresh_token_cipher, token_expires_at
       FROM publish_accounts
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`,
    )
    .bind(workspaceId, accountId)
    .first<PublishAccountTokenRow>();
  if (!record || !isPublishProviderId(record.provider)) return null;
  if (typeof record.access_token_cipher !== 'string' || !record.access_token_cipher) return null;
  const expiresAt = Number(record.token_expires_at);
  return {
    id: String(record.id),
    provider: record.provider,
    accessTokenCipher: record.access_token_cipher,
    refreshTokenCipher:
      typeof record.refresh_token_cipher === 'string' && record.refresh_token_cipher
        ? record.refresh_token_cipher
        : null,
    tokenExpiresAt:
      record.token_expires_at !== null && Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

export interface UpdatePublishAccountTokensInput {
  workspaceId: string;
  accountId: string;
  accessTokenCipher: string;
  refreshTokenCipher: string | null;
  tokenExpiresAt: number | null;
  scopes: string[] | null;
  now: number;
}

export async function updatePublishAccountTokens(
  db: PublishDb,
  input: UpdatePublishAccountTokensInput,
): Promise<boolean> {
  await ensurePublishSchema(db);
  const result = (await db
    .prepare(
      `UPDATE publish_accounts
       SET access_token_cipher = ?,
           refresh_token_cipher = COALESCE(?, refresh_token_cipher),
           token_expires_at = ?,
           scopes = COALESCE(?, scopes),
           updated_at = ?
       WHERE workspace_id = ? AND id = ?`,
    )
    .bind(
      input.accessTokenCipher,
      input.refreshTokenCipher,
      input.tokenExpiresAt,
      input.scopes ? JSON.stringify(input.scopes.slice(0, 20)) : null,
      input.now,
      input.workspaceId,
      input.accountId,
    )
    .run()) as PublishD1Result | undefined;
  return Number(result?.meta?.changes ?? 0) > 0;
}

export interface UpsertPublishAccountInput {
  id: string;
  workspaceId: string;
  provider: PublishProviderId;
  providerAccountId: string;
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
  accessTokenCipher: string;
  refreshTokenCipher: string | null;
  tokenExpiresAt: number | null;
  scopes: string[];
  now: number;
}

export async function upsertPublishAccount(
  db: PublishDb,
  input: UpsertPublishAccountInput,
): Promise<PublishAccount> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `INSERT INTO publish_accounts (
        id, workspace_id, provider, provider_account_id, display_name, handle, avatar_url,
        access_token_cipher, refresh_token_cipher, token_expires_at, scopes, connected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, provider, provider_account_id) DO UPDATE SET
        display_name = excluded.display_name,
        handle = excluded.handle,
        avatar_url = excluded.avatar_url,
        access_token_cipher = excluded.access_token_cipher,
        refresh_token_cipher = COALESCE(excluded.refresh_token_cipher, publish_accounts.refresh_token_cipher),
        token_expires_at = excluded.token_expires_at,
        scopes = excluded.scopes,
        updated_at = excluded.updated_at`,
    )
    .bind(
      input.id,
      input.workspaceId,
      input.provider,
      input.providerAccountId,
      input.displayName,
      input.handle,
      input.avatarUrl,
      input.accessTokenCipher,
      input.refreshTokenCipher,
      input.tokenExpiresAt,
      JSON.stringify(input.scopes.slice(0, 20)),
      input.now,
      input.now,
    )
    .run();

  const record = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM publish_accounts
       WHERE workspace_id = ? AND provider = ? AND provider_account_id = ?
       LIMIT 1`,
    )
    .bind(input.workspaceId, input.provider, input.providerAccountId)
    .first<PublishAccountRecord>();
  const account = record ? toPublishAccount(record) : null;
  if (!account) throw new Error('Could not read the connected account after saving it.');
  return account;
}

export async function deletePublishAccount(
  db: PublishDb,
  workspaceId: string,
  accountId: string,
): Promise<boolean> {
  await ensurePublishSchema(db);
  const account = await db
    .prepare(
      `SELECT provider_account_id, provider FROM publish_accounts
       WHERE workspace_id = ? AND id = ? LIMIT 1`,
    )
    .bind(workspaceId, accountId)
    .first<{ provider_account_id: string; provider: string }>();
  if (!account) return false;
  if (account.provider_account_id) {
    await db
      .prepare(
        `UPDATE publish_clips
         SET provider_account_id = ?
         WHERE workspace_id = ? AND account_id = ?
           AND (provider_account_id IS NULL OR provider_account_id = '')`,
      )
      .bind(account.provider_account_id, workspaceId, accountId)
      .run();
    await db
      .prepare(
        `UPDATE publish_posts
         SET provider_account_id = ?
         WHERE workspace_id = ? AND account_id = ? AND provider = ?
           AND (provider_account_id IS NULL OR provider_account_id = '')`,
      )
      .bind(account.provider_account_id, workspaceId, accountId, account.provider)
      .run();
  }
  const result = (await db
    .prepare('DELETE FROM publish_accounts WHERE workspace_id = ? AND id = ?')
    .bind(workspaceId, accountId)
    .run()) as PublishD1Result | undefined;
  return Number(result?.meta?.changes ?? 0) > 0;
}

export interface InsertPublishClipInput {
  id: string;
  workspaceId: string;
  accountId: string;
  provider: PublishProviderId;
  providerAccountId: string;
  title: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  aspectRatio: string | null;
  r2Key: string;
  createdAt: number;
}

export async function insertPublishClip(
  db: PublishDb,
  input: InsertPublishClipInput,
): Promise<PublishClip> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `INSERT INTO publish_clips (
        id, workspace_id, account_id, provider, provider_account_id, title, file_name, mime_type,
        size_bytes, duration_seconds, aspect_ratio, r2_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.id,
      input.workspaceId,
      input.accountId,
      input.provider,
      input.providerAccountId,
      input.title,
      input.fileName,
      input.mimeType,
      input.sizeBytes,
      input.durationSeconds,
      input.aspectRatio,
      input.r2Key,
      input.createdAt,
    )
    .run();

  return {
    id: input.id,
    accountId: input.accountId,
    provider: input.provider,
    title: input.title,
    fileName: input.fileName,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    durationSeconds: input.durationSeconds,
    aspectRatio: input.aspectRatio,
    createdAt: input.createdAt,
  };
}

export interface PublishClipForPosting {
  id: string;
  accountId: string;
  provider: PublishProviderId;
  providerAccountId: string | null;
  title: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  aspectRatio: string | null;
  r2Key: string;
}

interface PublishClipForPostingRow {
  id: string;
  account_id: string;
  provider: string;
  provider_account_id: string | null;
  title: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  duration_seconds: number | null;
  aspect_ratio: string | null;
  r2_key: string;
}

export async function getPublishClipForPosting(
  db: PublishDb,
  workspaceId: string,
  clipId: string,
): Promise<PublishClipForPosting | null> {
  await ensurePublishSchema(db);
  const row = await db
    .prepare(
      `SELECT id, account_id, provider, provider_account_id, title, file_name, mime_type,
              size_bytes, duration_seconds, aspect_ratio, r2_key
       FROM publish_clips
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`,
    )
    .bind(workspaceId, clipId)
    .first<PublishClipForPostingRow>();
  if (!row || !isPublishProviderId(row.provider)) return null;
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    provider: row.provider,
    providerAccountId: row.provider_account_id ? String(row.provider_account_id) : null,
    title: String(row.title || 'Untitled clip'),
    fileName: String(row.file_name || 'clip.mp4'),
    mimeType: String(row.mime_type || ''),
    sizeBytes: Number(row.size_bytes) || 0,
    durationSeconds:
      row.duration_seconds !== null && Number.isFinite(Number(row.duration_seconds))
        ? Number(row.duration_seconds)
        : null,
    aspectRatio: row.aspect_ratio ? String(row.aspect_ratio) : null,
    r2Key: String(row.r2_key || ''),
  };
}

export interface ResolvePublishClipAccountInput {
  workspaceId: string;
  provider: PublishProviderId;
  providerAccountId: string | null;
  accountId: string;
}

export async function resolvePublishClipAccountId(
  db: PublishDb,
  input: ResolvePublishClipAccountInput,
): Promise<string> {
  if (!input.providerAccountId) return input.accountId;
  await ensurePublishSchema(db);
  const row = await db
    .prepare(
      `SELECT id FROM publish_accounts
       WHERE workspace_id = ? AND provider = ? AND provider_account_id = ?
       LIMIT 1`,
    )
    .bind(input.workspaceId, input.provider, input.providerAccountId)
    .first<{ id: string }>();
  return row?.id ? String(row.id) : input.accountId;
}

export const PUBLISH_POST_CLAIM_TTL_MS = 15 * 60 * 1000;

export interface ClaimPublishPostInput {
  id: string;
  workspaceId: string;
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  providerAccountId: string;
  now: number;
}

/**
 * Atomically claims a clip before posting. A pending claim older than the TTL
 * can be taken over, so a crashed upload does not block the clip forever.
 */
export async function claimPublishPost(
  db: PublishDb,
  input: ClaimPublishPostInput,
): Promise<boolean> {
  await ensurePublishSchema(db);
  const staleBefore = input.now - PUBLISH_POST_CLAIM_TTL_MS;
  const result = (await db
    .prepare(
      `INSERT INTO publish_posts (
        id, workspace_id, clip_id, account_id, provider, provider_account_id, provider_video_id,
        provider_post_url, upload_state, posted_at
      )
      SELECT ?, ?, ?, ?, ?, ?, '', NULL, 'claimed', ?
      WHERE NOT EXISTS (
        SELECT 1 FROM publish_posts
        WHERE workspace_id = ? AND clip_id = ? AND provider = ? AND provider_account_id = ?
          AND account_id != ?
          AND (upload_state != 'claimed' OR posted_at >= ?)
      )
      ON CONFLICT(workspace_id, clip_id, account_id) DO UPDATE SET
        id = excluded.id,
        provider = excluded.provider,
        provider_account_id = excluded.provider_account_id,
        provider_video_id = '',
        provider_post_url = NULL,
        upload_state = 'claimed',
        posted_at = excluded.posted_at
      WHERE publish_posts.provider_video_id = ''
        AND publish_posts.upload_state = 'claimed'
        AND publish_posts.posted_at < ?`,
    )
    .bind(
      input.id,
      input.workspaceId,
      input.clipId,
      input.accountId,
      input.provider,
      input.providerAccountId,
      input.now,
      input.workspaceId,
      input.clipId,
      input.provider,
      input.providerAccountId,
      input.accountId,
      staleBefore,
      staleBefore,
    )
    .run()) as PublishD1Result | undefined;
  return Number(result?.meta?.changes ?? 0) > 0;
}

export interface MarkPublishPostUploadingInput {
  id: string;
  workspaceId: string;
  clipId: string;
}

/** Moves a fresh claim to uploading before any YouTube call starts. */
export async function markPublishPostUploading(
  db: PublishDb,
  input: MarkPublishPostUploadingInput,
): Promise<boolean> {
  await ensurePublishSchema(db);
  const result = (await db
    .prepare(
      `UPDATE publish_posts
       SET upload_state = 'uploading'
       WHERE id = ? AND workspace_id = ? AND clip_id = ?
         AND provider_video_id = '' AND upload_state = 'claimed'`,
    )
    .bind(input.id, input.workspaceId, input.clipId)
    .run()) as PublishD1Result | undefined;
  return Number(result?.meta?.changes ?? 0) > 0;
}

export interface FinalizePublishPostInput {
  id: string;
  workspaceId: string;
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  providerVideoId: string;
  providerPostUrl?: string | null;
  postedAt: number;
}

export async function finalizePublishPost(
  db: PublishDb,
  input: FinalizePublishPostInput,
): Promise<PublishPost | null> {
  await ensurePublishSchema(db);
  const videoUrl = input.providerPostUrl || buildPublishPostUrl(input.provider, input.providerVideoId);
  const result = (await db
    .prepare(
      `UPDATE publish_posts
       SET provider_video_id = ?, provider_post_url = ?, upload_state = 'posted', posted_at = ?
       WHERE id = ? AND workspace_id = ? AND clip_id = ? AND account_id = ?
         AND provider_video_id = ''`,
    )
    .bind(
      input.providerVideoId,
      videoUrl,
      input.postedAt,
      input.id,
      input.workspaceId,
      input.clipId,
      input.accountId,
    )
    .run()) as PublishD1Result | undefined;
  if (Number(result?.meta?.changes ?? 0) <= 0) return null;
  return {
    clipId: input.clipId,
    accountId: input.accountId,
    provider: input.provider,
    videoId: input.providerVideoId,
    videoUrl,
    postedAt: input.postedAt,
  };
}

export interface InsertPublishHistoryInput {
  id: string;
  workspaceId: string;
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  providerAccountId: string | null;
  clipTitle: string;
  fileName: string;
  accountDisplayName: string;
  accountHandle: string | null;
  caption: string;
  description: string | null;
  privacy: PublishPostPrivacy | null;
  now: number;
}

export async function insertPublishHistory(
  db: PublishDb,
  input: InsertPublishHistoryInput,
): Promise<void> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `INSERT INTO publish_history (
        id, workspace_id, clip_id, account_id, provider, provider_account_id,
        clip_title, file_name, account_display_name, account_handle, upload_state,
        caption, description, privacy, post_url, error, created_at, updated_at, posted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
    )
    .bind(
      input.id,
      input.workspaceId,
      input.clipId,
      input.accountId,
      input.provider,
      input.providerAccountId,
      input.clipTitle,
      input.fileName,
      input.accountDisplayName,
      input.accountHandle,
      input.caption,
      input.description,
      input.privacy,
      input.now,
      input.now,
    )
    .run();
}

interface PublishHistoryRow {
  id: string;
  clip_id: string;
  account_id: string;
  provider: string;
  provider_account_id: string | null;
  clip_title: string;
  file_name: string;
  account_display_name: string;
  account_handle: string | null;
  upload_state: string;
  caption: string | null;
  description: string | null;
  privacy: string | null;
  post_url: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  posted_at: number | null;
}

const HISTORY_STATES: readonly PublishHistoryState[] = [
  'uploading',
  'posted',
  'failed',
  'released',
];

function isPublishHistoryState(value: unknown): value is PublishHistoryState {
  return typeof value === 'string' && (HISTORY_STATES as readonly string[]).includes(value);
}

const HISTORY_COLUMNS =
  'id, clip_id, account_id, provider, provider_account_id, clip_title, file_name, account_display_name, account_handle, upload_state, caption, description, privacy, post_url, error, created_at, updated_at, posted_at';

function toPublishHistoryEntry(row: PublishHistoryRow): PublishHistoryEntry | null {
  if (!isPublishProviderId(row.provider) || !isPublishHistoryState(row.upload_state)) return null;
  const postedAt = Number(row.posted_at);
  return {
    id: String(row.id),
    clipId: String(row.clip_id),
    accountId: String(row.account_id),
    provider: row.provider,
    providerAccountId: row.provider_account_id ? String(row.provider_account_id) : null,
    clipTitle: String(row.clip_title || 'Untitled clip'),
    fileName: String(row.file_name || 'clip.mp4'),
    accountDisplayName: String(row.account_display_name || 'Connected account'),
    accountHandle: row.account_handle ? String(row.account_handle) : null,
    state: row.upload_state,
    caption: row.caption ? String(row.caption) : null,
    description: row.description ? String(row.description) : null,
    privacy: isPublishPostPrivacy(row.privacy) ? row.privacy : null,
    postUrl: row.post_url ? String(row.post_url) : null,
    error: row.error ? String(row.error) : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    postedAt: row.posted_at !== null && Number.isFinite(postedAt) ? postedAt : null,
  };
}

export async function listPublishHistory(
  db: PublishDb,
  workspaceId: string,
): Promise<PublishHistoryEntry[]> {
  await ensurePublishSchema(db);
  const result = await db
    .prepare(
      `SELECT ${HISTORY_COLUMNS} FROM publish_history
       WHERE workspace_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
    )
    .bind(workspaceId)
    .all<PublishHistoryRow>();
  const entries: PublishHistoryEntry[] = [];
  for (const row of result.results ?? []) {
    const entry = toPublishHistoryEntry(row);
    if (entry) entries.push(entry);
  }
  return entries;
}

export async function getPublishHistoryEntry(
  db: PublishDb,
  workspaceId: string,
  id: string,
): Promise<PublishHistoryEntry | null> {
  await ensurePublishSchema(db);
  const row = await db
    .prepare(
      `SELECT ${HISTORY_COLUMNS} FROM publish_history
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`,
    )
    .bind(workspaceId, id)
    .first<PublishHistoryRow>();
  return row ? toPublishHistoryEntry(row) : null;
}

export interface MarkPublishHistoryPostedInput {
  id: string;
  workspaceId: string;
  postUrl: string;
  postedAt: number;
  now: number;
}

export async function markPublishHistoryPosted(
  db: PublishDb,
  input: MarkPublishHistoryPostedInput,
): Promise<void> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `UPDATE publish_history
       SET upload_state = 'posted', post_url = ?, error = NULL, posted_at = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`,
    )
    .bind(input.postUrl, input.postedAt, input.now, input.id, input.workspaceId)
    .run();
}

export interface SetPublishHistoryErrorInput {
  id: string;
  workspaceId: string;
  error: string;
  now: number;
}

export async function setPublishHistoryError(
  db: PublishDb,
  input: SetPublishHistoryErrorInput,
): Promise<void> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `UPDATE publish_history
       SET error = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ? AND upload_state = 'uploading'`,
    )
    .bind(input.error, input.now, input.id, input.workspaceId)
    .run();
}

export interface MarkPublishHistoryFailedInput {
  id: string;
  workspaceId: string;
  error: string;
  now: number;
}

export async function markPublishHistoryFailed(
  db: PublishDb,
  input: MarkPublishHistoryFailedInput,
): Promise<void> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `UPDATE publish_history
       SET upload_state = 'failed', post_url = NULL, error = ?, posted_at = NULL, updated_at = ?
       WHERE id = ? AND workspace_id = ? AND upload_state != 'posted'`,
    )
    .bind(input.error, input.now, input.id, input.workspaceId)
    .run();
}

export interface MarkPublishHistoryReleasedInput {
  id: string;
  workspaceId: string;
  now: number;
}

export async function markPublishHistoryReleased(
  db: PublishDb,
  input: MarkPublishHistoryReleasedInput,
): Promise<void> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `UPDATE publish_history
       SET upload_state = 'released', post_url = NULL, error = NULL, posted_at = NULL, updated_at = ?
       WHERE id = ? AND workspace_id = ? AND upload_state = 'uploading'`,
    )
    .bind(input.now, input.id, input.workspaceId)
    .run();
}

export interface PublishPostState {
  id: string;
  accountId: string;
  provider: PublishProviderId;
  postedAt: number;
  uploadState: string;
  providerVideoId: string;
}

interface PublishPostStateRow {
  id: string;
  account_id: string;
  provider: string;
  posted_at: number;
  upload_state: string | null;
  provider_video_id: string | null;
}

function toPublishPostState(row: PublishPostStateRow): PublishPostState | null {
  if (!isPublishProviderId(row.provider)) return null;
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    provider: row.provider,
    postedAt: Number(row.posted_at) || 0,
    uploadState: typeof row.upload_state === 'string' ? row.upload_state : '',
    providerVideoId: typeof row.provider_video_id === 'string' ? row.provider_video_id : '',
  };
}

export async function getPublishPostState(
  db: PublishDb,
  workspaceId: string,
  clipId: string,
  accountId?: string | null,
): Promise<PublishPostState | null> {
  await ensurePublishSchema(db);
  const row = await db
    .prepare(
      `SELECT id, account_id, provider, posted_at, upload_state, provider_video_id
       FROM publish_posts
       WHERE workspace_id = ? AND clip_id = ?
         AND (? IS NULL OR account_id = ?)
       ORDER BY CASE upload_state WHEN 'uploading' THEN 0 ELSE 1 END, posted_at DESC
       LIMIT 1`,
    )
    .bind(workspaceId, clipId, accountId ?? null, accountId ?? null)
    .first<PublishPostStateRow>();
  return row ? toPublishPostState(row) : null;
}

/** Lists posting claims that have no saved provider video ID yet. */
export async function listUploadingPublishPostStates(
  db: PublishDb,
  workspaceId: string,
  clipId: string,
  accountId?: string | null,
): Promise<PublishPostState[]> {
  await ensurePublishSchema(db);
  const result = await db
    .prepare(
      `SELECT id, account_id, provider, posted_at, upload_state, provider_video_id
       FROM publish_posts
       WHERE workspace_id = ? AND clip_id = ?
         AND upload_state = 'uploading' AND provider_video_id = ''
         AND (? IS NULL OR account_id = ?)
       ORDER BY posted_at DESC, id ASC`,
    )
    .bind(workspaceId, clipId, accountId ?? null, accountId ?? null)
    .all<PublishPostStateRow>();
  const states: PublishPostState[] = [];
  for (const row of result.results ?? []) {
    const state = toPublishPostState(row);
    if (state) states.push(state);
  }
  return states;
}

export interface RecoverPublishPostInput {
  id: string;
  workspaceId: string;
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  providerAccountId?: string | null;
  providerVideoId: string;
  providerPostUrl?: string | null;
  postedAt: number;
}

/** Finalizes a specific stuck uploading claim without uploading the clip again. */
export async function recoverPublishPost(
  db: PublishDb,
  input: RecoverPublishPostInput,
): Promise<PublishPost | null> {
  await ensurePublishSchema(db);
  const videoUrl =
    input.providerPostUrl || buildPublishPostUrl(input.provider, input.providerVideoId);
  const result = (await db
    .prepare(
      `UPDATE publish_posts
       SET provider_video_id = ?, provider_post_url = ?, upload_state = 'posted', posted_at = ?,
           provider_account_id = COALESCE(NULLIF(provider_account_id, ''), ?)
       WHERE id = ? AND workspace_id = ? AND clip_id = ? AND account_id = ? AND provider = ?
         AND provider_video_id = '' AND upload_state = 'uploading'`,
    )
    .bind(
      input.providerVideoId,
      videoUrl,
      input.postedAt,
      input.providerAccountId ?? null,
      input.id,
      input.workspaceId,
      input.clipId,
      input.accountId,
      input.provider,
    )
    .run()) as PublishD1Result | undefined;
  if (Number(result?.meta?.changes ?? 0) <= 0) return null;
  return {
    clipId: input.clipId,
    accountId: input.accountId,
    provider: input.provider,
    videoId: input.providerVideoId,
    videoUrl,
    postedAt: input.postedAt,
  };
}

interface PublishRecoverableClipRow {
  id: string;
  account_id: string;
  post_account_id: string;
  post_provider: string;
  title: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  duration_seconds: number | null;
  aspect_ratio: string | null;
  created_at: number;
  claimed_at: number;
}

export async function listRecoverablePublishClips(
  db: PublishDb,
  workspaceId: string,
): Promise<PublishRecoverableClip[]> {
  await ensurePublishSchema(db);
  const result = await db
    .prepare(
      `SELECT c.id, c.account_id, p.account_id AS post_account_id, p.provider AS post_provider,
              c.title, c.file_name, c.mime_type, c.size_bytes, c.duration_seconds,
              c.aspect_ratio, c.created_at, p.posted_at AS claimed_at
       FROM publish_posts p
       JOIN publish_clips c
         ON c.id = p.clip_id AND c.workspace_id = p.workspace_id
       WHERE p.workspace_id = ?
         AND p.provider_video_id = ''
         AND p.upload_state = 'uploading'
       ORDER BY p.posted_at DESC, p.id ASC
       LIMIT 20`,
    )
    .bind(workspaceId)
    .all<PublishRecoverableClipRow>();
  const clips: PublishRecoverableClip[] = [];
  for (const row of result.results ?? []) {
    if (!isPublishProviderId(row.post_provider)) continue;
    clips.push({
      id: String(row.id),
      accountId: String(row.post_account_id || row.account_id),
      provider: row.post_provider,
      title: String(row.title || 'Untitled clip'),
      fileName: String(row.file_name || 'clip.mp4'),
      mimeType: String(row.mime_type || ''),
      sizeBytes: Number(row.size_bytes) || 0,
      durationSeconds:
        row.duration_seconds === null || row.duration_seconds === undefined
          ? null
          : Number(row.duration_seconds),
      aspectRatio: row.aspect_ratio ? String(row.aspect_ratio) : null,
      createdAt: Number(row.created_at) || 0,
      claimedAt: Number(row.claimed_at) || 0,
    });
  }
  return clips;
}

export interface ReleasePublishPostInput {
  id: string;
  workspaceId: string;
  clipId: string;
}

export async function releasePublishPost(
  db: PublishDb,
  input: ReleasePublishPostInput,
): Promise<void> {
  await ensurePublishSchema(db);
  await db
    .prepare(
      `DELETE FROM publish_posts
       WHERE id = ? AND workspace_id = ? AND clip_id = ?
         AND provider_video_id = '' AND upload_state IN ('claimed', 'uploading')`,
    )
    .bind(input.id, input.workspaceId, input.clipId)
    .run();
}

export interface ReleaseUploadingPublishPostInput {
  id: string;
  workspaceId: string;
  clipId: string;
  accountId: string;
  provider: PublishProviderId;
  staleBefore: number;
}

/** Deletes one uploading claim after the user confirmed the post is not on the platform. */
export async function releaseUploadingPublishPost(
  db: PublishDb,
  input: ReleaseUploadingPublishPostInput,
): Promise<boolean> {
  await ensurePublishSchema(db);
  if (input.provider === 'youtube') return false;
  const result = (await db
    .prepare(
      `DELETE FROM publish_posts
       WHERE id = ? AND workspace_id = ? AND clip_id = ? AND account_id = ? AND provider = ?
         AND provider != 'youtube'
         AND provider_video_id = '' AND upload_state = 'uploading'
         AND (
           posted_at <= ?
           OR EXISTS (
             SELECT 1 FROM publish_history h
             WHERE h.id = publish_posts.id
               AND h.workspace_id = publish_posts.workspace_id
               AND h.error IS NOT NULL
           )
         )`,
    )
    .bind(
      input.id,
      input.workspaceId,
      input.clipId,
      input.accountId,
      input.provider,
      input.staleBefore,
    )
    .run()) as PublishD1Result | undefined;
  return Number(result?.meta?.changes ?? 0) > 0;
}
