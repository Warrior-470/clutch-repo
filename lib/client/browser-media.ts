'use client';

import {
  CAPTION_HOLD_SECONDS,
  CAPTION_LINE_MAX,
  clampNumber,
  slugifyTitle,
  splitCueLines,
} from '@/lib/captions';
import { findMoments } from '@/lib/highlights';
import {
  HEADER_SIZE,
  HEADER_TOP,
  HEADER_WIDTH,
  fitHeaderFontSize,
  headerLines,
} from '@/lib/header';
import {
  BACKDROP_COLORS,
  backdropPatternTile,
  backdropTileRgba,
  planFrameExport,
  type BackdropMode,
} from '@/lib/frames';
import {
  RECORDER_AUDIO_BITS_PER_SECOND,
  RECORDER_FPS,
  RECORDER_MIME_CANDIDATES,
  RECORDER_TIMESLICE_MS,
  RECORDER_VIDEO_BITS_PER_SECOND,
} from '@/lib/recorder';
import { createSpeechClient } from '@/lib/client/speech-pace';
import type { MuxModule } from 'mux.js';
import {
  MAX_CLIP_SECONDS,
  MIN_CLIP_SECONDS,
  type AnalysisResult,
  type BackdropColorId,
  type BackdropPatternId,
  type BackdropStyle,
  type CaptionStyleId,
  type Cue,
  type ExportRequest,
  type FrameLayout,
  type WordTimestamp,
} from '@/lib/types';

const EVEN_SPLIT_NOTICE = 'No usable sound was found, so clips were split evenly and have no captions.';

/* ------------------------------------------------------------------ */
/* TS -> MP4 remux for live clips                                      */
/* ------------------------------------------------------------------ */

/** Converts MPEG-TS live segments into one progressive MP4 blob in the browser. */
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
  if (initSegment) {
    return buildFmp4Clip(initSegment, chunks);
  }
  return new Blob(chunks as BlobPart[], { type: 'video/mp4' });
}

interface Mp4Box {
  type: string;
  start: number;
  bodyStart: number;
  end: number;
}

function scanMp4Boxes(bytes: Uint8Array, start: number, end: number): Mp4Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readI32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
}

function readU64(bytes: Uint8Array, offset: number): number {
  return readU32(bytes, offset) * 0x100000000 + readU32(bytes, offset + 4);
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  const value32 = value >>> 0;
  bytes[offset] = value32 >>> 24;
  bytes[offset + 1] = (value32 >>> 16) & 0xff;
  bytes[offset + 2] = (value32 >>> 8) & 0xff;
  bytes[offset + 3] = value32 & 0xff;
}

function writeU64(bytes: Uint8Array, offset: number, value: number): void {
  const high = Math.floor(value / 0x100000000);
  writeU32(bytes, offset, high);
  writeU32(bytes, offset + 4, value - high * 0x100000000);
}

function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function asciiText(bytes: Uint8Array, offset: number, length: number): string {
  let text = '';
  for (let i = 0; i < length; i++) text += String.fromCharCode(bytes[offset + i] ?? 0);
  return text;
}

function makeMp4Box(type: string, ...bodies: Uint8Array[]): Uint8Array {
  let size = 8;
  for (const body of bodies) size += body.length;
  const box = new Uint8Array(size);
  writeU32(box, 0, size);
  box.set(asciiBytes(type), 4);
  let offset = 8;
  for (const body of bodies) {
    box.set(body, offset);
    offset += body.length;
  }
  return box;
}

const MAX_U32 = 0xffffffff;

/** Version 0 boxes store durations as 32-bit values. Long videos need a version 1 box. */
function copyFullBoxHeader(raw: Uint8Array, bodyStart: number, body: Uint8Array): void {
  body[0] = 1;
  body.set(raw.subarray(bodyStart + 1, bodyStart + 4), 1);
}

function upgradeMvhdToV1(raw: Uint8Array, bodyStart: number, duration: number): Uint8Array {
  const creation = readU32(raw, bodyStart + 4);
  const modification = readU32(raw, bodyStart + 8);
  const timescale = readU32(raw, bodyStart + 12);
  const body = new Uint8Array(112);
  copyFullBoxHeader(raw, bodyStart, body);
  writeU64(body, 4, creation);
  writeU64(body, 12, modification);
  writeU32(body, 20, timescale);
  writeU64(body, 24, duration);
  body.set(raw.subarray(bodyStart + 20), 32);
  return makeMp4Box('mvhd', body);
}

function upgradeTkhdToV1(raw: Uint8Array, bodyStart: number, duration: number): Uint8Array {
  const creation = readU32(raw, bodyStart + 4);
  const modification = readU32(raw, bodyStart + 8);
  const trackId = readU32(raw, bodyStart + 12);
  const reserved = readU32(raw, bodyStart + 16);
  const body = new Uint8Array(96);
  copyFullBoxHeader(raw, bodyStart, body);
  writeU64(body, 4, creation);
  writeU64(body, 12, modification);
  writeU32(body, 20, trackId);
  writeU32(body, 24, reserved);
  writeU64(body, 28, duration);
  body.set(raw.subarray(bodyStart + 24), 36);
  return makeMp4Box('tkhd', body);
}

