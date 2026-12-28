/** Longest title header text kept from an input or export request. */
export const HEADER_MAX_CHARS = 48;

/** Share of the frame width a header line may use. */
export const HEADER_WIDTH = 0.87;

/** Header font size as a share of the frame's short side. */
export const HEADER_SIZE = 0.062;

/** Distance from the top edge to the header, as a share of frame height. */
export const HEADER_TOP = 0.062;

const HEADER_LINE_MAX = 20;
const HEADER_MAX_LINES = 2;
/** Average Archivo Black glyph width, as a share of font size. */
const HEADER_GLYPH_EM = 0.72;

/** Cleans header text from edits and export requests. Blank means no header. */
export function normalizeHeader(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, HEADER_MAX_CHARS).trim();
}

/**
 * Splits a title header into short centered lines. Text past the last line is
 * cut and ends with an ellipsis, like "Kai calls speed…".
 */
export function headerLines(value: unknown): string[] {
  const text = normalizeHeader(value);
  if (!text) return [];
  const words = text.split(' ');
  const lines: string[] = [];
  let line = '';
  let next = 0;
  for (; next < words.length; next += 1) {
    const candidate = line ? `${line} ${words[next]}` : words[next];
    if (candidate.length <= HEADER_LINE_MAX || !line) {
      line = candidate;
      continue;
    }
    if (lines.length === HEADER_MAX_LINES - 1) break;
    lines.push(line);
    line = words[next];
  }
  if (next < words.length) {
    const room = HEADER_LINE_MAX - 1;
    const kept = line.split(' ');
    while (kept.length > 1 && kept.join(' ').length > room) kept.pop();
    line = `${kept.join(' ').slice(0, room).trimEnd()}…`;
  }
  lines.push(line);
  return lines;
}

/** Shrinks header text so its longest line fits inside the available width. */
export function fitHeaderFontSize(
  lines: string[],
  availableWidth: number,
  baseSize: number,
  minSize: number,
): number {
  if (lines.length === 0) return baseSize;
  const chars = Math.max(1, ...lines.map((line) => line.length));
  return Math.max(minSize, Math.min(baseSize, availableWidth / (chars * HEADER_GLYPH_EM)));
}
