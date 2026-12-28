import type { PublishClipMimeType } from '@/lib/publish';
import type { AspectRatioId } from '@/lib/types';

const ASPECT_RATIO_TARGETS: ReadonlyArray<{ id: AspectRatioId; ratio: number }> = [
  { id: '9:16', ratio: 9 / 16 },
  { id: '4:5', ratio: 4 / 5 },
  { id: '1:1', ratio: 1 },
  { id: '16:9', ratio: 16 / 9 },
];
const ASPECT_RATIO_TOLERANCE = 0.02;
export const PUBLISH_CLIP_DURATION_MATCH_TOLERANCE_SECONDS = 0.5;

const MP4_MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MP4_MAX_MOOF_BYTES = 4 * 1024 * 1024;
const WEBM_MAX_INFO_BYTES = 1024 * 1024;
const WEBM_MAX_TRACKS_BYTES = 4 * 1024 * 1024;

export interface PublishClipMediaInfo {
  durationSeconds: number;
  width: number;
  height: number;
  aspectRatio: AspectRatioId | null;
}

export function matchPublishClipAspectRatio(width: number, height: number): AspectRatioId | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const actual = width / height;
  let best: AspectRatioId | null = null;
  let bestError = Number.POSITIVE_INFINITY;
  for (const target of ASPECT_RATIO_TARGETS) {
    const error = Math.abs(actual - target.ratio) / target.ratio;
    if (error < bestError) {
      best = target.id;
      bestError = error;
    }
  }
  return bestError <= ASPECT_RATIO_TOLERANCE ? best : null;
}

class ByteStreamCursor {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private chunks: Uint8Array[] = [];
  private firstOffset = 0;
  private buffered = 0;
  private done = false;
  position = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  private async pullChunk(): Promise<void> {
    const { done, value } = await this.reader.read();
    if (done) {
      this.done = true;
      return;
    }
    if (value && value.byteLength > 0) {
      this.chunks.push(value);
      this.buffered += value.byteLength;
    }
  }

  private consume(take: number): void {
    this.firstOffset += take;
    this.buffered -= take;
    this.position += take;
    if (this.firstOffset >= this.chunks[0].byteLength) {
      this.chunks.shift();
      this.firstOffset = 0;
    }
  }

  private async fill(n: number): Promise<boolean> {
    while (this.buffered < n && !this.done) await this.pullChunk();
    return this.buffered >= n;
  }

  async read(n: number): Promise<Uint8Array | null> {
    if (n === 0) return new Uint8Array(0);
    if (!(await this.fill(n))) return null;
    const out = new Uint8Array(n);
    let written = 0;
    while (written < n) {
      const chunk = this.chunks[0];
      const take = Math.min(n - written, chunk.byteLength - this.firstOffset);
      out.set(chunk.subarray(this.firstOffset, this.firstOffset + take), written);
      written += take;
      this.consume(take);
    }
    return out;
  }

  async skip(n: number): Promise<boolean> {
    let remaining = n;
    while (remaining > 0) {
      if (this.buffered === 0) {
        if (this.done) return false;
        await this.pullChunk();
        continue;
      }
      const chunk = this.chunks[0];
      const take = Math.min(remaining, chunk.byteLength - this.firstOffset);
      this.consume(take);
      remaining -= take;
    }
    return true;
  }

  async readRemaining(maxBytes: number): Promise<Uint8Array | null> {
    while (!this.done) {
      if (this.buffered > maxBytes) return null;
      await this.pullChunk();
    }
    if (this.buffered > maxBytes) return null;
    return this.read(this.buffered);
  }

  get ended(): boolean {
    return this.done && this.buffered === 0;
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // The stream may already be closed.
    }
  }
}

function readU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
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

function readU64(bytes: Uint8Array, offset: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return Number(view.getBigUint64(0, false));
}

function readF64(bytes: Uint8Array, offset: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getFloat64(0, false);
}

function readF32(bytes: Uint8Array, offset: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
  return view.getFloat32(0, false);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = '';
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[offset + i] ?? 0);
  return text;
}

/* ------------------------------------------------------------------ */
/* MP4                                                                 */
/* ------------------------------------------------------------------ */

interface Mp4Box {
  type: string;
  start: number;
  bodyStart: number;
  end: number;
}

interface Mp4Track {
  id: number;
  timescale: number;
  handler: string;
  width: number;
  height: number;
  tkhdDuration: number;
  mdhdDuration: number;
}

interface Mp4Moov {
  movieTimescale: number;
  movieDuration: number;
  tracks: Mp4Track[];
  fragmentDuration: number;
  trexDefaults: Map<number, number>;
  fragmented: boolean;
}

interface Mp4FragmentTrack {
  nextTime: number;
  end: number;
}

