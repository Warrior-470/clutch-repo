'use client';

import type { AnalysisResult } from '@/lib/types';
import {
  isQuotaError,
  openIndexedDbStore,
  requestResult,
  transactionDone,
} from '@/lib/client/idb-store';

export const MAX_SAVED_HOSTED_CLIPS = 24;
export const MAX_SAVED_HOSTED_BYTES = 120 * 1024 * 1024;

const DB_NAME = 'clutch-hosted-clips';
const DB_VERSION = 1;
const STORE_NAME = 'clips';
const ACTIVE_KEY = 'clutch-hosted-clips:active';

function openDatabase(): Promise<IDBDatabase | null> {
  return openIndexedDbStore(DB_NAME, DB_VERSION, STORE_NAME);
}

export interface StoredHostedClip {
  uploadId: string;
  title: string;
  duration: number;
  blob: Blob;
  analysis: AnalysisResult;
  sessionId: string;
  sessionTitle: string;
  manual: boolean;
  createdAt: number;
}

export interface SavedHostedClipSummary {
  uploadId: string;
  title: string;
  duration: number;
  score: number;
  sessionId: string;
  sessionTitle: string;
  manual: boolean;
  createdAt: number;
  size: number;
}

function isStoredHostedClip(value: unknown): value is StoredHostedClip {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<StoredHostedClip>;
  return (
    typeof record.uploadId === 'string' &&
    record.uploadId.length > 0 &&
    typeof record.title === 'string' &&
    typeof record.duration === 'number' &&
    Number.isFinite(record.duration) &&
    record.blob instanceof Blob &&
    Boolean(record.analysis) &&
    typeof record.analysis === 'object' &&
    Array.isArray(record.analysis.moments) &&
    typeof record.sessionId === 'string' &&
    typeof record.sessionTitle === 'string' &&
    typeof record.manual === 'boolean' &&
    typeof record.createdAt === 'number' &&
    Number.isFinite(record.createdAt)
  );
}

function summarize(record: StoredHostedClip): SavedHostedClipSummary {
  const topScore = record.analysis.moments[0]?.score;
  return {
    uploadId: record.uploadId,
    title: record.title,
    duration: record.duration,
    score: typeof topScore === 'number' && Number.isFinite(topScore) ? topScore : 0,
    sessionId: record.sessionId,
    sessionTitle: record.sessionTitle,
    manual: record.manual,
    createdAt: record.createdAt,
    size: record.blob.size,
  };
}

function summaryList(records: StoredHostedClip[]): SavedHostedClipSummary[] {
  return records
    .filter(isStoredHostedClip)
    .map(summarize)
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function listSummaries(db: IDBDatabase): Promise<SavedHostedClipSummary[]> {
  const tx = db.transaction(STORE_NAME, 'readonly');
  const records = await requestResult(tx.objectStore(STORE_NAME).getAll());
  return summaryList(records as unknown[] as StoredHostedClip[]);
}

async function pruneForRecord(
  db: IDBDatabase,
  incoming: StoredHostedClip,
  keepUploadId?: string,
): Promise<void> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const records = (await requestResult(store.getAll())) as unknown[] as StoredHostedClip[];
  const valid = records.filter(isStoredHostedClip);
  const others = valid
    .filter((record) => record.uploadId !== incoming.uploadId)
    .sort((a, b) => a.createdAt - b.createdAt);
  let count = others.length + 1;
  let bytes = others.reduce((sum, record) => sum + record.blob.size, incoming.blob.size);
  for (const record of others) {
    if (count <= MAX_SAVED_HOSTED_CLIPS && bytes <= MAX_SAVED_HOSTED_BYTES) break;
    if (record.uploadId === keepUploadId) continue;
    store.delete(record.uploadId);
    count--;
    bytes -= record.blob.size;
  }
  await transactionDone(tx);
}

async function putRecord(db: IDBDatabase, record: StoredHostedClip): Promise<void> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).put(record);
  await transactionDone(tx);
}

async function dropOldestHalf(
  db: IDBDatabase,
  keepIds: Array<string | undefined>,
): Promise<boolean> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const records = (await requestResult(store.getAll())) as unknown[] as StoredHostedClip[];
  const candidates = records
    .filter(isStoredHostedClip)
    .filter((record) => !keepIds.includes(record.uploadId))
    .sort((a, b) => a.createdAt - b.createdAt);
  if (candidates.length === 0) {
    await transactionDone(tx);
    return false;
  }
  const removeCount = Math.max(1, Math.ceil(candidates.length / 2));
  for (const record of candidates.slice(0, removeCount)) {
    store.delete(record.uploadId);
  }
  await transactionDone(tx);
  return true;
}

/** Lists saved hosted clips, newest first, without exposing their video blobs. */
export async function listSavedHostedClipSummaries(): Promise<SavedHostedClipSummary[]> {
  const db = await openDatabase();
  if (!db) return [];
  try {
    return await listSummaries(db);
  } catch {
    return [];
  }
}

/** Reads one full saved clip, including its blob and analysis. */
export async function getSavedHostedClip(uploadId: string): Promise<StoredHostedClip | null> {
  if (!uploadId) return null;
  const db = await openDatabase();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const value = await requestResult(tx.objectStore(STORE_NAME).get(uploadId));
    return isStoredHostedClip(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Saves one completed clip and prunes the oldest clips to fit the count and
 * size limits. Returns the new summary list. Throws if browser storage fails.
 */
export async function saveHostedClip(
  record: StoredHostedClip,
  keepUploadId?: string,
): Promise<SavedHostedClipSummary[]> {
  const db = await openDatabase();
  if (!db) throw new Error('Browser storage is not available.');
  await pruneForRecord(db, record, keepUploadId);
  try {
    await putRecord(db, record);
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    const dropped = await dropOldestHalf(db, [record.uploadId, keepUploadId]);
    if (!dropped) throw error;
    await putRecord(db, record);
  }
  return listSummaries(db);
}

/** Deletes one saved hosted clip and returns the remaining summaries. Throws if storage fails. */
export async function deleteSavedHostedClip(uploadId: string): Promise<SavedHostedClipSummary[]> {
  if (!uploadId) throw new Error('A clip id is required.');
  const db = await openDatabase();
  if (!db) throw new Error('Browser storage is not available.');
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).delete(uploadId);
  await transactionDone(tx);
  return listSummaries(db);
}

/** Remembers which saved clip the Studio last showed across page reloads. */
export function getActiveHostedClipId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function setActiveHostedClipId(uploadId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (uploadId) window.localStorage.setItem(ACTIVE_KEY, uploadId);
    else window.localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // Storage can be blocked in private windows; the saved list still works for this page view.
  }
}
