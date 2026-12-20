'use client';

import {
  CAPTION_HOLD_SECONDS,
  CAPTION_LINE_MAX,
  clampNumber,
  slugifyTitle,
  splitCueLines,
} from '@/lib/captions';
import { findMoments } from '@/lib/highlights';
import type { MuxModule } from 'mux.js';
import type {
  AnalysisResult,
  CaptionStyleId,
  Cue,
  ExportRequest,
  WordTimestamp,
} from '@/lib/types';

const EVEN_SPLIT_NOTICE = 'No usable sound was found, so clips were split evenly and have no captions.';

/* ------------------------------------------------------------------ */
/* TS -> MP4 remux for live clips                                      */
/* ------------------------------------------------------------------ */

/** Converts MPEG-TS live segments into one fragmented MP4 blob in the browser. */
export async function transmuxTsToMp4(parts: Uint8Array[]): Promise<Blob> {
  const loaded = (await import('mux.js')) as unknown as MuxModule & { default?: MuxModule };
  const muxjs = loaded.default ?? loaded;
  if (!muxjs?.mp4?.Transmuxer) throw new Error('The video converter did not load.');
  const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: false });
  let initSegment: Uint8Array | null = null;
  const chunks: Uint8Array[] = [];
  transmuxer.on('data', (segment) => {
    if (segment.initSegment && !initSegment) initSegment = segment.initSegment;
    if (segment.data && segment.data.length > 0) chunks.push(segment.data);
  });
  for (const part of parts) transmuxer.push(part);
  transmuxer.flush();
  if (!initSegment && chunks.length === 0) throw new Error('Could not read the live stream video.');
  const blobParts: BlobPart[] = [];
  if (initSegment) blobParts.push(new Uint8Array(initSegment));
  for (const chunk of chunks) blobParts.push(new Uint8Array(chunk));
  return new Blob(blobParts, { type: 'video/mp4' });
}

interface Mp4Box {
  type: string;
  start: number;
  bodyStart: number;
  end: number;
}

function scanMp4Boxes(bytes: Uint8Array, view: DataView, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) break;
    boxes.push({ type, start: offset, bodyStart: offset + header, end: offset + size });
    offset += size;
  }
  return boxes;
}

/**
 * Moves one movie fragment onto the clip timeline. Source HLS segments carry
 * stream-wide decode times, so each track is shifted by its first decode time.
 */
function rebaseMp4Fragment(fragment: Uint8Array, trackBases: Map<number, number>): void {
  const view = new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength);
  for (const moof of scanMp4Boxes(fragment, view, 0, fragment.byteLength)) {
    if (moof.type !== 'moof') continue;
    for (const traf of scanMp4Boxes(fragment, view, moof.bodyStart, moof.end)) {
      if (traf.type !== 'traf') continue;
      let trackId = -1;
      let tfdt: Mp4Box | null = null;
      for (const child of scanMp4Boxes(fragment, view, traf.bodyStart, traf.end)) {
        if (child.type === 'tfhd') trackId = view.getUint32(child.bodyStart + 4);
        else if (child.type === 'tfdt') tfdt = child;
      }
      if (!tfdt || trackId < 0) continue;
      const version = fragment[tfdt.bodyStart];
      const timeOffset = tfdt.bodyStart + 4;
      if (timeOffset + (version === 1 ? 8 : 4) > tfdt.end) continue;
      const raw = version === 1 ? Number(view.getBigUint64(timeOffset)) : view.getUint32(timeOffset);
      let base = trackBases.get(trackId);
      if (base === undefined) {
        base = raw;
        trackBases.set(trackId, base);
      }
      const next = Math.max(0, raw - base);
      if (version === 1) {
        view.setBigUint64(timeOffset, BigInt(next));
      } else {
        view.setUint32(timeOffset, Math.min(0xffffffff, next));
      }
    }
  }
}

/**
 * Joins fMP4/CMAF HLS segments (an init segment plus media fragments) into one
 * playable MP4 blob. Event boxes are dropped and track times start at zero.
 */
