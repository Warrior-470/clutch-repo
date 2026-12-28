'use client';

import { CAPTION_STYLE_IDS } from '@/lib/captions';
import { resolveFrameSettings } from '@/lib/frames';
import { HEADER_MAX_CHARS } from '@/lib/header';
import {
  MAX_CLIP_SECONDS,
  MIN_CLIP_SECONDS,
  type AspectRatioId,
  type BackdropColorId,
  type BackdropPatternId,
  type BackdropStyle,
  type CaptionStyleId,
  type FrameLayout,
} from '@/lib/types';

const STORAGE_PREFIX = 'clutch-clip-edits:v1:';

export const DEMO_EDITS_KEY = 'demo';

export interface ClipTrim {
  start: number;
  end: number;
}

export interface ClipEdits {
  titles: Record<string, string>;
  /** Per-moment title header text. Empty text hides the header. */
  headers: Record<string, string>;
  trims: Record<string, ClipTrim>;
  styleId: CaptionStyleId;
  aspectRatio: AspectRatioId;
  layout: FrameLayout;
  focusX: number;
  backdrop: BackdropStyle;
  backdropColor: BackdropColorId;
  backdropPattern: BackdropPatternId;
  captionsOn: boolean;
  selectedId?: string;
}

export function clipEditsKeyForUpload(uploadId: string): string {
  return `upload:${uploadId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeTextMap(value: unknown, maxLength: number): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [id, text] of Object.entries(value)) {
    if (!id || typeof text !== 'string') continue;
    out[id] = text.slice(0, maxLength);
  }
  return out;
}

function sanitizeTrims(value: unknown): Record<string, ClipTrim> {
  if (!isRecord(value)) return {};
  const out: Record<string, ClipTrim> = {};
  for (const [id, rawTrim] of Object.entries(value)) {
    if (!id || !isRecord(rawTrim)) continue;
    const start = Number(rawTrim.start);
    const end = Number(rawTrim.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const length = end - start;
    if (start < 0 || length < MIN_CLIP_SECONDS - 0.05 || length > MAX_CLIP_SECONDS + 0.05) {
      continue;
    }
    out[id] = { start, end };
  }
  return out;
}

function sanitizeClipEdits(value: unknown): ClipEdits {
  const record = isRecord(value) ? value : {};
  const rawStyle = record.styleId;
  const styleId: CaptionStyleId = CAPTION_STYLE_IDS.includes(rawStyle as CaptionStyleId)
    ? (rawStyle as CaptionStyleId)
    : 'punch';
  const frame = resolveFrameSettings(record);
  const rawFocus = Number(record.focusX);
  const focusX = Number.isFinite(rawFocus) ? Math.min(1, Math.max(0, rawFocus)) : 0.5;
  const selectedId =
    typeof record.selectedId === 'string' && record.selectedId ? record.selectedId : undefined;
  return {
    titles: sanitizeTextMap(record.titles, 64),
    headers: sanitizeTextMap(record.headers, HEADER_MAX_CHARS),
    trims: sanitizeTrims(record.trims),
    styleId,
    ...frame,
    focusX,
    captionsOn: typeof record.captionsOn === 'boolean' ? record.captionsOn : true,
    selectedId,
  };
}

/** Reads saved edits for one clip. Returns null when no edits exist or storage is blocked. */
export function loadClipEdits(key: string): ClipEdits | null {
  if (typeof window === 'undefined' || !key) return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    return sanitizeClipEdits(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Saves edits for one clip. Ignores blocked storage so editing still works in memory. */
export function saveClipEdits(key: string, edits: ClipEdits): void {
  if (typeof window === 'undefined' || !key) return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(edits));
  } catch {
    // Private windows can block storage; edits still work for this page view.
  }
}

export function deleteClipEdits(key: string): void {
  if (typeof window === 'undefined' || !key) return;
  try {
    window.localStorage.removeItem(`${STORAGE_PREFIX}${key}`);
  } catch {
    // Storage may be blocked.
  }
}