function scanMp4Boxes(bytes: Uint8Array, start: number, end: number): Mp4Box[] | null {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return null;
      size = readU64(bytes, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (!Number.isFinite(size) || size < header || offset + size > end) return null;
    boxes.push({ type, start: offset, bodyStart: offset + header, end: offset + size });
    offset += size;
  }
  return offset === end ? boxes : null;
}

function parseMp4Moov(bytes: Uint8Array): Mp4Moov | null {
  const top = scanMp4Boxes(bytes, 0, bytes.length);
  if (!top) return null;
  const mvhd = top.find((box) => box.type === 'mvhd');
  if (!mvhd) return null;
  const mvhdBody = mvhd.bodyStart;
  const mvhdLength = mvhd.end - mvhdBody;
  const mvhdVersion = bytes[mvhdBody];
  let movieTimescale = 0;
  let movieDuration = 0;
  if (mvhdVersion === 1) {
    if (mvhdLength < 32) return null;
    movieTimescale = readU32(bytes, mvhdBody + 20);
    movieDuration = readU64(bytes, mvhdBody + 24);
  } else if (mvhdVersion === 0) {
    if (mvhdLength < 20) return null;
    movieTimescale = readU32(bytes, mvhdBody + 12);
    movieDuration = readU32(bytes, mvhdBody + 16);
  } else {
    return null;
  }
  if (!(movieTimescale > 0) || !Number.isFinite(movieDuration)) return null;

  const tracks: Mp4Track[] = [];
  for (const trak of top) {
    if (trak.type !== 'trak') continue;
    const trakChildren = scanMp4Boxes(bytes, trak.bodyStart, trak.end);
    if (!trakChildren) return null;
    const tkhd = trakChildren.find((box) => box.type === 'tkhd');
    if (!tkhd) continue;
    const tkhdBody = tkhd.bodyStart;
    const tkhdLength = tkhd.end - tkhdBody;
    if (tkhdLength < 1) return null;
    const tkhdVersion = bytes[tkhdBody];
    let trackId = 0;
    let tkhdDuration = 0;
    let width = 0;
    let height = 0;
    if (tkhdVersion === 1) {
      if (tkhdLength < 96) return null;
      trackId = readU32(bytes, tkhdBody + 20);
      tkhdDuration = readU64(bytes, tkhdBody + 28);
      width = readU32(bytes, tkhdBody + 88) / 65536;
      height = readU32(bytes, tkhdBody + 92) / 65536;
    } else if (tkhdVersion === 0) {
      if (tkhdLength < 84) return null;
      trackId = readU32(bytes, tkhdBody + 12);
      tkhdDuration = readU32(bytes, tkhdBody + 20);
      width = readU32(bytes, tkhdBody + 76) / 65536;
      height = readU32(bytes, tkhdBody + 80) / 65536;
    } else {
      continue;
    }

    let timescale = 0;
    let mdhdDuration = 0;
    let handler = '';
    const mdia = trakChildren.find((box) => box.type === 'mdia');
    if (mdia) {
      const mdiaChildren = scanMp4Boxes(bytes, mdia.bodyStart, mdia.end);
      if (!mdiaChildren) return null;
      const mdhd = mdiaChildren.find((box) => box.type === 'mdhd');
      if (mdhd) {
        const mdhdBody = mdhd.bodyStart;
        const mdhdLength = mdhd.end - mdhdBody;
        if (mdhdLength < 1) return null;
        const mdhdVersion = bytes[mdhdBody];
        if (mdhdVersion === 1) {
          if (mdhdLength < 32) return null;
          timescale = readU32(bytes, mdhdBody + 20);
          mdhdDuration = readU64(bytes, mdhdBody + 24);
        } else if (mdhdVersion === 0) {
          if (mdhdLength < 20) return null;
          timescale = readU32(bytes, mdhdBody + 12);
          mdhdDuration = readU32(bytes, mdhdBody + 16);
        }
      }
      const hdlr = mdiaChildren.find((box) => box.type === 'hdlr');
      if (hdlr && hdlr.end - hdlr.bodyStart >= 12) {
        handler = ascii(bytes, hdlr.bodyStart + 8, 4);
      }
    }
    tracks.push({ id: trackId, timescale, handler, width, height, tkhdDuration, mdhdDuration });
  }

  let fragmentDuration = 0;
  const trexDefaults = new Map<number, number>();
  const mvex = top.find((box) => box.type === 'mvex');
  if (mvex) {
    const mvexChildren = scanMp4Boxes(bytes, mvex.bodyStart, mvex.end);
    if (!mvexChildren) return null;
    for (const child of mvexChildren) {
      if (child.type === 'mehd') {
        const mehdBody = child.bodyStart;
        const mehdLength = child.end - mehdBody;
        if (mehdLength < 8) return null;
        const mehdVersion = bytes[mehdBody];
        if (mehdVersion === 1) {
          if (mehdLength < 12) return null;
          fragmentDuration = readU64(bytes, mehdBody + 4);
        } else {
          fragmentDuration = readU32(bytes, mehdBody + 4);
        }
      } else if (child.type === 'trex') {
        const trexBody = child.bodyStart;
        const trexLength = child.end - trexBody;
        if (trexLength < 24) return null;
        const trackId = readU32(bytes, trexBody + 4);
        const sampleDuration = readU32(bytes, trexBody + 12);
        if (trackId > 0 && sampleDuration > 0) {
          trexDefaults.set(trackId, sampleDuration);
        }
      }
    }
  }

  return {
    movieTimescale,
    movieDuration,
    tracks,
    fragmentDuration,
    trexDefaults,
    fragmented: mvex !== undefined,
  };
}