function upgradeMdhdToV1(raw: Uint8Array, bodyStart: number, duration: number): Uint8Array {
  const creation = readU32(raw, bodyStart + 4);
  const modification = readU32(raw, bodyStart + 8);
  const timescale = readU32(raw, bodyStart + 12);
  const body = new Uint8Array(36);
  copyFullBoxHeader(raw, bodyStart, body);
  writeU64(body, 4, creation);
  writeU64(body, 12, modification);
  writeU32(body, 20, timescale);
  writeU64(body, 24, duration);
  body.set(raw.subarray(bodyStart + 20), 32);
  return makeMp4Box('mdhd', body);
}

function packU32(...values: number[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 4);
  values.forEach((value, index) => writeU32(bytes, index * 4, value));
  return bytes;
}

interface Fmp4Defaults {
  sdi: number;
  duration: number;
  size: number;
  flags: number;
}

interface Fmp4Track {
  trackId: number;
  timescale: number;
  handler: string;
  stsd: Uint8Array | null;
  defaults: Fmp4Defaults;
}

interface Fmp4InitInfo {
  init: Uint8Array;
  ftypBytes: Uint8Array;
  moovChildren: Mp4Box[];
  movieTimescale: number;
  tracks: Map<number, Fmp4Track>;
  trackOrder: number[];
}

interface Fmp4Sample {
  data: Uint8Array;
  duration: number;
  size: number;
  flags: number;
  cts: number;
}

interface Fmp4Chunk {
  trackId: number;
  samples: Fmp4Sample[];
  sdi: number;
}

interface Fmp4TrackOffsets {
  chunks: Fmp4Chunk[];
  offsets: number[];
}

function readFmp4Track(init: Uint8Array, trakBox: Mp4Box): Fmp4Track {
  let trackId = 0;
  let timescale = 0;
  let handler = '';
  let stsd: Uint8Array | null = null;
  for (const child of scanMp4Boxes(init, trakBox.bodyStart, trakBox.end)) {
    if (child.type === 'tkhd') {
      const version = init[child.bodyStart];
      trackId = readU32(init, child.bodyStart + (version === 1 ? 20 : 12));
    } else if (child.type === 'mdia') {
      for (const mediaChild of scanMp4Boxes(init, child.bodyStart, child.end)) {
        if (mediaChild.type === 'mdhd') {
          const version = init[mediaChild.bodyStart];
          timescale = readU32(init, mediaChild.bodyStart + (version === 1 ? 20 : 12));
        } else if (mediaChild.type === 'hdlr') {
          handler = asciiText(init, mediaChild.bodyStart + 8, 4);
        } else if (mediaChild.type === 'minf') {
          for (const minfChild of scanMp4Boxes(init, mediaChild.bodyStart, mediaChild.end)) {
            if (minfChild.type !== 'stbl') continue;
            for (const stblChild of scanMp4Boxes(init, minfChild.bodyStart, minfChild.end)) {
              if (stblChild.type === 'stsd') stsd = init.slice(stblChild.start, stblChild.end);
            }
          }
        }
      }
    }
  }
  return {
    trackId,
    timescale,
    handler,
    stsd,
    defaults: { sdi: 1, duration: 0, size: 0, flags: 0 },
  };
}

function readFmp4Init(init: Uint8Array): Fmp4InitInfo {
  const boxes = scanMp4Boxes(init, 0, init.length);
  const ftyp = boxes.find((box) => box.type === 'ftyp');
  const moov = boxes.find((box) => box.type === 'moov');
  if (!moov) throw new Error('Could not read the live stream video.');
  const moovChildren = scanMp4Boxes(init, moov.bodyStart, moov.end);
  const mvhd = moovChildren.find((box) => box.type === 'mvhd');
  if (!mvhd) throw new Error('Could not read the live stream video.');
  const movieTimescale = readU32(
    init,
    mvhd.bodyStart + (init[mvhd.bodyStart] === 1 ? 20 : 12),
  );
  const ftypBytes = ftyp
    ? init.slice(ftyp.start, ftyp.end)
    : makeMp4Box('ftyp', asciiBytes('isom'), packU32(1), asciiBytes('isomavc1'));
  const tracks = new Map<number, Fmp4Track>();
  const trackOrder: number[] = [];
  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;
    const track = readFmp4Track(init, child);
    if (track.trackId <= 0) continue;
    tracks.set(track.trackId, track);
    trackOrder.push(track.trackId);
  }
  const mvex = moovChildren.find((box) => box.type === 'mvex');
  if (mvex) {
    for (const child of scanMp4Boxes(init, mvex.bodyStart, mvex.end)) {
      if (child.type !== 'trex') continue;
      const track = tracks.get(readU32(init, child.bodyStart + 4));
      if (!track) continue;
      track.defaults = {
        sdi: readU32(init, child.bodyStart + 8),
        duration: readU32(init, child.bodyStart + 12),
        size: readU32(init, child.bodyStart + 16),
        flags: readU32(init, child.bodyStart + 20),
      };
    }
  }
  return { init, ftypBytes, moovChildren, movieTimescale, tracks, trackOrder };
}

