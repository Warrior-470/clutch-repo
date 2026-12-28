import {
  CAPTION_HOLD_SECONDS,
  CAPTION_LINE_MAX,
  clampNumber,
  splitCueLines,
} from '@/lib/captions';
import {
  HEADER_SIZE,
  HEADER_TOP,
  HEADER_WIDTH,
  fitHeaderFontSize,
  headerLines,
} from '@/lib/header';
import type { CaptionStyleId, Cue } from '@/lib/types';

interface CaptionPreset {
  font: string;
  size: number;
  primary: string;
  accent: string;
  outline: number;
  shadow: number;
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
    shadow: 4,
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
    shadow: 2,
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
    shadow: 4,
    spacing: 1.6,
    popStart: 88,
    popOver: 105,
  },
};

/** ASS colors are &HAABBGGRR (alpha 00 = opaque, FF = transparent). */
function assColor(hex: string, alpha = 0): string {
  const clean = hex.replace('#', '');
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  const a = clampNumber(Math.round(alpha), 0, 255).toString(16).padStart(2, '0');
  return `&H${a}${b}${g}${r}`.toUpperCase();
}

function assTime(seconds: number): string {
  const total = Math.max(0, seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const cs = Math.floor((total - Math.floor(total)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAss(text: string): string {
  return text.replace(/\\/g, '/').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, ' ');
}

interface BuildAssOptions {
  clipStart: number;
  clipEnd: number;
  cues: Cue[];
  styleId: CaptionStyleId;
  /** Output frame size. Defaults to 1080x1920. */
  width?: number;
  height?: number;
  /** Size scale for captions. Defaults to 1. */
  scale?: number;
  /** Caption block distance from the bottom edge, in percent of height. */
  bottomPct?: number;
  /** Title header shown at the top of the clip. Empty means no header. */
  header?: string;
}

/**
 * Builds a styled ASS subtitle file for the chosen clip frame. Captions use
 * balanced short lines, one accented keyword and a quick pop-in animation.
 */
export function buildAss(options: BuildAssOptions): string {
  const { clipStart, clipEnd, styleId } = options;
  const preset = PRESETS[styleId] ?? PRESETS.punch;
  const lineMax = CAPTION_LINE_MAX[styleId] ?? CAPTION_LINE_MAX.punch;
  const width = options.width ?? 1080;
  const height = options.height ?? 1920;
  const uiScale = options.scale ?? 1;
  const bottomPct = options.bottomPct ?? 22.4;
  const fontSize = Math.max(1, preset.size * uiScale);
  const outline = Math.max(0.5, preset.outline * uiScale);
  const shadow = Math.max(0, preset.shadow * uiScale);
  const spacing = Math.max(0, preset.spacing * uiScale);
  const marginV = Math.round((height * bottomPct) / 100);
  const capMargin = Math.round(80 * uiScale);
  const clipDuration = Math.max(0.2, clipEnd - clipStart);
  const headerText = headerLines(options.header);
  const headerFont = fitHeaderFontSize(
    headerText,
    width * HEADER_WIDTH,
    Math.min(width, height) * HEADER_SIZE,
    12,
  );
  const headerOutline = Math.max(1, headerFont * 0.1);
  const headerMarginV = Math.round(height * HEADER_TOP);
  const primary = `${assColor(preset.primary)}&`;
  const accent = `${assColor(preset.accent)}&`;
  const outlineColor = `${assColor('#000000', 0)}&`;
  const shadowColor = `${assColor('#000000', 0x66)}&`;

  // Cues arrive validated from the export route. Convert them to clip time.
  const cleanCues = options.cues
    .map((cue) => ({
      start: Math.max(0, cue.start - clipStart),
      end: Math.min(clipDuration, cue.end - clipStart),
      words: cue.words.map((word) => escapeAss(word).toUpperCase()),
      accent: clampNumber(Math.round(cue.accent), 0, cue.words.length - 1),
    }))
    .filter((cue) => cue.end > 0.08 && cue.start < clipDuration - 0.05 && cue.end - cue.start > 0.2)
    .sort((a, b) => a.start - b.start);

  // Hold each caption through short pauses so it matches the live preview.
  for (let i = 0; i < cleanCues.length - 1; i++) {
    const cue = cleanCues[i];
    const next = cleanCues[i + 1];
    const gap = next.start - cue.end;
    if (gap > 0 && gap <= CAPTION_HOLD_SECONDS) cue.end = next.start - 0.02;
  }

  const lines: string[] = [];
  let lastEnd = -1;
  for (const cue of cleanCues) {
    let cs = Math.max(0, cue.start);
    let ce = Math.min(clipDuration - 0.02, cue.end);
    if (cs < lastEnd + 0.02) cs = lastEnd + 0.02;
    if (ce - cs < 0.2) continue;

    const wordLines = splitCueLines(cue.words, styleId);
    const maxLineChars = Math.max(
      1,
      ...wordLines.map(
        (line) =>
          line.map((idx) => cue.words[idx].length).reduce((a, b) => a + b, 0) +
          Math.max(0, line.length - 1),
      ),
    );
    const scale = maxLineChars > lineMax + 1 ? Math.min(1, (lineMax + 1) / maxLineChars) : 1;
    const fsTag = scale < 0.99 ? `\\fs${Math.round(fontSize * scale)}` : '';

    const renderLine = (line: number[]) =>
      line
        .map((idx) => {
          const word = cue.words[idx];
          if (idx === cue.accent) return `{\\c${accent}}${word}{\\c${primary}}`;
          return word;
        })
        .join(' ');

    const text = wordLines.map(renderLine).join('\\N');
    const tag = `{\\an2\\fad(50,70)\\fscx${preset.popStart}\\fscy${preset.popStart}\\t(0,130,\\fscx${preset.popOver}\\fscy${preset.popOver})\\t(130,240,\\fscx100\\fscy100)${fsTag}}`;
    lines.push(`Dialogue: 0,${assTime(cs)},${assTime(ce)},Cap,,0,0,0,,${tag}${text}`);
    lastEnd = ce;
  }

  if (headerText.length > 0) {
    const text = headerText.map((line) => escapeAss(line)).join('\\N');
    lines.push(
      `Dialogue: 0,${assTime(0)},${assTime(clipDuration)},Header,,0,0,0,,{\\an8\\fad(80,120)}${text}`,
    );
  }

  return [
    '[Script Info]',
    'Title: Clutch clip',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Cap,${preset.font},${fontSize.toFixed(1)},${primary},${accent},${outlineColor},${shadowColor},0,0,0,0,100,100,${spacing.toFixed(2)},0,1,${outline.toFixed(2)},${shadow.toFixed(2)},2,${capMargin},${capMargin},${marginV},1`,
    `Style: Header,Archivo Black,${headerFont.toFixed(1)},${primary},${primary},${outlineColor},${shadowColor},0,0,0,0,100,100,0,0,1,${headerOutline.toFixed(2)},${Math.max(0, headerOutline * 0.45).toFixed(2)},8,${capMargin},${capMargin},${headerMarginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...lines,
    '',
  ].join('\n');
}