export function buildFmp4Clip(init: Uint8Array, parts: Uint8Array[]): Blob {
  const blobParts: BlobPart[] = [new Uint8Array(init)];
  const trackBases = new Map<number, number>();
  for (const part of parts) {
    const view = new DataView(part.buffer, part.byteOffset, part.byteLength);
    for (const box of scanMp4Boxes(part, view, 0, part.byteLength)) {
      if (box.type === 'emsg' || box.type === 'sidx') continue;
      if (box.type === 'moof') {
        const fragment = part.slice(box.start, box.end);
        rebaseMp4Fragment(fragment, trackBases);
        blobParts.push(fragment);
      } else {
        blobParts.push(new Uint8Array(part.subarray(box.start, box.end)));
      }
    }
  }
  return new Blob(blobParts, { type: 'video/mp4' });
}

/* ------------------------------------------------------------------ */
/* Browser audio analysis for live clips                               */
/* ------------------------------------------------------------------ */

function fallbackEnergy(duration: number): { energy: number[]; step: number } {
  const step = Math.max(0.5, duration / 240);
  const count = Math.max(1, Math.ceil(duration / step));
  return { energy: new Array<number>(count).fill(0.35), step };
}

function normalizeEnergy(raw: number[], step: number): { energy: number[]; step: number } {
  if (raw.length === 0) return { energy: [], step };
  const sorted = [...raw].sort((a, b) => a - b);
  const lo = sorted[Math.floor((sorted.length - 1) * 0.05)];
  const hi = sorted[Math.floor((sorted.length - 1) * 0.98)];
  const span = Math.max(1e-5, hi - lo);
  return {
    step,
    energy: raw.map((value) => {
      const mapped = clampNumber((value - lo) / span, 0, 1);
      return Number((0.12 + 0.88 * Math.pow(mapped, 0.85)).toFixed(3));
    }),
  };
}

function energyFromAudioBuffer(buffer: AudioBuffer): { energy: number[]; step: number } {
  const sampleRate = buffer.sampleRate;
  const totalFrames = buffer.length;
  const duration = totalFrames / Math.max(1, sampleRate);
  if (totalFrames < 16) return fallbackEnergy(duration);
  const step = Math.max(0.5, duration / 600);
  const bucketFrames = Math.max(1, Math.round(sampleRate * step));
  const bucketCount = Math.max(1, Math.ceil(totalFrames / bucketFrames));
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  const raw: number[] = [];
  for (let b = 0; b < bucketCount; b++) {
    const start = b * bucketFrames;
    const end = Math.min(totalFrames, start + bucketFrames);
    let sumSq = 0;
    let samples = 0;
    for (let f = start; f < end; f++) {
      for (let c = 0; c < channels.length; c++) {
        const value = channels[c][f] ?? 0;
        sumSq += value * value;
        samples++;
      }
    }
    raw.push(samples > 0 ? Math.sqrt(sumSq / samples) : 0);
  }
  return normalizeEnergy(raw, bucketFrames / sampleRate);
}

function encodeWav16kMono(buffer: AudioBuffer): Uint8Array {
  const targetRate = 16000;
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  const totalFrames = buffer.length;
  const outFrames = Math.max(1, Math.round(buffer.duration * targetRate));
  const ratio = buffer.sampleRate / targetRate;
  const dataSize = outFrames * 2;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < outFrames; i++) {
    const srcPos = i * ratio;
    const idx = Math.min(totalFrames - 1, Math.max(0, Math.floor(srcPos)));
    const next = Math.min(totalFrames - 1, idx + 1);
    const frac = srcPos - Math.floor(srcPos);
    let sample = 0;
    for (let c = 0; c < channels.length; c++) {
      sample += (channels[c][idx] ?? 0) * (1 - frac) + (channels[c][next] ?? 0) * frac;
    }
    sample /= Math.max(1, channels.length);
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return out;
}

function waitForAudioDecode(data: ArrayBuffer): Promise<AudioBuffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: AudioBuffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => done(null), 12000);
    try {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) {
        done(null);
        return;
      }
      const context = new Ctor();
      context
        .decodeAudioData(data.slice(0))
        .then((buffer) => {
          void context.close().catch(() => {});
          done(buffer);
        })
        .catch(() => {
          void context.close().catch(() => {});
          done(null);
        });
    } catch {
      done(null);
    }
  });
}