function parseFmp4Chunks(info: Fmp4InitInfo, parts: Uint8Array[]): Fmp4Chunk[] {
  const chunks: Fmp4Chunk[] = [];
  for (const part of parts) {
    const boxes = scanMp4Boxes(part, 0, part.length);
    for (let boxIndex = 0; boxIndex < boxes.length; boxIndex++) {
      const moof = boxes[boxIndex];
      if (moof.type !== 'moof') continue;
      let mdat: Mp4Box | null = null;
      for (let next = boxIndex + 1; next < boxes.length; next++) {
        if (boxes[next].type === 'moof') break;
        if (boxes[next].type === 'mdat') {
          mdat = boxes[next];
          break;
        }
      }
      let previousTrafEnd = moof.start;
      for (const traf of scanMp4Boxes(part, moof.bodyStart, moof.end)) {
        if (traf.type !== 'traf') continue;
        let tfhd: Mp4Box | null = null;
        const truns: Mp4Box[] = [];
        for (const child of scanMp4Boxes(part, traf.bodyStart, traf.end)) {
          if (child.type === 'tfhd') tfhd = child;
          else if (child.type === 'trun') truns.push(child);
        }
        if (!tfhd) continue;
        const tfhdFlags = readU32(part, tfhd.bodyStart) & 0xffffff;
        const trackId = readU32(part, tfhd.bodyStart + 4);
        const track = info.tracks.get(trackId);
        if (!track) throw new Error('Could not read the live stream video.');

        let cursor = tfhd.bodyStart + 8;
        let baseOffset: number | null = null;
        if (tfhdFlags & 0x1) {
          baseOffset = readU64(part, cursor);
          cursor += 8;
        }
        let sdi: number | null = null;
        let defaultDuration: number | null = null;
        let defaultSize: number | null = null;
        let defaultFlags: number | null = null;
        if (tfhdFlags & 0x2) {
          sdi = readU32(part, cursor);
          cursor += 4;
        }
        if (tfhdFlags & 0x8) {
          defaultDuration = readU32(part, cursor);
          cursor += 4;
        }
        if (tfhdFlags & 0x10) {
          defaultSize = readU32(part, cursor);
          cursor += 4;
        }
        if (tfhdFlags & 0x20) {
          defaultFlags = readU32(part, cursor);
          cursor += 4;
        }
        const sampleDescription = sdi ?? track.defaults.sdi ?? 1;
        const fallbackDuration = defaultDuration ?? track.defaults.duration ?? 0;
        const fallbackSize = defaultSize ?? track.defaults.size ?? 0;
        const fallbackFlags = defaultFlags ?? track.defaults.flags ?? 0;
        const base =
          baseOffset ??
          (tfhdFlags & 0x020000 ? moof.start : previousTrafEnd);
        let fallbackPosition = mdat ? mdat.bodyStart : null;

        for (const trun of truns) {
          const version = part[trun.bodyStart];
          const trunFlags = readU32(part, trun.bodyStart) & 0xffffff;
          const sampleCount = readU32(part, trun.bodyStart + 4);
          let field = trun.bodyStart + 8;
          let dataOffset: number | null = null;
          let firstSampleFlags: number | null = null;
          if (trunFlags & 0x1) {
            dataOffset = readI32(part, field);
            field += 4;
          }
          if (trunFlags & 0x4) {
            firstSampleFlags = readU32(part, field);
            field += 4;
          }
          let dataPosition = dataOffset !== null ? base + dataOffset : fallbackPosition;
          if (dataPosition === null) throw new Error('Could not read the live stream video.');
          const samples: Fmp4Sample[] = [];
          for (let i = 0; i < sampleCount; i++) {
            let duration = fallbackDuration;
            let size = fallbackSize;
            let sampleFlags = i === 0 && firstSampleFlags !== null ? firstSampleFlags : fallbackFlags;
            let cts = 0;
            if (trunFlags & 0x100) {
              duration = readU32(part, field);
              field += 4;
            }
            if (trunFlags & 0x200) {
              size = readU32(part, field);
              field += 4;
            }
            if (trunFlags & 0x400) {
              sampleFlags = readU32(part, field);
              field += 4;
            }
            if (trunFlags & 0x800) {
              cts = version === 1 ? readI32(part, field) : readU32(part, field);
              field += 4;
            }
            if (duration <= 0 || size <= 0 || dataPosition < 0 || dataPosition + size > part.length) {
              throw new Error('Could not read the live stream video.');
            }
            samples.push({
              data: part.subarray(dataPosition, dataPosition + size),
              duration,
              size,
              flags: sampleFlags,
              cts,
            });
            dataPosition += size;
          }
          fallbackPosition = dataPosition;
          previousTrafEnd = dataPosition;
          if (samples.length > 0) chunks.push({ trackId, samples, sdi: sampleDescription });
        }
      }
    }
  }
  return chunks;
}