function parseMp4Moof(
  payload: Uint8Array,
  moov: Mp4Moov,
  fragments: Map<number, Mp4FragmentTrack>,
): boolean {
  const top = scanMp4Boxes(payload, 0, payload.length);
  if (!top) return false;
  for (const traf of top) {
    if (traf.type !== 'traf') continue;
    const children = scanMp4Boxes(payload, traf.bodyStart, traf.end);
    if (!children) return false;
    const tfhd = children.find((box) => box.type === 'tfhd');
    if (!tfhd) return false;
    const tfhdBody = tfhd.bodyStart;
    const tfhdEnd = tfhd.end;
    if (tfhdEnd - tfhdBody < 8) return false;
    const tfhdFlags = readU32(payload, tfhdBody) & 0xffffff;
    let cursor = tfhdBody + 4;
    const trackId = readU32(payload, cursor);
    cursor += 4;
    if (tfhdFlags & 0x000001) {
      if (cursor + 8 > tfhdEnd) return false;
      cursor += 8;
    }
    if (tfhdFlags & 0x000002) {
      if (cursor + 4 > tfhdEnd) return false;
      cursor += 4;
    }
    const defaultDuration =
      tfhdFlags & 0x000008
        ? (() => {
            if (cursor + 4 > tfhdEnd) return Number.NaN;
            const value = readU32(payload, cursor);
            cursor += 4;
            return value;
          })()
        : 0;
    if (!Number.isFinite(defaultDuration) || cursor > tfhdEnd) return false;
    const trexDuration = moov.trexDefaults.get(trackId) ?? 0;
    const fallbackDuration = defaultDuration > 0 ? defaultDuration : trexDuration;

    let baseTime: number | null = null;
    const tfdt = children.find((box) => box.type === 'tfdt');
    if (tfdt) {
      const tfdtBody = tfdt.bodyStart;
      const tfdtLength = tfdt.end - tfdtBody;
      if (tfdtLength < 8) return false;
      const version = payload[tfdtBody];
      if (version === 1) {
        if (tfdtLength < 12) return false;
        baseTime = readU64(payload, tfdtBody + 4);
      } else {
        baseTime = readU32(payload, tfdtBody + 4);
      }
      if (!Number.isFinite(baseTime)) return false;
    }

    let totalDuration = 0;
    let sawSamples = false;
    let durationComplete = true;
    for (const child of children) {
      if (child.type !== 'trun') continue;
      const body = child.bodyStart;
      const end = child.end;
      if (end - body < 8) return false;
      const flags = readU32(payload, body) & 0xffffff;
      const count = readU32(payload, body + 4);
      let offset = body + 8;
      if (flags & 0x000001) {
        if (offset + 4 > end) return false;
        offset += 4;
      }
      if (flags & 0x000004) {
        if (offset + 4 > end) return false;
        offset += 4;
      }
      const perSampleBytes =
        (flags & 0x000100 ? 4 : 0) +
        (flags & 0x000200 ? 4 : 0) +
        (flags & 0x000400 ? 4 : 0) +
        (flags & 0x000800 ? 4 : 0);
      if (count === 0) continue;
      sawSamples = true;
      if (perSampleBytes > 0 && count * perSampleBytes > end - offset) return false;
      if (perSampleBytes === 0 && fallbackDuration <= 0) {
        durationComplete = false;
      } else if (flags & 0x000100) {
        for (let i = 0; i < count; i += 1) {
          totalDuration += readU32(payload, offset);
          offset += perSampleBytes;
        }
      } else {
        totalDuration += count * fallbackDuration;
      }
    }
    if (!sawSamples) continue;
    if (!durationComplete || !(totalDuration > 0)) return false;

    const state = fragments.get(trackId) ?? { nextTime: 0, end: 0 };
    const start = baseTime ?? state.nextTime;
    const end = start + totalDuration;
    if (!Number.isFinite(end)) return false;
    state.nextTime = end;
    if (end > state.end) state.end = end;
    fragments.set(trackId, state);
  }
  return true;
}

