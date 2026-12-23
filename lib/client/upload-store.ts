'use client';

import type { AnalysisResult } from '@/lib/types';
import {
  isQuotaError,
  openIndexedDbStore,
  requestResult,
  transactionDone,
} from '@/lib/client/idb-store';

const MAX_SAVED_UPLOADS = 4;
/** Matches the hosted VOD import cap so a full 60-minute VOD can be kept. */
const MAX_SAVED_UPLOAD_BYTES = 500 * 1024 * 1024;

const DB_NAME = 'clutch-uploads';
const DB_VERSION = 1;
const STORE_NAME = 'uploads';
const ACTIVE_KEY = 'clutch-uploads:active';

function openDatabase(): Promise<IDBDatabase | null> {
  return openIndexedDbStore(DB_NAME, DB_VERSION, STORE_NAME);
}

export interface StoredUpload {
  uploadId: string;
  title: string;
  duration: number;
  blob: Blob;
  analysis: AnalysisResult;
  createdAt: number;
}

export interface SavedUploadSummary {
  uploadId: string;
  title: string;
  duration: number;
  score: number;
  createdAt: number;
}

function isStoredUpload(value: unknown): value is StoredUpload {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<StoredUpload>;
  return (
    typeof record.uploadId === 'string' &&
    record.uploadId.length > 0 &&
    typeof record.title === 'string' &&
    typeof record.duration === 'number' &&
    Number.isFinite(record.duration) &&
    record.blob instanceof Blob &&
    record.blob.size > 0 &&
    Boolean(record.analysis) &&
    typeof record.analysis === 'object' &&
    Array.isArray(record.analysis.moments) &&
    record.analysis.moments.length > 0 &&
    typeof record.createdAt === 'number' &&
    Number.isFinite(record.createdAt)
  );
}

function summarize(record: StoredUpload): SavedUploadSummary {
  const topScore = record.analysis.moments[0]?.score;
  return {
    uploadId: record.uploadId,
    title: record.title,
    duration: record.duration,
    score: typeof topScore === 'number' && Number.isFinite(topScore) ? topScore : 0,
    createdAt: record.createdAt,
  };
}

function summaryList(records: StoredUpload[]): SavedUploadSummary[] {
  return records
    .filter(isStoredUpload)
    .map(summarize)
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function listSummaries(db: IDBDatabase): Promise<SavedUploadSummary[]> {
  const tx = db.transaction(STORE_NAME, 'readonly');
  const records = await requestResult(tx.objectStore(STORE_NAME).getAll());
  return summaryList(records as unknown[] as StoredUpload[]);
}

async function pruneForRecord(db: IDBDatabase, incoming: StoredUpload): Promise<void> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const records = (await requestResult(store.getAll())) as unknown[] as StoredUpload[];
  const others = records
    .filter(isStoredUpload)
    .filter((record) => record.uploadId !== incoming.uploadId)
    .sort((a, b) => a.createdAt - b.createdAt);
  let count = others.length + 1;
  let bytes = others.reduce((sum, record) => sum + record.blob.size, incoming.blob.size);
  for (const record of others) {
    if (count <= MAX_SAVED_UPLOADS && bytes <= MAX_SAVED_UPLOAD_BYTES) break;
    store.delete(record.uploadId);
    count--;
    bytes -= record.blob.size;
  }
  await transactionDone(tx);
}

async function putRecord(db: IDBDatabase, record: StoredUpload): Promise<void> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).put(record);
  await transactionDone(tx);
}

async function dropOldestHalf(db: IDBDatabase, keepUploadId: string): Promise<boolean> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const records = (await requestResult(store.getAll())) as unknown[] as StoredUpload[];
  const candidates = records
    .filter(isStoredUpload)
    .filter((record) => record.uploadId !== keepUploadId)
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

/** Lists saved uploads, newest first, without exposing their video blobs. */
export async function listSavedUploadSummaries(): Promise<SavedUploadSummary[]> {
  const db = await openDatabase();
  if (!db) return [];
  try {
    return await listSummaries(db);
  } catch {
    return [];
  }
}

/** Reads one saved upload, including its blob and analysis. */
export async function getSavedUpload(uploadId: string): Promise<StoredUpload | null> {
  if (!uploadId) return null;
  const db = await openDatabase();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const value = await requestResult(tx.objectStore(STORE_NAME).get(uploadId));
    return isStoredUpload(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Saves one imported upload and prunes the oldest uploads to fit the count and
 * size limits. Returns the new summary list. Throws if browser storage fails.
 */
export async function saveUpload(record: StoredUpload): Promise<SavedUploadSummary[]> {
  // Do not remove older uploads for a file that can never fit the size limit.
  if (record.blob.size > MAX_SAVED_UPLOAD_BYTES) {
    throw new Error('This file is too large to save in this browser.');
  }
  const db = await openDatabase();
  if (!db) throw new Error('Browser storage is not available.');
  await pruneForRecord(db, record);
  try {
    await putRecord(db, record);
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    const dropped = await dropOldestHalf(db, record.uploadId);
    if (!dropped) throw error;
    await putRecord(db, record);
  }
  return listSummaries(db);
}

/** Deletes one saved upload and returns the remaining summaries. Throws if storage fails. */
export async function deleteSavedUpload(uploadId: string): Promise<SavedUploadSummary[]> {
  if (!uploadId) throw new Error('An upload id is required.');
  const db = await openDatabase();
  if (!db) throw new Error('Browser storage is not available.');
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).delete(uploadId);
  await transactionDone(tx);
  return listSummaries(db);
}

/** Remembers which saved upload the Studio last showed across page reloads. */
export function getActiveUploadId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function setActiveUploadId(uploadId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (uploadId) window.localStorage.setItem(ACTIVE_KEY, uploadId);
    else window.localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // Storage can be blocked in private windows; the list still works for this page view.
  }
}