async function transcribeWav(wav: Uint8Array): Promise<{
  words?: WordTimestamp[];
  configured?: boolean;
  notice?: string;
  error?: string;
}> {
  const response = await fetch('/api/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: new Blob([wav as unknown as BlobPart], { type: 'audio/wav' }),
    signal: AbortSignal.timeout(240_000),
  });
  let payload: { words?: WordTimestamp[]; configured?: boolean; notice?: string; error?: string } = {};
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    payload = {};
  }
  if (!response.ok) {
    throw new Error(payload.error || `Speech-to-text failed (status ${response.status}).`);
  }
  return payload;
}

/** Reads the duration and checks that a local file has a playable video track. */
export function readBrowserVideoDuration(blob: Blob): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    let settled = false;
    const finish = (duration?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      video.remove();
      URL.revokeObjectURL(url);
      if (duration !== undefined && Number.isFinite(duration) && duration > 0) resolve(duration);
      else reject(new Error('Could not read that video. Try an MP4 (H.264) file.'));
    };
    const timer = window.setTimeout(() => finish(), 15000);
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.style.cssText =
      'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    video.addEventListener(
      'loadedmetadata',
      () => {
        if (video.videoWidth <= 0 || video.videoHeight <= 0) {
          finish();
          return;
        }
        if (Number.isFinite(video.duration) && video.duration > 0) {
          finish(video.duration);
          return;
        }
        // Some WebM files report Infinity until the browser seeks to the end.
        const readEnd = () => finish(video.duration);
        video.addEventListener('durationchange', readEnd);
        video.addEventListener('timeupdate', readEnd);
        try {
          video.currentTime = 1e101;
        } catch {
          finish();
        }
      },
      { once: true },
    );
    video.addEventListener('error', () => finish(), { once: true });
    video.src = url;
    document.body.appendChild(video);
  });
}

/** Builds energy, caption cues and moments for a live clip blob in the browser. */
export async function analyzeHostedClip(
  blob: Blob,
  fallbackDuration: number,
): Promise<AnalysisResult> {
  const arrayBuffer = await blob.arrayBuffer();
  const decoded = await waitForAudioDecode(arrayBuffer);
  let energyData: { energy: number[]; step: number };
  let words: WordTimestamp[] | null = null;
  let notice: string | undefined;
  let duration = fallbackDuration;

  if (decoded && decoded.length >= 16) {
    duration = decoded.duration;
    energyData = energyFromAudioBuffer(decoded);
    try {
      const wav = encodeWav16kMono(decoded);
      const result = await transcribeWav(wav);
      if (result.configured === false) {
        notice =
          result.notice ||
          'Speech-to-text is not connected, so this clip has loudness-ranked moments without captions.';
      } else {
        const valid = (Array.isArray(result.words) ? result.words : []).filter(
          (w) =>
            w &&
            typeof w.word === 'string' &&
            Number.isFinite(Number(w.start)) &&
            Number.isFinite(Number(w.end)),
        );
        if (valid.length >= 10) {
          words = valid;
        } else {
          notice = 'No clear speech was found, so clips are ranked by loudness only and have no captions.';
        }
      }
    } catch (error) {
      notice = `Captions are off: ${
        error instanceof Error && error.message
          ? error.message
          : 'speech-to-text failed for this clip.'
      } Clips are ranked by loudness and energy instead.`;
    }
  } else {
    duration = fallbackDuration;
    energyData = fallbackEnergy(duration);
  }

  const flatEnergy =
    energyData.energy.length === 0 ||
    Math.max(...energyData.energy) - Math.min(...energyData.energy) < 1e-6;
  const evenSplit = flatEnergy && !words;
  if (evenSplit) notice = EVEN_SPLIT_NOTICE;
  const moments = findMoments({
    duration,
    energy: energyData.energy,
    energyStep: energyData.step,
    words,
  });
  return {
    duration: Number(duration.toFixed(3)),
    moments,
    energy: energyData.energy,
    transcript: Boolean(words && words.length > 0),
    evenSplit,
    notice,
  };
}