function buildSampleTable(
  track: Fmp4Track,
  chunks: Fmp4Chunk[],
  offsets: number[],
): { stbl: Uint8Array; totalDuration: number } {
  if (!track.stsd) throw new Error('Could not read the live stream video.');
  if (chunks.length !== offsets.length) throw new Error('Could not read the live stream video.');

  let sampleCount = 0;
  let totalDuration = 0;
  let minCts = Number.POSITIVE_INFINITY;
  let maxCts = Number.NEGATIVE_INFINITY;
  const runLengths: { count: number; delta: number }[] = [];
  for (const chunk of chunks) {
    for (const sample of chunk.samples) {
      sampleCount += 1;
      totalDuration += sample.duration;
      minCts = Math.min(minCts, sample.cts);
      maxCts = Math.max(maxCts, sample.cts);
      const last = runLengths[runLengths.length - 1];
      if (last && last.delta === sample.duration) last.count += 1;
      else runLengths.push({ count: 1, delta: sample.duration });
    }
  }
  if (sampleCount === 0) throw new Error('Could not read the live stream video.');

  const stblParts: Uint8Array[] = [track.stsd];

  const sttsBody = new Uint8Array(8 + runLengths.length * 8);
  writeU32(sttsBody, 4, runLengths.length);
  runLengths.forEach((run, index) => {
    writeU32(sttsBody, 8 + index * 8, run.count);
    writeU32(sttsBody, 12 + index * 8, run.delta);
  });
  stblParts.push(makeMp4Box('stts', sttsBody));

  if (maxCts > minCts) {
    if (maxCts - minCts > 0xffffffff) throw new Error('Could not read the live stream video.');
    const cttsRuns: { count: number; offset: number }[] = [];
    for (const chunk of chunks) {
      for (const sample of chunk.samples) {
        const offset = sample.cts - minCts;
        const last = cttsRuns[cttsRuns.length - 1];
        if (last && last.offset === offset) last.count += 1;
        else cttsRuns.push({ count: 1, offset });
      }
    }
    const cttsBody = new Uint8Array(8 + cttsRuns.length * 8);
    writeU32(cttsBody, 4, cttsRuns.length);
    cttsRuns.forEach((run, index) => {
      writeU32(cttsBody, 8 + index * 8, run.count);
      writeU32(cttsBody, 12 + index * 8, run.offset);
    });
    stblParts.push(makeMp4Box('ctts', cttsBody));
  }

  if (track.handler === 'vide') {
    const syncSamples: number[] = [];
    let sampleIndex = 0;
    for (const chunk of chunks) {
      for (const sample of chunk.samples) {
        sampleIndex += 1;
        if (((sample.flags >>> 16) & 1) === 0) syncSamples.push(sampleIndex);
      }
    }
    if (syncSamples.length === 0) syncSamples.push(1);
    const stssBody = new Uint8Array(8 + syncSamples.length * 4);
    writeU32(stssBody, 4, syncSamples.length);
    syncSamples.forEach((sampleNumber, index) => writeU32(stssBody, 8 + index * 4, sampleNumber));
    stblParts.push(makeMp4Box('stss', stssBody));
  }

  const chunkMap: { firstChunk: number; samplesPerChunk: number; sdi: number }[] = [];
  chunks.forEach((chunk, index) => {
    const last = chunkMap[chunkMap.length - 1];
    const count = chunk.samples.length;
    if (!last || last.samplesPerChunk !== count || last.sdi !== chunk.sdi) {
      chunkMap.push({ firstChunk: index + 1, samplesPerChunk: count, sdi: chunk.sdi });
    }
  });
  const stscBody = new Uint8Array(8 + chunkMap.length * 12);
  writeU32(stscBody, 4, chunkMap.length);
  chunkMap.forEach((entry, index) => {
    writeU32(stscBody, 8 + index * 12, entry.firstChunk);
    writeU32(stscBody, 12 + index * 12, entry.samplesPerChunk);
    writeU32(stscBody, 16 + index * 12, entry.sdi);
  });
  stblParts.push(makeMp4Box('stsc', stscBody));

  const stszBody = new Uint8Array(12 + sampleCount * 4);
  writeU32(stszBody, 8, sampleCount);
  let sizeOffset = 12;
  for (const chunk of chunks) {
    for (const sample of chunk.samples) {
      writeU32(stszBody, sizeOffset, sample.size);
      sizeOffset += 4;
    }
  }
  stblParts.push(makeMp4Box('stsz', stszBody));

  if (offsets.some((offset) => offset > 0xffffffff)) {
    throw new Error('Could not read the live stream video.');
  }
  const stcoBody = new Uint8Array(8 + offsets.length * 4);
  writeU32(stcoBody, 4, offsets.length);
  offsets.forEach((offset, index) => writeU32(stcoBody, 8 + index * 4, offset));
  stblParts.push(makeMp4Box('stco', stcoBody));

  return { stbl: makeMp4Box('stbl', ...stblParts), totalDuration };
}