function computeMp4FragmentDuration(
  moov: Mp4Moov,
  fragments: Map<number, Mp4FragmentTrack>,
): number | null {
  const timescales = new Map<number, number>();
  for (const track of moov.tracks) {
    if (track.id > 0 && track.timescale > 0) timescales.set(track.id, track.timescale);
  }
  let duration = 0;
  for (const [trackId, state] of fragments) {
    const timescale = timescales.get(trackId);
    if (!timescale) continue;
    const seconds = state.end / timescale;
    if (Number.isFinite(seconds) && seconds > duration) duration = seconds;
  }
  return duration > 0 ? duration : null;
}

function finishMp4Info(
  moov: Mp4Moov,
  fragmentDuration: number | null,
): PublishClipMediaInfo | null {
  const videoTrack =
    moov.tracks.find(
      (track) => track.handler === 'vide' && track.width > 0 && track.height > 0,
    ) ?? moov.tracks.find((track) => track.width > 0 && track.height > 0);
  if (!videoTrack) return null;

  let duration = 0;
  if (fragmentDuration !== null && fragmentDuration > 0) {
    duration = fragmentDuration;
  } else if (moov.movieDuration > 0) {
    duration = moov.movieDuration / moov.movieTimescale;
  } else if (moov.fragmentDuration > 0) {
    duration = moov.fragmentDuration / moov.movieTimescale;
  } else if (!moov.fragmented) {
    for (const track of moov.tracks) {
      if (track.tkhdDuration > 0) {
        duration = Math.max(duration, track.tkhdDuration / moov.movieTimescale);
      }
      if (track.mdhdDuration > 0 && track.timescale > 0) {
        duration = Math.max(duration, track.mdhdDuration / track.timescale);
      }
    }
  }
  if (!(duration > 0) || !Number.isFinite(duration)) return null;

  return {
    durationSeconds: duration,
    width: videoTrack.width,
    height: videoTrack.height,
    aspectRatio: matchPublishClipAspectRatio(videoTrack.width, videoTrack.height),
  };
}

async function parseMp4Clip(cursor: ByteStreamCursor): Promise<PublishClipMediaInfo | null> {
  let sawFtyp = false;
  let sawMdat = false;
  let moov: Mp4Moov | null = null;
  const fragments = new Map<number, Mp4FragmentTrack>();

  while (true) {
    const header = await cursor.read(8);
    if (!header) {
      if (cursor.ended) break;
      return null;
    }
    const type = ascii(header, 4, 4);
    let size = readU32(header, 0);
    let headerSize = 8;
    let extendsToEnd = false;
    if (size === 1) {
      const extended = await cursor.read(8);
      if (!extended) return null;
      size = readU64(extended, 0);
      headerSize = 16;
    } else if (size === 0) {
      extendsToEnd = true;
    }
    if (extendsToEnd) {
      if (type === 'mdat') {
        if (!sawFtyp || !moov || moov.fragmented) return null;
        const firstByte = await cursor.read(1);
        if (!firstByte) return null;
        const media = finishMp4Info(moov, null);
        if (!media) return null;
        await cursor.cancel();
        return media;
      }
      if (type === 'moov') {
        if (!sawFtyp || !sawMdat) return null;
        const payload = await cursor.readRemaining(MP4_MAX_MOOV_BYTES);
        if (!payload || payload.byteLength === 0) return null;
        const parsed = parseMp4Moov(payload);
        if (!parsed || parsed.fragmented) return null;
        return finishMp4Info(parsed, null);
      }
      break;
    }
    if (!Number.isFinite(size) || size < headerSize) return null;
    const payloadSize = size - headerSize;

    if (type === 'ftyp') {
      sawFtyp = true;
      if (!(await cursor.skip(payloadSize))) return null;
      continue;
    }
    if (type === 'moov') {
      if (payloadSize <= 0 || payloadSize > MP4_MAX_MOOV_BYTES) return null;
      const payload = await cursor.read(payloadSize);
      if (!payload) return null;
      const parsed = parseMp4Moov(payload);
      if (!parsed) return null;
      moov = parsed;
      if (!parsed.fragmented && sawMdat) {
        const early = finishMp4Info(parsed, null);
        if (early) {
          await cursor.cancel();
          return early;
        }
      }
      continue;
    }
    if (type === 'mdat') {
      if (!sawFtyp || payloadSize <= 0) return null;
      sawMdat = true;
      if (moov && !moov.fragmented) {
        const early = finishMp4Info(moov, null);
        if (early) {
          await cursor.cancel();
          return early;
        }
      }
      if (!(await cursor.skip(payloadSize))) return null;
      continue;
    }
    if (type === 'moof') {
      if (!moov || payloadSize <= 0 || payloadSize > MP4_MAX_MOOF_BYTES) return null;
      const payload = await cursor.read(payloadSize);
      if (!payload) return null;
      if (!parseMp4Moof(payload, moov, fragments)) return null;
      continue;
    }
    if (!(await cursor.skip(payloadSize))) return null;
  }

  if (!sawFtyp || !moov || !sawMdat) return null;
  return finishMp4Info(moov, computeMp4FragmentDuration(moov, fragments));
}