/* ------------------------------------------------------------------ */
/* Browser MP4 export for the hosted preview                           */
/* ------------------------------------------------------------------ */

const OUT_W = 1080;
const OUT_H = 1920;
const FPS = 30;

interface CaptionPreset {
  font: string;
  size: number;
  primary: string;
  accent: string;
  outline: number;
  spacing: number;
  popStart: number;
  popOver: number;
}

const PRESETS: Record<CaptionStyleId, CaptionPreset> = {
  punch: {
    font: 'Anton',
    size: 92,
    primary: '#FFFFFF',
    accent: '#D7FF3F',
    outline: 9,
    spacing: 1.6,
    popStart: 88,
    popOver: 105,
  },
  clean: {
    font: 'Archivo Black',
    size: 60,
    primary: '#FFFFFF',
    accent: '#D7FF3F',
    outline: 3.5,
    spacing: 0,
    popStart: 92,
    popOver: 103,
  },
  flare: {
    font: 'Anton',
    size: 92,
    primary: '#FFF1E8',
    accent: '#FF6A45',
    outline: 9,
    spacing: 1.6,
    popStart: 88,
    popOver: 105,
  },
};

interface RenderCue {
  start: number;
  end: number;
  words: string[];
  accent: number;
}

function buildRenderCues(cues: Cue[], clipStart: number, clipDuration: number): RenderCue[] {
  const clean = cues
    .map((cue) => ({
      start: Math.max(0, cue.start - clipStart),
      end: Math.min(clipDuration, cue.end - clipStart),
      words: cue.words.map((word) => word.toUpperCase()),
      accent: clampNumber(Math.round(cue.accent), 0, cue.words.length - 1),
    }))
    .filter((cue) => cue.end > 0.08 && cue.start < clipDuration - 0.05 && cue.end - cue.start > 0.2)
    .sort((a, b) => a.start - b.start);
  for (let i = 0; i < clean.length - 1; i++) {
    const cue = clean[i];
    const next = clean[i + 1];
    const gap = next.start - cue.end;
    if (gap > 0 && gap <= CAPTION_HOLD_SECONDS) cue.end = next.start - 0.02;
  }
  const out: RenderCue[] = [];
  let lastEnd = -1;
  for (const cue of clean) {
    let cs = Math.max(0, cue.start);
    const ce = Math.min(clipDuration - 0.02, cue.end);
    if (cs < lastEnd + 0.02) cs = lastEnd + 0.02;
    if (ce - cs < 0.2) continue;
    out.push({ ...cue, start: cs, end: ce });
    lastEnd = ce;
  }
  return out;
}

function setLetterSpacing(ctx: CanvasRenderingContext2D, value: string): void {
  const styled = ctx as CanvasRenderingContext2D & { letterSpacing?: string };
  if ('letterSpacing' in styled) styled.letterSpacing = value;
}

function drawRoundedBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, width, height, radius);
  } else {
    ctx.rect(x, y, width, height);
  }
}