function rebuildMoov(info: Fmp4InitInfo, offsetsByTrack: Map<number, Fmp4TrackOffsets>): Uint8Array {
  const { init, moovChildren, movieTimescale, tracks, trackOrder } = info;
  const moovParts: Uint8Array[] = [];
  let mvhdRaw: Uint8Array | null = null;
  let movieDuration = 0;
  let trackIndex = 0;

  for (const child of moovChildren) {
    if (child.type === 'mvex') continue;
    if (child.type === 'mvhd') {
      mvhdRaw = init.slice(child.start, child.end);
      moovParts.push(mvhdRaw);
      continue;
    }
    if (child.type !== 'trak') {
      moovParts.push(init.slice(child.start, child.end));
      continue;
    }
    const trackId = trackOrder[trackIndex];
    trackIndex += 1;
    const track = trackId === undefined ? undefined : tracks.get(trackId);
    const trackOffsets = trackId === undefined ? undefined : offsetsByTrack.get(trackId);
    if (!track || !trackOffsets || !track.timescale) {
      throw new Error('Could not read the live stream video.');
    }
    const { stbl, totalDuration } = buildSampleTable(
      track,
      trackOffsets.chunks,
      trackOffsets.offsets,
    );
    const trackMovieDuration = Math.round((totalDuration / track.timescale) * movieTimescale);
    if (trackMovieDuration > movieDuration) movieDuration = trackMovieDuration;

    const rawTrak = init.slice(child.start, child.end);
    const rebuiltTrak: Uint8Array[] = [];
    for (const trakChild of scanMp4Boxes(rawTrak, 8, rawTrak.length)) {
      if (trakChild.type === 'tkhd') {
        const raw = rawTrak.slice(trakChild.start, trakChild.end);
        const version = rawTrak[trakChild.bodyStart];
        const localBody = trakChild.bodyStart - trakChild.start;
        if (version === 1) {
          writeU64(raw, localBody + 28, trackMovieDuration);
          rebuiltTrak.push(raw);
        } else if (trackMovieDuration > MAX_U32) {
          rebuiltTrak.push(upgradeTkhdToV1(raw, localBody, trackMovieDuration));
        } else {
          writeU32(raw, localBody + 20, trackMovieDuration);
          rebuiltTrak.push(raw);
        }
      } else if (trakChild.type === 'mdia') {
        const rebuiltMdia: Uint8Array[] = [];
        for (const mediaChild of scanMp4Boxes(rawTrak, trakChild.bodyStart, trakChild.end)) {
          if (mediaChild.type === 'mdhd') {
            const raw = rawTrak.slice(mediaChild.start, mediaChild.end);
            const version = rawTrak[mediaChild.bodyStart];
            const localBody = mediaChild.bodyStart - mediaChild.start;
            if (version === 1) {
              writeU64(raw, localBody + 24, totalDuration);
              rebuiltMdia.push(raw);
            } else if (totalDuration > MAX_U32) {
              rebuiltMdia.push(upgradeMdhdToV1(raw, localBody, totalDuration));
            } else {
              writeU32(raw, localBody + 16, totalDuration);
              rebuiltMdia.push(raw);
            }
          } else if (mediaChild.type === 'minf') {
            const rebuiltMinf: Uint8Array[] = [];
            for (const minfChild of scanMp4Boxes(rawTrak, mediaChild.bodyStart, mediaChild.end)) {
              rebuiltMinf.push(
                minfChild.type === 'stbl'
                  ? stbl
                  : rawTrak.slice(minfChild.start, minfChild.end),
              );
            }
            rebuiltMdia.push(makeMp4Box('minf', ...rebuiltMinf));
          } else {
            rebuiltMdia.push(rawTrak.slice(mediaChild.start, mediaChild.end));
          }
        }
        rebuiltTrak.push(makeMp4Box('mdia', ...rebuiltMdia));
      } else {
        rebuiltTrak.push(rawTrak.slice(trakChild.start, trakChild.end));
      }
    }
    moovParts.push(makeMp4Box('trak', ...rebuiltTrak));
  }

  if (mvhdRaw) {
    const version = mvhdRaw[8];
    if (version === 1) {
      writeU64(mvhdRaw, 8 + 24, movieDuration);
    } else if (movieDuration > MAX_U32) {
      const index = moovParts.indexOf(mvhdRaw);
      if (index >= 0) moovParts[index] = upgradeMvhdToV1(mvhdRaw, 8, movieDuration);
    } else {
      writeU32(mvhdRaw, 8 + 16, movieDuration);
    }
  }
  return makeMp4Box('moov', ...moovParts);
}

/**
 * Joins fMP4/CMAF HLS segments into one progressive MP4 blob. HLS init
 * segments leave the movie and track durations unknown, which makes some
 * players show a black clip. Rebuilding the sample tables gives every player
 * a normal MP4 with the real duration and byte offsets.
 */