/* ------------------------------------------------------------------ */
/* WebM                                                                */
/* ------------------------------------------------------------------ */

const EBML_ID_HEADER = 0x1a45dfa3;
const EBML_ID_SEGMENT = 0x18538067;
const EBML_ID_INFO = 0x1549a966;
const EBML_ID_TRACKS = 0x1654ae6b;
const EBML_ID_CLUSTER = 0x1f43b675;
const EBML_ID_SEEK_HEAD = 0x114d9b74;
const EBML_ID_CUES = 0x1c53bb6b;
const EBML_ID_ATTACHMENTS = 0x1941a469;
const EBML_ID_CHAPTERS = 0x1043a770;
const EBML_ID_TAGS = 0x1254c367;
const SEGMENT_CHILD_IDS = new Set([
  EBML_ID_INFO,
  EBML_ID_TRACKS,
  EBML_ID_CLUSTER,
  EBML_ID_SEEK_HEAD,
  EBML_ID_CUES,
  EBML_ID_ATTACHMENTS,
  EBML_ID_CHAPTERS,
  EBML_ID_TAGS,
]);

interface WebmVideoTrack {
  trackNumber: number;
  defaultDurationNs: number;
  width: number;
  height: number;
}

interface WebmParseState {
  timecodeScale: number;
  infoDurationSeconds: number | null;
  videoTrack: WebmVideoTrack | null;
  sawVideoBlock: boolean;
  pending: EbmlStreamHeader | null;
  lastVideoTimestamp: number | null;
  frameDelta: number;
  maxVideoEnd: number;
}

interface EbmlByteElement {
  id: number;
  bodyStart: number;
  end: number;
}

interface EbmlStreamHeader {
  id: number;
  size: number | null;
  headerSize: number;
}

function readEbmlElementFromBytes(
  bytes: Uint8Array,
  offset: number,
  end: number,
): EbmlByteElement | null {
  if (offset >= end) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let idLength = 1;
  let mask = 0x80;
  while (idLength <= 4 && (first & mask) === 0) {
    idLength += 1;
    mask >>= 1;
  }
  if (idLength > 4 || offset + idLength >= end) return null;
  let id = first;
  for (let i = 1; i < idLength; i += 1) id = id * 256 + bytes[offset + i];
  let pos = offset + idLength;
  if (pos >= end) return null;
  const sizeFirst = bytes[pos];
  if (sizeFirst === 0) return null;
  pos += 1;
  let sizeLength = 1;
  let sizeMask = 0x80;
  while (sizeLength <= 8 && (sizeFirst & sizeMask) === 0) {
    sizeLength += 1;
    sizeMask >>= 1;
  }
  if (sizeLength > 8 || pos + sizeLength - 1 > end) return null;
  let size = sizeFirst & (sizeMask - 1);
  let unknown = size === sizeMask - 1;
  for (let i = 1; i < sizeLength; i += 1) {
    const byte = bytes[pos];
    pos += 1;
    if (byte !== 0xff) unknown = false;
    size = size * 256 + byte;
  }
  if (unknown || !Number.isSafeInteger(size) || pos + size > end) return null;
  return { id, bodyStart: pos, end: pos + size };
}

function scanEbmlBytes(bytes: Uint8Array, start: number, end: number): EbmlByteElement[] {
  const elements: EbmlByteElement[] = [];
  let pos = start;
  while (pos < end) {
    const element = readEbmlElementFromBytes(bytes, pos, end);
    if (!element) throw new Error('INVALID_MEDIA');
    elements.push(element);
    pos = element.end;
  }
  return elements;
}

function readEbmlUint(bytes: Uint8Array, start: number, end: number): number {
  if (end - start > 8) throw new Error('INVALID_MEDIA');
  let value = 0;
  for (let pos = start; pos < end; pos += 1) {
    value = value * 256 + bytes[pos];
    if (!Number.isSafeInteger(value)) throw new Error('INVALID_MEDIA');
  }
  return value;
}

function parseWebmInfo(bytes: Uint8Array): {
  timecodeScale: number;
  durationSeconds: number | null;
} {
  let timecodeScale = 1_000_000;
  let durationUnits: number | null = null;
  for (const element of scanEbmlBytes(bytes, 0, bytes.length)) {
    if (element.id === 0x2ad7b1) {
      const value = readEbmlUint(bytes, element.bodyStart, element.end);
      if (value > 0) timecodeScale = value;
    } else if (element.id === 0x4489) {
      const length = element.end - element.bodyStart;
      let value = Number.NaN;
      if (length === 4) value = readF32(bytes, element.bodyStart);
      else if (length === 8) value = readF64(bytes, element.bodyStart);
      if (Number.isFinite(value) && value > 0) durationUnits = value;
    }
  }
  return {
    timecodeScale,
    durationSeconds:
      durationUnits === null ? null : (durationUnits * timecodeScale) / 1_000_000_000,
  };
}