function drawChip(
  ctx: CanvasRenderingContext2D,
  text: string,
  position: 'left' | 'right',
): void {
  ctx.save();
  setLetterSpacing(ctx, '0.4px');
  ctx.font = '400 25px "Archivo Black", sans-serif';
  ctx.textBaseline = 'middle';
  const textWidth = ctx.measureText(text).width;
  const padX = 14;
  const boxHeight = 48;
  const boxTop = 42;
  const boxWidth = textWidth + padX * 2;
  const boxLeft = position === 'left' ? 42 : OUT_W - 42 - boxWidth;
  drawRoundedBox(ctx, boxLeft, boxTop, boxWidth, boxHeight, 8);
  ctx.fillStyle = 'rgba(7, 8, 10, 0.64)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = '#F6F4EF';
  ctx.textAlign = 'left';
  ctx.fillText(text, boxLeft + padX, boxTop + boxHeight / 2 + 1);
  ctx.restore();
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clampNumber(t, 0, 1);
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  options: {
    layout: 'crop' | 'blur';
    focusX: number;
    header: string;
    score: number;
    cues: RenderCue[];
    captionStyle: CaptionStyleId;
    captionsOn: boolean;
    relTime: number;
  },
): void {
  const { layout, focusX, header, score, cues, captionStyle, captionsOn, relTime } = options;
  ctx.save();
  ctx.clearRect(0, 0, OUT_W, OUT_H);
  ctx.fillStyle = '#050607';
  ctx.fillRect(0, 0, OUT_W, OUT_H);

  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (layout === 'crop') {
      const scale = Math.max(OUT_W / vw, OUT_H / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      const dx = -(dw - OUT_W) * clampNumber(focusX, 0, 1);
      const dy = -(dh - OUT_H) / 2;
      ctx.drawImage(video, dx, dy, dw, dh);
    } else {
      ctx.save();
      ctx.filter = 'blur(32px) brightness(0.55) saturate(1.05)';
      const bgScale = Math.max(OUT_W / vw, OUT_H / vh) * 1.16;
      const bw = vw * bgScale;
      const bh = vh * bgScale;
      ctx.drawImage(video, (OUT_W - bw) / 2, (OUT_H - bh) / 2, bw, bh);
      ctx.restore();
      const fgScale = Math.min(OUT_W / vw, OUT_H / vh);
      const fw = vw * fgScale;
      const fh = vh * fgScale;
      ctx.drawImage(video, (OUT_W - fw) / 2, (OUT_H - fh) / 2, fw, fh);
    }
  }

  // Top and bottom shades match the studio preview.
  const topShade = ctx.createLinearGradient(0, 0, 0, OUT_H * 0.22);
  topShade.addColorStop(0, 'rgba(3, 4, 5, 0.62)');
  topShade.addColorStop(0.55, 'rgba(3, 4, 5, 0.16)');
  topShade.addColorStop(1, 'rgba(3, 4, 5, 0)');
  ctx.fillStyle = topShade;
  ctx.fillRect(0, 0, OUT_W, OUT_H * 0.22);

  const bottomShade = ctx.createLinearGradient(0, OUT_H * 0.58, 0, OUT_H);
  bottomShade.addColorStop(0, 'rgba(3, 4, 5, 0)');
  bottomShade.addColorStop(0.55, 'rgba(3, 4, 5, 0.25)');
  bottomShade.addColorStop(1, 'rgba(3, 4, 5, 0.7)');
  ctx.fillStyle = bottomShade;
  ctx.fillRect(0, OUT_H * 0.58, OUT_W, OUT_H * 0.42);

  drawChip(ctx, header.replace(/\s+/g, ' ').trim() || `CLUTCH  /  HIGHLIGHT 01`, 'left');
  drawChip(ctx, `SCORE ${clampNumber(Math.round(score), 0, 99)}`, 'right');

  if (captionsOn && cues.length > 0) {
    const cue = cues.find((item) => relTime >= item.start && relTime < item.end);
    if (cue) {
      const preset = PRESETS[captionStyle] ?? PRESETS.punch;
      const lineMax = CAPTION_LINE_MAX[captionStyle] ?? CAPTION_LINE_MAX.punch;
      const wordLines = splitCueLines(cue.words, captionStyle);
      const maxLineChars = Math.max(
        1,
        ...wordLines.map(
          (line) =>
            line.map((idx) => cue.words[idx].length).reduce((a, b) => a + b, 0) +
            Math.max(0, line.length - 1),
        ),
      );
      const scale = maxLineChars > lineMax + 1 ? Math.min(1, (lineMax + 1) / maxLineChars) : 1;
      const fontSize = preset.size * scale;
      const lineHeight = fontSize * 1.04;
      const sinceStart = relTime - cue.start;
      const untilEnd = cue.end - relTime;
      const alpha = Math.min(1, sinceStart / 0.05, untilEnd / 0.07);
      let pop = 1;
      if (sinceStart < 0.13) pop = lerp(preset.popStart, preset.popOver, sinceStart / 0.13) / 100;
      else if (sinceStart < 0.24) pop = lerp(preset.popOver, 100, (sinceStart - 0.13) / 0.11) / 100;

      ctx.save();
      ctx.globalAlpha = clampNumber(alpha, 0, 1);
      setLetterSpacing(ctx, preset.spacing ? `${preset.spacing}px` : '0px');
      ctx.font = `400 ${fontSize}px "${preset.font}", sans-serif`;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.miterLimit = 2;

      const bottomY = OUT_H - 430;
      const blockTop = bottomY - lineHeight * wordLines.length;
      ctx.translate(OUT_W / 2, bottomY);
      ctx.scale(pop, pop);
      ctx.translate(-OUT_W / 2, -bottomY);
      const spaceWidth = ctx.measureText(' ').width;
      for (let li = 0; li < wordLines.length; li++) {
        const line = wordLines[li];
        const lineY = blockTop + lineHeight * li + fontSize * 0.82;
        const widths = line.map((idx) => ctx.measureText(cue.words[idx]).width);
        const totalWidth =
          widths.reduce((sum, w) => sum + w, 0) + spaceWidth * Math.max(0, line.length - 1);
        let x = OUT_W / 2 - totalWidth / 2;
        for (let wi = 0; wi < line.length; wi++) {
          const wordIndex = line[wi];
          const word = cue.words[wordIndex];
          ctx.save();
          ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
          ctx.shadowBlur = 10;
          ctx.shadowOffsetY = 6;
          ctx.lineWidth = preset.outline * 2;
          ctx.strokeStyle = '#07080A';
          ctx.strokeText(word, x, lineY);
          ctx.restore();
          ctx.fillStyle = wordIndex === cue.accent ? preset.accent : preset.primary;
          ctx.fillText(word, x, lineY);
          x += widths[wi] + spaceWidth;
        }
      }
      ctx.restore();
    }
  }
  ctx.restore();
}