export function buildFmp4Clip(init: Uint8Array, parts: Uint8Array[]): Blob {
  const info = readFmp4Init(init);
  const chunks = parseFmp4Chunks(info, parts);
  if (chunks.length === 0) throw new Error('Could not read the live stream video.');

  let payloadSize = 0;
  for (const chunk of chunks) {
    for (const sample of chunk.samples) payloadSize += sample.size;
  }

  const placeholder = new Map<number, Fmp4TrackOffsets>();
  for (const trackId of info.trackOrder) {
    const trackChunks = chunks.filter((chunk) => chunk.trackId === trackId);
    placeholder.set(trackId, {
      chunks: trackChunks,
      offsets: trackChunks.map(() => 0),
    });
  }
  const placeholderMoov = rebuildMoov(info, placeholder);
  const mdatHeaderSize = payloadSize + 8 > 0xffffffff ? 16 : 8;
  let cursor = info.ftypBytes.length + placeholderMoov.length + mdatHeaderSize;

  const offsetsByTrack = new Map<number, Fmp4TrackOffsets>();
  for (const trackId of info.trackOrder) offsetsByTrack.set(trackId, { chunks: [], offsets: [] });
  for (const chunk of chunks) {
    const entry = offsetsByTrack.get(chunk.trackId);
    if (!entry) throw new Error('Could not read the live stream video.');
    entry.chunks.push(chunk);
    entry.offsets.push(cursor);
    for (const sample of chunk.samples) cursor += sample.size;
  }

  const moov = rebuildMoov(info, offsetsByTrack);
  if (moov.length !== placeholderMoov.length) throw new Error('Could not read the live stream video.');
  const mdatHeader = new Uint8Array(mdatHeaderSize);
  if (mdatHeaderSize === 8) {
    writeU32(mdatHeader, 0, payloadSize + 8);
    mdatHeader.set(asciiBytes('mdat'), 4);
  } else {
    writeU32(mdatHeader, 0, 1);
    mdatHeader.set(asciiBytes('mdat'), 4);
    writeU64(mdatHeader, 8, payloadSize + 16);
  }

  const blobParts: BlobPart[] = [
    new Uint8Array(info.ftypBytes),
    new Uint8Array(moov),
    mdatHeader,
  ];
  for (const chunk of chunks) {
    for (const sample of chunk.samples) blobParts.push(sample.data as BlobPart);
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

function encodeWav16kMono(
  buffer: AudioBuffer,
  startSeconds = 0,
  lengthSeconds = buffer.duration - startSeconds,
): Uint8Array {
  const targetRate = 16000;
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  const totalFrames = buffer.length;
  const totalOutFrames = Math.max(1, Math.round(buffer.duration * targetRate));
  const startOut = Math.min(
    Math.max(0, totalOutFrames - 1),
    Math.max(0, Math.round(startSeconds * targetRate)),
  );
  const outFrames = Math.max(
    1,
    Math.min(Math.round(lengthSeconds * targetRate), totalOutFrames - startOut),
  );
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
    const srcPos = (startOut + i) * ratio;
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

/** Decodes at 8 kHz so a 60-minute VOD fits in memory, and reuses the buffer. */
function waitForAudioDecode(data: ArrayBuffer): Promise<AudioBuffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: AudioBuffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => done(null), 60000);
    try {
      const Offline = window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
      const Live = window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const context = Offline ? new Offline(1, 1, 8000) : Live ? new Live() : null;
      if (!context) {
        done(null);
        return;
      }
      context
        .decodeAudioData(data)
        .then((buffer) => {
          if (context instanceof AudioContext) void context.close().catch(() => {});
          done(buffer);
        })
        .catch(() => {
          if (context instanceof AudioContext) void context.close().catch(() => {});
          done(null);
        });
    } catch {
      done(null);
    }
  });
}

/** Each speech request stays under the server's 30 MB audio limit. */
const TRANSCRIBE_CHUNK_SECONDS = 600;

// One shared client paces every speech request, so a 4-hour VOD (24 chunks)
// stays under the 10-per-minute caller limit and retries after a 429.
const speechClient = createSpeechClient();