function parseWebmTracks(bytes: Uint8Array): WebmVideoTrack | null {
  for (const element of scanEbmlBytes(bytes, 0, bytes.length)) {
    if (element.id !== 0xae) continue;
    let trackNumber = 0;
    let trackType = 0;
    let defaultDurationNs = 0;
    let pixelWidth = 0;
    let pixelHeight = 0;
    let displayWidth = 0;
    let displayHeight = 0;

    for (const child of scanEbmlBytes(bytes, element.bodyStart, element.end)) {
      if (child.id === 0xd7) {
        trackNumber = readEbmlUint(bytes, child.bodyStart, child.end);
      } else if (child.id === 0x83) {
        trackType = readEbmlUint(bytes, child.bodyStart, child.end);
      } else if (child.id === 0x23e383) {
        defaultDurationNs = readEbmlUint(bytes, child.bodyStart, child.end);
      } else if (child.id === 0xe0) {
        for (const video of scanEbmlBytes(bytes, child.bodyStart, child.end)) {
          if (video.id === 0xb0) pixelWidth = readEbmlUint(bytes, video.bodyStart, video.end);
          else if (video.id === 0xba) pixelHeight = readEbmlUint(bytes, video.bodyStart, video.end);
          else if (video.id === 0x54b0) displayWidth = readEbmlUint(bytes, video.bodyStart, video.end);
          else if (video.id === 0x54ba) displayHeight = readEbmlUint(bytes, video.bodyStart, video.end);
        }
      }
    }

    if (trackType !== 1) continue;
    const width = displayWidth > 0 && displayHeight > 0 ? displayWidth : pixelWidth;
    const height = displayWidth > 0 && displayHeight > 0 ? displayHeight : pixelHeight;
    if (width > 0 && height > 0) {
      return { trackNumber, defaultDurationNs, width, height };
    }
  }
  return null;
}

async function readEbmlStreamHeader(
  cursor: ByteStreamCursor,
): Promise<EbmlStreamHeader | null> {
  const firstBytes = await cursor.read(1);
  if (!firstBytes) {
    if (cursor.ended) return null;
    throw new Error('INVALID_MEDIA');
  }
  const first = firstBytes[0];
  if (first === 0) throw new Error('INVALID_MEDIA');
  let idLength = 1;
  let mask = 0x80;
  while (idLength <= 4 && (first & mask) === 0) {
    idLength += 1;
    mask >>= 1;
  }
  if (idLength > 4) throw new Error('INVALID_MEDIA');
  let id = first;
  for (let i = 1; i < idLength; i += 1) {
    const byte = await cursor.read(1);
    if (!byte) throw new Error('INVALID_MEDIA');
    id = id * 256 + byte[0];
  }

  const sizeFirstBytes = await cursor.read(1);
  if (!sizeFirstBytes) throw new Error('INVALID_MEDIA');
  const sizeFirst = sizeFirstBytes[0];
  if (sizeFirst === 0) throw new Error('INVALID_MEDIA');
  let sizeLength = 1;
  let sizeMask = 0x80;
  while (sizeLength <= 8 && (sizeFirst & sizeMask) === 0) {
    sizeLength += 1;
    sizeMask >>= 1;
  }
  if (sizeLength > 8) throw new Error('INVALID_MEDIA');
  let size = sizeFirst & (sizeMask - 1);
  let unknown = size === sizeMask - 1;
  for (let i = 1; i < sizeLength; i += 1) {
    const byte = await cursor.read(1);
    if (!byte) throw new Error('INVALID_MEDIA');
    if (byte[0] !== 0xff) unknown = false;
    size = size * 256 + byte[0];
  }
  if (unknown) {
    return { id, size: null, headerSize: idLength + sizeLength };
  }
  if (!Number.isSafeInteger(size)) throw new Error('INVALID_MEDIA');
  return { id, size, headerSize: idLength + sizeLength };
}

function parseWebmTrackNumber(bytes: Uint8Array): {
  trackNumber: number;
  length: number;
} {
  if (bytes.length < 1 || bytes[0] === 0) throw new Error('INVALID_MEDIA');
  const first = bytes[0];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || length > bytes.length) throw new Error('INVALID_MEDIA');
  let trackNumber = first & (mask - 1);
  for (let i = 1; i < length; i += 1) {
    trackNumber = trackNumber * 256 + bytes[i];
    if (!Number.isSafeInteger(trackNumber)) throw new Error('INVALID_MEDIA');
  }
  return { trackNumber, length };
}

