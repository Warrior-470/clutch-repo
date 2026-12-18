import type { CaptionStyleId, Cue } from './types';

export const CAPTION_STYLE_IDS = ['punch', 'clean', 'flare'] as const;

/** Longest line each style shows before it shrinks the text. Shared by preview and export. */
export const CAPTION_LINE_MAX: Record<CaptionStyleId, number> = {
  punch: 15,
  clean: 17,
  flare: 15,
};

/** A caption holds through a pause of this length or less. */
export const CAPTION_HOLD_SECONDS = 0.45;

export const CAPTION_STYLE_META: Record<
  CaptionStyleId,
  { label: string; sub: string; oneLineMax: number }
> = {
  punch: { label: 'Punch', sub: 'Thick stroke', oneLineMax: CAPTION_LINE_MAX.punch },
  clean: { label: 'Clean', sub: 'Light stroke', oneLineMax: CAPTION_LINE_MAX.clean },
  flare: { label: 'Flare', sub: 'Coral heat', oneLineMax: CAPTION_LINE_MAX.flare },
};

/**
 * Breaks a caption into at most two balanced lines so the preview and the
 * burned-in export never wrap words differently.
 */
export function splitCueLines(words: string[], styleId: CaptionStyleId): number[][] {
  const n = words.length;
  if (n === 0) return [];
  const maxChars = CAPTION_STYLE_META[styleId].oneLineMax;
  const total = words.join(' ').length;
  if (n === 1 || total <= maxChars) return [words.map((_, i) => i)];

  let bestSplit = 1;
  let bestCost = Number.POSITIVE_INFINITY;

  for (let k = 1; k < n; k++) {
    const left = words.slice(0, k).join(' ');
    const right = words.slice(k).join(' ');
    const balance = Math.abs(left.length - right.length);
    const overflow = Math.max(0, left.length - maxChars) * 3 + Math.max(0, right.length - maxChars) * 3;
    const punctuationBonus = /[.!?]$/.test(left) ? 4 : 0;
    const cost = balance + overflow - punctuationBonus;
    if (cost < bestCost) {
      bestCost = cost;
      bestSplit = k;
    }
  }

  return [
    Array.from({ length: bestSplit }, (_, i) => i),
    Array.from({ length: n - bestSplit }, (_, i) => i + bestSplit),
  ];
}

export function activeCue(cues: Cue[], absTime: number): Cue | null {
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (absTime >= cue.start - 0.02 && absTime < cue.end + 0.02) return cue;
    // Hold a caption through a short pause instead of blinking it off between cues.
    if (absTime >= cue.end + 0.02) {
      const next = cues[i + 1];
      const holdUntil = Math.min(
        cue.end + CAPTION_HOLD_SECONDS,
        next ? next.start - 0.02 : Number.POSITIVE_INFINITY,
      );
      if (absTime < holdUntil) return cue;
    }
  }
  return null;
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function formatClipLength(seconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  return formatTime(s);
}

export function formatSeconds(seconds: number): string {
  const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (s < 10) return `${s.toFixed(1)}s`;
  return `${Math.round(s)}s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Default top header text for a clip at the given rank. */
export function defaultClipHeader(rank: number): string {
  return `CLUTCH / HIGHLIGHT ${String(Math.max(1, Math.round(rank))).padStart(2, '0')}`;
}

export function slugifyTitle(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'clip';
}