function speechFailureNotice(error: unknown, wordCount: number): string {
  const message =
    error instanceof Error && error.message
      ? error.message
      : 'speech-to-text failed for this clip.';
  return wordCount >= 10
    ? `Captions stop partway through: ${message} Clips keep the captions they have.`
    : `Captions are off: ${message} Clips are ranked by loudness and energy instead.`;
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
export interface HostedAudioChunk {
  startSeconds: number;
  duration: number;
  load: () => Promise<Blob>;
}

/**
 * Analyzes a long stream one small chunk at a time. Decoding the whole audio
 * track at once crashed the browser tab for 60-minute VODs.
 */
export async function analyzeHostedChunks(
  chunks: HostedAudioChunk[],
  fallbackDuration: number,
  onProgress?: (done: number, total: number) => void,
): Promise<AnalysisResult> {
  const duration = Math.max(1, fallbackDuration);
  const step = Math.max(0.5, duration / 600);
  const bucketCount = Math.max(1, Math.ceil(duration / step));
  const sums = new Float64Array(bucketCount);
  const counts = new Float64Array(bucketCount);
  const collected: WordTimestamp[] = [];
  let anyDecoded = false;
  let notice: string | undefined;
  let speechOff = false;

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    let decoded: AudioBuffer | null = null;
    try {
      const blob = await chunk.load();
      decoded = await waitForAudioDecode(await blob.arrayBuffer());
    } catch {
      decoded = null;
    }
    if (!decoded || decoded.length < 16) {
      onProgress?.(chunkIndex + 1, chunks.length);
      continue;
    }
    anyDecoded = true;
    const channels: Float32Array[] = [];
    for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c));
    for (let f = 0; f < decoded.length; f += 1) {
      const time = chunk.startSeconds + f / decoded.sampleRate;
      const bucket = Math.min(bucketCount - 1, Math.max(0, Math.floor(time / step)));
      let sumSq = 0;
      for (let c = 0; c < channels.length; c += 1) {
        const value = channels[c][f] ?? 0;
        sumSq += value * value;
      }
      sums[bucket] += sumSq;
      counts[bucket] += channels.length;
    }
    if (!speechOff) {
      try {
        const wav = encodeWav16kMono(decoded, 0, decoded.duration);
        const result = await speechClient.transcribe(wav);
        if (result.configured === false) {
          notice =
            result.notice ||
            'Speech-to-text is not connected, so this clip has loudness-ranked moments without captions.';
          speechOff = true;
        } else {
          const valid = (Array.isArray(result.words) ? result.words : [])
            .filter(
              (w) =>
                w &&
                typeof w.word === 'string' &&
                Number.isFinite(Number(w.start)) &&
                Number.isFinite(Number(w.end)),
            )
            .map((w) => ({
              ...w,
              start: Number(w.start) + chunk.startSeconds,
              end: Number(w.end) + chunk.startSeconds,
            }));
          collected.push(...valid);
        }
      } catch (error) {
        notice = speechFailureNotice(error, collected.length);
        speechOff = true;
      }
    }
    decoded = null;
    onProgress?.(chunkIndex + 1, chunks.length);
  }

  let energyData: { energy: number[]; step: number };
  if (anyDecoded) {
    const raw: number[] = [];
    for (let b = 0; b < bucketCount; b += 1) {
      raw.push(counts[b] > 0 ? Math.sqrt(sums[b] / counts[b]) : 0);
    }
    energyData = normalizeEnergy(raw, step);
  } else {
    energyData = fallbackEnergy(duration);
  }
  const gotWords = collected.length >= 10;
  if (anyDecoded && !gotWords && !notice) {
    notice = 'No clear speech was found, so clips are ranked by loudness only and have no captions.';
  }
  const flatEnergy =
    energyData.energy.length === 0 ||
    Math.max(...energyData.energy) - Math.min(...energyData.energy) < 1e-6;
  const evenSplit = flatEnergy && !gotWords;
  if (evenSplit) notice = EVEN_SPLIT_NOTICE;
  const moments = findMoments({
    duration,
    energy: energyData.energy,
    energyStep: energyData.step,
    words: gotWords ? collected : null,
  });
  return {
    duration: Number(duration.toFixed(3)),
    moments,
    energy: energyData.energy,
    transcript: gotWords,
    evenSplit,
    notice,
  };
}

