/** Builds small valid MP4 and WebM files for Publish media tests. */

function u16(value) {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function u32(value) {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function i16(value) {
  return u16(value & 0xffff);
}

function ascii(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function concat(...parts) {
  let size = 0;
  for (const part of parts) size += part.byteLength;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function box(type, ...parts) {
  const body = concat(...parts);
  return concat(u32(8 + body.byteLength), ascii(type), body);
}

const IDENTITY_MATRIX = concat(
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x40000000),
);

function makeFtyp() {
  return box('ftyp', ascii('isom'), u32(1), ascii('isom'), ascii('mp41'));
}

function makeMvhd(durationUnits, timescale) {
  return box(
    'mvhd',
    u32(0),
    u32(0),
    u32(0),
    u32(timescale),
    u32(durationUnits),
    u32(0x00010000),
    u16(0x0100),
    new Uint8Array(10),
    IDENTITY_MATRIX,
    new Uint8Array(24),
    u32(2),
  );
}

function makeTkhd(durationUnits, width, height) {
  return box(
    'tkhd',
    u32(3),
    u32(0),
    u32(0),
    u32(1),
    u32(0),
    u32(durationUnits),
    new Uint8Array(8),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    IDENTITY_MATRIX,
    u32(Math.round(width * 65536)),
    u32(Math.round(height * 65536)),
  );
}

function makeMdhd(durationUnits, timescale) {
  return box(
    'mdhd',
    u32(0),
    u32(0),
    u32(0),
    u32(timescale),
    u32(durationUnits),
    u16(0x55c4),
    u16(0),
  );
}

function makeHdlr() {
  return box(
    'hdlr',
    u32(0),
    u32(0),
    ascii('vide'),
    new Uint8Array(12),
    ascii('VideoHandler\0'),
  );
}

function makeMoov({
  duration,
  timescale = 1000,
  width,
  height,
  fragmented = false,
  trexDefaultDuration = 0,
  initDuration = 0,
}) {
  const durationUnits = Math.round(duration * timescale);
  const trackDurationUnits = fragmented ? initDuration : durationUnits;
  const trak = box(
    'trak',
    makeTkhd(trackDurationUnits, width, height),
    box('mdia', makeMdhd(trackDurationUnits, timescale), makeHdlr()),
  );
  const mvex = fragmented
    ? box(
        'mvex',
        ...(trexDefaultDuration > 0
          ? [box('trex', u32(0), u32(1), u32(1), u32(trexDefaultDuration), u32(0), u32(0))]
          : []),
      )
    : null;
  return box(
    'moov',
    makeMvhd(fragmented ? 0 : durationUnits, timescale),
    trak,
    ...(mvex ? [mvex] : []),
  );
}

function padWithFreeBox(bytes, size) {
  if (!size || bytes.byteLength >= size) return bytes;
  const remaining = size - bytes.byteLength;
  if (remaining < 8) return bytes;
  return concat(bytes, box('free', new Uint8Array(remaining - 8)));
}

/** Builds a progressive MP4 with real duration and track dimensions in its moov box. */
export function makeMp4Fixture({
  duration = 12.5,
  width = 1080,
  height = 1920,
  size = 0,
  includeMdat = true,
} = {}) {
  const base = concat(
    makeFtyp(),
    makeMoov({ duration, width, height }),
    ...(includeMdat ? [box('mdat', new Uint8Array(16))] : []),
  );
  if (!size) return base;
  return padWithFreeBox(base, size);
}

/**
 * Builds a fragmented MP4 with mvhd duration zero and the real duration in
 * moof/traf/trun sample durations, like Chrome MediaRecorder output.
 */
export function makeFragmentedMp4Fixture({
  duration = 12.5,
  width = 1080,
  height = 1920,
  timescale = 1000,
  durationSource = 'tfhd',
  staleInitDuration = false,
  includeMdat = true,
} = {}) {
  const sampleDuration = 100;
  const sampleCount = Math.round((duration * timescale) / sampleDuration);
  const tfhd =
    durationSource === 'tfhd'
      ? box('tfhd', u32(0x000008), u32(1), u32(sampleDuration))
      : box('tfhd', u32(0), u32(1));
  const tfdt = box('tfdt', u32(0), u32(0));
  const trun =
    durationSource === 'trun'
      ? box(
          'trun',
          u32(0x000100),
          u32(sampleCount),
          ...Array.from({ length: sampleCount }, () => u32(sampleDuration)),
        )
      : box('trun', u32(0), u32(sampleCount));
  const moof = box('moof', box('traf', tfhd, tfdt, trun));
  return concat(
    makeFtyp(),
    makeMoov({
      duration,
      timescale,
      width,
      height,
      fragmented: true,
      trexDefaultDuration: durationSource === 'trex' ? sampleDuration : 0,
      initDuration: staleInitDuration ? Math.round(0.6 * timescale) : 0,
    }),
    moof,
    ...(includeMdat ? [box('mdat', new Uint8Array(16))] : []),
  );
}

function ebmlId(id) {
  const bytes = [];
  let value = id;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return new Uint8Array(bytes);
}

function ebmlSize(size) {
  let length = 1;
  while (length < 8 && size >= 2 ** (7 * length) - 1) length += 1;
  const bytes = new Uint8Array(length);
  let value = size;
  for (let i = length - 1; i >= 1; i -= 1) {
    bytes[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  const marker = 1 << (8 - length);
  bytes[0] = marker | value;
  return bytes;
}

function ebmlElement(id, ...parts) {
  const payload = concat(...parts);
  return concat(ebmlId(id), ebmlSize(payload.byteLength), payload);
}

function ebmlUnknownSize() {
  return new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
}

function ebmlUint(value) {
  if (value === 0) return new Uint8Array([0]);
  const bytes = [];
  let remaining = value;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  return new Uint8Array(bytes);
}

function ebmlFloat64(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, false);
  return bytes;
}

function makeWebmInfo({ duration, includeDuration, timecodeScale = 1_000_000 }) {
  const parts = [ebmlElement(0x2ad7b1, ebmlUint(timecodeScale))];
  if (includeDuration) {
    parts.push(ebmlElement(0x4489, ebmlFloat64((duration * 1_000_000_000) / timecodeScale)));
  }
  return ebmlElement(0x1549a966, ...parts);
}

function makeWebmTracks({ width, height, defaultDurationNs = 0 }) {
  const video = ebmlElement(
    0xe0,
    ebmlElement(0xb0, ebmlUint(width)),
    ebmlElement(0xba, ebmlUint(height)),
  );
  const parts = [
    ebmlElement(0xd7, ebmlUint(1)),
    ebmlElement(0x83, ebmlUint(1)),
    ...(defaultDurationNs ? [ebmlElement(0x23e383, ebmlUint(defaultDurationNs))] : []),
    video,
  ];
  return ebmlElement(0x1654ae6b, ebmlElement(0xae, ...parts));
}

function makeSimpleBlock(relativeTimecode, trackNumber = 1) {
  return ebmlElement(
    0xa3,
    new Uint8Array([0x80 | trackNumber]),
    i16(relativeTimecode),
    new Uint8Array([0x80, 0, 0, 0, 0]),
  );
}

function makeCluster({ timecode, blockTimecodes, unknownSize = false, trackNumber = 1 }) {
  const payload = concat(
    ebmlElement(0xe7, ebmlUint(timecode)),
    ...blockTimecodes.map((blockTimecode) => makeSimpleBlock(blockTimecode, trackNumber)),
  );
  const header = concat(ebmlId(0x1f43b675), unknownSize ? ebmlUnknownSize() : ebmlSize(payload.byteLength));
  return concat(header, payload);
}

/**
 * Builds a WebM file. Without Info Duration, clusters carry video blocks
 * that end one frame before the real duration so the server estimates it.
 */
export function makeWebmFixture({
  duration = 12.5,
  width = 1080,
  height = 1920,
  includeDuration = true,
  includeCluster = true,
  leadingAudioCluster = false,
  defaultDurationNs = 0,
} = {}) {
  const header = ebmlElement(
    0x1a45dfa3,
    ebmlElement(0x4286, ebmlUint(1)),
    ebmlElement(0x4282, ascii('webm')),
  );
  const info = makeWebmInfo({ duration, includeDuration });
  const tracks = makeWebmTracks({ width, height, defaultDurationNs });

  if (!includeCluster) {
    const segment = concat(ebmlId(0x18538067), ebmlUnknownSize(), info, tracks);
    return concat(header, segment);
  }

  if (leadingAudioCluster) {
    const cluster = makeCluster({
      timecode: 0,
      blockTimecodes: [0, 100],
      unknownSize: true,
      trackNumber: 2,
    });
    const segment = concat(ebmlId(0x18538067), ebmlUnknownSize(), info, cluster, tracks);
    return concat(header, segment);
  }

  if (includeDuration) {
    const cluster = makeCluster({ timecode: 0, blockTimecodes: [0, 100], unknownSize: true });
    const segment = concat(ebmlId(0x18538067), ebmlUnknownSize(), info, tracks, cluster);
    return concat(header, segment);
  }

  const frameStep = 100;
  const lastTimestamp = Math.max(frameStep, Math.round(duration * 1000) - frameStep);
  const firstCluster = makeCluster({ timecode: 0, blockTimecodes: [0, frameStep], unknownSize: true });
  const secondCluster = makeCluster({
    timecode: lastTimestamp - frameStep,
    blockTimecodes: [0, frameStep],
    unknownSize: true,
  });
  const segment = concat(
    ebmlId(0x18538067),
    ebmlUnknownSize(),
    info,
    tracks,
    firstCluster,
    secondCluster,
  );
  return concat(header, segment);
}