async function readWebmBlockHead(
  cursor: ByteStreamCursor,
  payloadSize: number,
): Promise<{ trackNumber: number; relativeTimecode: number } | null> {
  if (payloadSize < 3) throw new Error('INVALID_MEDIA');
  const headLength = Math.min(payloadSize, 10);
  const head = await cursor.read(headLength);
  if (!head) throw new Error('INVALID_MEDIA');
  const { trackNumber, length } = parseWebmTrackNumber(head);
  if (length + 2 > head.length) throw new Error('INVALID_MEDIA');
  const rawTimecode = readU16(head, length);
  const relativeTimecode = rawTimecode & 0x8000 ? rawTimecode - 0x10000 : rawTimecode;
  const remaining = payloadSize - headLength;
  if (remaining > 0 && !(await cursor.skip(remaining))) throw new Error('INVALID_MEDIA');
  return { trackNumber, relativeTimecode };
}

function recordWebmBlock(
  state: WebmParseState,
  trackNumber: number,
  timecode: number,
  blockDuration = 0,
): void {
  if (!state.videoTrack || trackNumber !== state.videoTrack.trackNumber) return;
  state.sawVideoBlock = true;
  const previous = state.lastVideoTimestamp;
  if (previous !== null) {
    const delta = timecode - previous;
    if (delta > 0 && delta <= 10_000) state.frameDelta = delta;
    if (timecode > previous) state.lastVideoTimestamp = timecode;
  } else {
    state.lastVideoTimestamp = timecode;
  }
  if (blockDuration > 0) {
    state.maxVideoEnd = Math.max(state.maxVideoEnd, timecode + blockDuration);
  }
}

async function parseWebmBlockGroup(
  cursor: ByteStreamCursor,
  end: number,
  state: WebmParseState,
  clusterTimecode: number,
): Promise<void> {
  let blockTimecode: number | null = null;
  let blockTrackNumber = 0;
  let blockDuration = 0;
  while (cursor.position < end) {
    const header = await readEbmlStreamHeader(cursor);
    if (!header || header.size === null) throw new Error('INVALID_MEDIA');
    const bodyEnd = cursor.position + header.size;
    if (bodyEnd > end) throw new Error('INVALID_MEDIA');
    if (header.id === 0xa1) {
      const info = await readWebmBlockHead(cursor, header.size);
      if (!info) throw new Error('INVALID_MEDIA');
      blockTrackNumber = info.trackNumber;
      blockTimecode = clusterTimecode + info.relativeTimecode;
    } else if (header.id === 0x9b) {
      if (header.size > 8) throw new Error('INVALID_MEDIA');
      const bytes = await cursor.read(header.size);
      if (!bytes) throw new Error('INVALID_MEDIA');
      blockDuration = readEbmlUint(bytes, 0, bytes.length);
    } else if (!(await cursor.skip(header.size))) {
      throw new Error('INVALID_MEDIA');
    }
    if (cursor.position !== bodyEnd) throw new Error('INVALID_MEDIA');
  }
  if (blockTimecode !== null) {
    recordWebmBlock(state, blockTrackNumber, blockTimecode, blockDuration);
  }
}

async function parseWebmCluster(
  cursor: ByteStreamCursor,
  end: number | null,
  state: WebmParseState,
): Promise<void> {
  let clusterTimecode = 0;
  while (end === null || cursor.position < end) {
    const header = await readEbmlStreamHeader(cursor);
    if (!header) {
      if (end === null && cursor.ended) return;
      throw new Error('INVALID_MEDIA');
    }
    if (end === null && SEGMENT_CHILD_IDS.has(header.id)) {
      state.pending = header;
      return;
    }
    if (header.size === null) throw new Error('INVALID_MEDIA');
    const bodyEnd = cursor.position + header.size;
    if (end !== null && bodyEnd > end) throw new Error('INVALID_MEDIA');
    if (header.id === 0xe7) {
      if (header.size > 8) throw new Error('INVALID_MEDIA');
      const bytes = await cursor.read(header.size);
      if (!bytes) throw new Error('INVALID_MEDIA');
      clusterTimecode = readEbmlUint(bytes, 0, bytes.length);
    } else if (header.id === 0xa3) {
      const info = await readWebmBlockHead(cursor, header.size);
      if (!info) throw new Error('INVALID_MEDIA');
      recordWebmBlock(state, info.trackNumber, clusterTimecode + info.relativeTimecode);
    } else if (header.id === 0xa0) {
      await parseWebmBlockGroup(cursor, bodyEnd, state, clusterTimecode);
    } else if (!(await cursor.skip(header.size))) {
      throw new Error('INVALID_MEDIA');
    }
    if (cursor.position !== bodyEnd) throw new Error('INVALID_MEDIA');
  }
}