export async function analyzeHostedClip(
  blob: Blob,
  fallbackDuration: number,
): Promise<AnalysisResult> {
  const decoded = await waitForAudioDecode(await blob.arrayBuffer());
  let energyData: { energy: number[]; step: number };
  let words: WordTimestamp[] | null = null;
  let notice: string | undefined;
  let duration = fallbackDuration;

  if (decoded && decoded.length >= 16) {
    duration = decoded.duration;
    energyData = energyFromAudioBuffer(decoded);
    try {
      const collected: WordTimestamp[] = [];
      let speechOff = false;
      const chunkCount = Math.max(1, Math.ceil(duration / TRANSCRIBE_CHUNK_SECONDS));
      for (let index = 0; index < chunkCount; index += 1) {
        const startSeconds = index * TRANSCRIBE_CHUNK_SECONDS;
        const lengthSeconds = Math.min(TRANSCRIBE_CHUNK_SECONDS, duration - startSeconds);
        if (lengthSeconds <= 0) break;
        const wav = encodeWav16kMono(decoded, startSeconds, lengthSeconds);
        let result: Awaited<ReturnType<typeof speechClient.transcribe>>;
        try {
          result = await speechClient.transcribe(wav);
        } catch (error) {
          notice = speechFailureNotice(error, collected.length);
          speechOff = true;
          break;
        }
        if (result.configured === false) {
          notice =
            result.notice ||
            'Speech-to-text is not connected, so this clip has loudness-ranked moments without captions.';
          speechOff = true;
          break;
        }
        const valid = (Array.isArray(result.words) ? result.words : [])
          .filter(
            (w) =>
              w &&
              typeof w.word === 'string' &&
              Number.isFinite(Number(w.start)) &&
              Number.isFinite(Number(w.end)),
          )
          .map((w) => ({
            ...w,
            start: Number(w.start) + startSeconds,
            end: Number(w.end) + startSeconds,
          }));
        collected.push(...valid);
      }
      if (collected.length >= 10) {
        words = collected;
      } else if (!speechOff) {
        notice = 'No clear speech was found, so clips are ranked by loudness only and have no captions.';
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

export function drawBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  style: BackdropStyle,
  colorId: BackdropColorId,
  patternId: BackdropPatternId,
  createCanvas: () => HTMLCanvasElement = () => document.createElement('canvas'),
): void {
  ctx.fillStyle = BACKDROP_COLORS[colorId].base;
  ctx.fillRect(0, 0, width, height);
  if (style !== 'pattern') return;
  const tile = backdropPatternTile(Math.min(width, height));
  const tilePixels = backdropTileRgba(colorId, style, patternId, tile);
  const tileCanvas = createCanvas();
  tileCanvas.width = tile;
  tileCanvas.height = tile;
  const tileCtx = tileCanvas.getContext('2d');
  if (!tileCtx) return;
  const image = tileCtx.createImageData(tile, tile);
  image.data.set(tilePixels);
  tileCtx.putImageData(image, 0, 0);
  const pattern = ctx.createPattern(tileCanvas, 'repeat');
  if (!pattern) return;
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, width, height);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clampNumber(t, 0, 1);
}

/** Draws the title header at the top center, matching the studio preview. */
function drawHeader(
  ctx: CanvasRenderingContext2D,
  header: string,
  width: number,
  height: number,
): void {
  const lines = headerLines(header);
  if (lines.length === 0) return;
  const fontSize = fitHeaderFontSize(
    lines,
    width * HEADER_WIDTH,
    Math.min(width, height) * HEADER_SIZE,
    12,
  );
  const outline = Math.max(2, fontSize * 0.1);
  const lineHeight = fontSize * 1.14;
  const top = Math.round(height * HEADER_TOP);
  ctx.save();
  ctx.font = `400 ${fontSize}px "Archivo Black", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.miterLimit = 2;
  for (let i = 0; i < lines.length; i++) {
    const y = top + lineHeight * i;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = fontSize * 0.18;
    ctx.shadowOffsetY = fontSize * 0.08;
    ctx.lineWidth = outline * 2;
    ctx.strokeStyle = '#07080A';
    ctx.strokeText(lines[i], width / 2, y);
    ctx.restore();
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(lines[i], width / 2, y);
  }
  ctx.restore();
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  options: {
    width: number;
    height: number;
    uiScale: number;
    captionBottomPct: number;
    layout: FrameLayout;
    focusX: number;
    backdropStyle: BackdropStyle;
    backdropColor: BackdropColorId;
    backdropPattern: BackdropPatternId;
    backdropMode: BackdropMode;
    cues: RenderCue[];
    captionStyle: CaptionStyleId;
    captionsOn: boolean;
    header: string;
    relTime: number;
  },
): void {
  const {
    width: OUT_W,
    height: OUT_H,
    uiScale,
    captionBottomPct,
    layout,
    focusX,
    backdropStyle,
    backdropColor,
    backdropPattern,
    backdropMode,
    cues,
    captionStyle,
    captionsOn,
    header,
    relTime,
  } = options;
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
      if (backdropMode === 'blur') {
        ctx.save();
        ctx.filter = 'blur(32px) brightness(0.55) saturate(1.05)';
        const bgScale = Math.max(OUT_W / vw, OUT_H / vh) * 1.16;
        const bw = vw * bgScale;
        const bh = vh * bgScale;
        ctx.drawImage(video, (OUT_W - bw) / 2, (OUT_H - bh) / 2, bw, bh);
        ctx.restore();
      } else if (backdropMode === 'color' || backdropMode === 'pattern') {
        drawBackdrop(ctx, OUT_W, OUT_H, backdropStyle, backdropColor, backdropPattern);
      }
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

  drawHeader(ctx, header, OUT_W, OUT_H);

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
      const fontSize = preset.size * uiScale * scale;
      const outline = Math.max(1, preset.outline * uiScale);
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

      const bottomY = OUT_H - (OUT_H * captionBottomPct) / 100;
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
          ctx.lineWidth = outline * 2;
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
  const MR = typeof MediaRecorder !== 'undefined' ? MediaRecorder : null;
  for (const candidate of RECORDER_MIME_CANDIDATES) {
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

  const plan = planFrameExport(request);
  const outW = plan.width;
  const outH = plan.height;

  const video = document.createElement('video');
  video.src = sourceUrl;
  video.playsInline = true;
  video.preload = 'auto';
  video.volume = 1;
  video.style.cssText =
    'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(video);

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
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
    if (clipDuration < MIN_CLIP_SECONDS || clipDuration > MAX_CLIP_SECONDS) {
      throw new Error(
        `Pick a clip between ${MIN_CLIP_SECONDS} and ${MAX_CLIP_SECONDS} seconds long.`,
      );
    }
    const {
      layout,
      backdrop: backdropStyle,
      backdropColor,
      backdropPattern,
      backdropMode,
    } = plan;
    const focusX = clampNumber(Number.isFinite(request.focusX) ? request.focusX : 0.5, 0, 1);
    const captionStyle: CaptionStyleId =
      request.captionStyle === 'clean' || request.captionStyle === 'flare'
        ? request.captionStyle
        : 'punch';
    const cues = buildRenderCues(request.cues ?? [], start, clipDuration);
    const captionsOn = request.captions === true && cues.length > 0;
    const header = request.header ?? '';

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
        width: outW,
        height: outH,
        uiScale: plan.scale,
        captionBottomPct: plan.captionBottomPct,
        layout,
        focusX,
        backdropStyle,
        backdropColor,
        backdropPattern,
        backdropMode,
        cues,
        captionStyle,
        captionsOn,
        header,
        relTime: clampNumber(absTime - start, 0, clipDuration),
      });
    };
    draw(start);

    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    const canvasStream = canvas.captureStream(RECORDER_FPS);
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
      videoBitsPerSecond: RECORDER_VIDEO_BITS_PER_SECOND,
      audioBitsPerSecond: RECORDER_AUDIO_BITS_PER_SECOND,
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
        Math.ceil(clipDuration * 1000) + 30000,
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

    recorder.start(RECORDER_TIMESLICE_MS);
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