function pickRecorderMime(): { mime: string; ext: 'mp4' | 'webm' } {
  const candidates: Array<{ mime: string; ext: 'mp4' | 'webm' }> = [
    { mime: 'video/mp4;codecs=avc1,opus', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' },
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' },
  ];
  const MR = typeof MediaRecorder !== 'undefined' ? MediaRecorder : null;
  for (const candidate of candidates) {
    if (MR && typeof MR.isTypeSupported === 'function' && MR.isTypeSupported(candidate.mime)) {
      return candidate;
    }
  }
  return { mime: '', ext: 'webm' };
}

function seekVideo(video: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - time) < 0.005 && video.readyState >= 2) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', done);
      resolve();
    };
    const timer = window.setTimeout(done, 4000);
    video.addEventListener('seeked', done);
    try {
      video.currentTime = time;
    } catch {
      done();
    }
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/**
 * Renders the selected clip to an MP4 in the browser with a canvas and
 * MediaRecorder. The hosted Workers preview cannot run native FFmpeg.
 */
export async function renderClipInBrowser(
  request: ExportRequest,
): Promise<{ blob: Blob; fileName: string }> {
  const sourceUrl =
    request.videoUrl ||
    (request.sourceKind === 'demo'
      ? '/demo/stream.mp4'
      : request.uploadId
        ? `/api/upload?id=${encodeURIComponent(request.uploadId)}`
        : '');
  if (!sourceUrl) throw new Error('The source video is not available.');
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('This browser cannot render video. Use a recent Chrome, Edge, or Safari.');
  }

  const video = document.createElement('video');
  video.src = sourceUrl;
  video.playsInline = true;
  video.preload = 'auto';
  video.volume = 1;
  video.style.cssText =
    'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(video);

  const canvas = document.createElement('canvas');
  canvas.width = OUT_W;
  canvas.height = OUT_H;
  const ctx = canvas.getContext('2d', { alpha: false });
  let audioContext: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;

  const cleanup = () => {
    try {
      recorder?.stop();
    } catch {
      // The recorder may already be idle.
    }
    stream?.getTracks().forEach((track) => track.stop());
    void audioContext?.close().catch(() => {});
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
    canvas.remove();
  };

  try {
    if (!ctx) throw new Error('This browser cannot draw the clip.');
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('The source video could not be loaded for export.'));
      };
      const timer = window.setTimeout(fail, 15000);
      video.addEventListener('loadedmetadata', done, { once: true });
      video.addEventListener('error', fail, { once: true });
      if (video.readyState >= 1) done();
    });

    const duration = Number.isFinite(video.duration) ? video.duration : request.end;
    const start = clampNumber(request.start, 0, Math.max(0, duration));
    const end = clampNumber(request.end, start, Math.max(start, duration));
    const clipDuration = Math.max(0.1, end - start);
    const layout = request.layout === 'blur' ? 'blur' : 'crop';
    const focusX = clampNumber(Number.isFinite(request.focusX) ? request.focusX : 0.5, 0, 1);
    const captionStyle: CaptionStyleId =
      request.captionStyle === 'clean' || request.captionStyle === 'flare'
        ? request.captionStyle
        : 'punch';
    const cues = buildRenderCues(request.cues ?? [], start, clipDuration);
    const captionsOn = request.captions === true && cues.length > 0;
    const header = typeof request.header === 'string' ? request.header.trim() : '';
    const score = clampNumber(Math.round(Number(request.score) || 0), 0, 99);

    try {
      await Promise.all([
        document.fonts.load('400 92px Anton'),
        document.fonts.load('400 60px "Archivo Black"'),
      ]);
      await document.fonts.ready;
    } catch {
      // System fonts are a usable fallback.
    }

    await seekVideo(video, start);
    await nextFrame();

    const draw = (absTime: number) => {
      drawFrame(ctx, video, {
        layout,
        focusX,
        header,
        score,
        cues,
        captionStyle,
        captionsOn,
        relTime: clampNumber(absTime - start, 0, clipDuration),
      });
    };
    draw(start);

    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    const canvasStream = canvas.captureStream(FPS);
    if (AudioCtor) {
      audioContext = new AudioCtor();
      await audioContext.resume().catch(() => {});
      const sourceNode = audioContext.createMediaElementSource(video);
      const destination = audioContext.createMediaStreamDestination();
      sourceNode.connect(destination);
      const audioTracks = destination.stream.getAudioTracks();
      if (audioTracks[0]) canvasStream.addTrack(audioTracks[0]);
    }
    stream = canvasStream;

    const { mime, ext } = pickRecorderMime();
    const options: MediaRecorderOptions = {
      videoBitsPerSecond: 6_000_000,
      audioBitsPerSecond: 128_000,
    };
    if (mime) options.mimeType = mime;
    recorder = new MediaRecorder(stream, options);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    const recorderStopped = new Promise<void>((resolve) => {
      if (!recorder) {
        resolve();
        return;
      }
      recorder.onstop = () => resolve();
      recorder.onerror = () => resolve();
    });

    const playbackDone = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const timer = window.setTimeout(
        () => fail(new Error('The export timed out. Try again with a shorter clip.')),
        Math.ceil(clipDuration * 1000) + 20000,
      );
      const tick = () => {
        if (settled) return;
        const t = video.currentTime;
        draw(t);
        if (video.ended || t >= end - 0.02) {
          draw(end);
          clearTimeout(timer);
          finish();
          return;
        }
        requestAnimationFrame(tick);
      };
      video.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          fail(new Error('The source video stopped during export.'));
        },
        { once: true },
      );
      requestAnimationFrame(tick);
    });

    recorder.start(250);
    try {
      await video.play();
    } catch {
      throw new Error('The browser blocked playback. Tap Export again.');
    }
    await playbackDone;
    try {
      recorder.stop();
    } catch {
      // The recorder may have stopped on its own.
    }
    await recorderStopped;
    const blob = new Blob(chunks, { type: recorder.mimeType || mime || 'video/webm' });
    if (blob.size === 0) throw new Error('The render returned an empty file. Try again.');
    const slug = slugifyTitle(typeof request.title === 'string' ? request.title : 'clip');
    const rank = clampNumber(Math.round(Number(request.rank) || 1), 1, 99);
    const fileName = `clutch-${slug}-${String(rank).padStart(2, '0')}.${ext}`;
    return { blob, fileName };
  } finally {
    cleanup();
  }
}