async function parseWebmSegment(
  cursor: ByteStreamCursor,
  size: number | null,
  state: WebmParseState,
): Promise<void> {
  const end = size === null ? null : cursor.position + size;
  while (end === null || cursor.position < end) {
    const header = state.pending ?? (await readEbmlStreamHeader(cursor));
    state.pending = null;
    if (!header) {
      if (end === null && cursor.ended) break;
      throw new Error('INVALID_MEDIA');
    }
    if (end !== null && cursor.position > end) throw new Error('INVALID_MEDIA');
    if (header.id === EBML_ID_INFO) {
      if (header.size === null || header.size > WEBM_MAX_INFO_BYTES) {
        throw new Error('INVALID_MEDIA');
      }
      if (end !== null && cursor.position + header.size > end) throw new Error('INVALID_MEDIA');
      const payload = await cursor.read(header.size);
      if (!payload) throw new Error('INVALID_MEDIA');
      const info = parseWebmInfo(payload);
      state.timecodeScale = info.timecodeScale;
      if (info.durationSeconds !== null) state.infoDurationSeconds = info.durationSeconds;
    } else if (header.id === EBML_ID_TRACKS) {
      if (header.size === null || header.size > WEBM_MAX_TRACKS_BYTES) {
        throw new Error('INVALID_MEDIA');
      }
      if (end !== null && cursor.position + header.size > end) throw new Error('INVALID_MEDIA');
      const payload = await cursor.read(header.size);
      if (!payload) throw new Error('INVALID_MEDIA');
      const track = parseWebmTracks(payload);
      if (track) state.videoTrack = track;
    } else if (header.id === EBML_ID_CLUSTER) {
      if (header.size !== null && end !== null && cursor.position + header.size > end) {
        throw new Error('INVALID_MEDIA');
      }
      await parseWebmCluster(
        cursor,
        header.size === null ? null : cursor.position + header.size,
        state,
      );
      if (state.infoDurationSeconds !== null && state.sawVideoBlock) {
        await cursor.cancel();
        return;
      }
    } else {
      if (header.size === null) throw new Error('INVALID_MEDIA');
      if (end !== null && cursor.position + header.size > end) throw new Error('INVALID_MEDIA');
      if (!(await cursor.skip(header.size))) throw new Error('INVALID_MEDIA');
    }
  }
}

function estimateWebmDuration(state: WebmParseState): number | null {
  if (state.lastVideoTimestamp === null) return null;
  const scale = state.timecodeScale > 0 ? state.timecodeScale : 1_000_000;
  let frameDuration = state.frameDelta;
  if (state.videoTrack && state.videoTrack.defaultDurationNs > 0) {
    frameDuration = state.videoTrack.defaultDurationNs / scale;
  }
  if (!(frameDuration > 0)) frameDuration = 1_000_000_000 / 30 / scale;
  const frameSeconds = (frameDuration * scale) / 1_000_000_000;
  if (frameSeconds > 1) frameDuration = 1_000_000_000 / 30 / scale;
  const endUnits = Math.max(state.maxVideoEnd, state.lastVideoTimestamp + frameDuration);
  return (endUnits * scale) / 1_000_000_000;
}

async function parseWebmClip(cursor: ByteStreamCursor): Promise<PublishClipMediaInfo | null> {
  let sawHeader = false;
  const state: WebmParseState = {
    timecodeScale: 1_000_000,
    infoDurationSeconds: null,
    videoTrack: null,
    sawVideoBlock: false,
    pending: null,
    lastVideoTimestamp: null,
    frameDelta: 0,
    maxVideoEnd: Number.NEGATIVE_INFINITY,
  };

  while (true) {
    const header = await readEbmlStreamHeader(cursor);
    if (!header) {
      if (cursor.ended) break;
      throw new Error('INVALID_MEDIA');
    }
    if (header.id === EBML_ID_HEADER) {
      if (header.size === null || header.size > 4096) throw new Error('INVALID_MEDIA');
      if (!(await cursor.skip(header.size))) throw new Error('INVALID_MEDIA');
      sawHeader = true;
    } else if (header.id === EBML_ID_SEGMENT) {
      await parseWebmSegment(cursor, header.size, state);
      break;
    } else {
      if (header.size === null) throw new Error('INVALID_MEDIA');
      if (!(await cursor.skip(header.size))) throw new Error('INVALID_MEDIA');
    }
  }

  if (!sawHeader || !state.videoTrack || !state.sawVideoBlock) return null;
  let duration = state.infoDurationSeconds;
  if (!(duration !== null && duration > 0 && Number.isFinite(duration))) {
    duration = estimateWebmDuration(state);
  }
  if (!(duration !== null && duration > 0 && Number.isFinite(duration))) return null;

  return {
    durationSeconds: duration,
    width: state.videoTrack.width,
    height: state.videoTrack.height,
    aspectRatio: matchPublishClipAspectRatio(state.videoTrack.width, state.videoTrack.height),
  };
}

export async function readPublishClipMediaInfo(
  stream: ReadableStream<Uint8Array>,
  mimeType: PublishClipMimeType,
): Promise<PublishClipMediaInfo | null> {
  const cursor = new ByteStreamCursor(stream);
  try {
    return mimeType === 'video/mp4' ? await parseMp4Clip(cursor) : await parseWebmClip(cursor);
  } catch {
    return null;
  } finally {
    await cursor.cancel();
  }
}
