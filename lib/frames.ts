import type {
  AspectRatioId,
  BackdropColorId,
  BackdropPatternId,
  BackdropStyle,
  FrameLayout,
} from './types';

export interface AspectRatioMeta {
  name: string;
  width: number;
  height: number;
  /** Scale for captions, relative to the 1080x1920 design. */
  scale: number;
  /** Distance from the bottom edge to the caption block, as a percent of height. */
  captionBottomPct: number;
  /** Preview width multiplier against the 9:16 preview width. */
  previewWidthFactor: number;
}

export interface FrameSettings {
  aspectRatio: AspectRatioId;
  layout: FrameLayout;
  backdrop: BackdropStyle;
  backdropColor: BackdropColorId;
  backdropPattern: BackdropPatternId;
}

export interface FrameSettingsInput {
  aspectRatio?: unknown;
  layout?: unknown;
  backdrop?: unknown;
  backdropColor?: unknown;
  backdropPattern?: unknown;
}

export type BackdropMode = 'none' | BackdropStyle;

export interface FrameExportPlan extends FrameSettings {
  width: number;
  height: number;
  scale: number;
  captionBottomPct: number;
  backdropMode: BackdropMode;
}

export const ASPECT_RATIO_IDS: AspectRatioId[] = ['9:16', '4:5', '1:1', '16:9'];

export const ASPECT_RATIOS: Record<AspectRatioId, AspectRatioMeta> = {
  '9:16': {
    name: 'Full portrait',
    width: 1080,
    height: 1920,
    scale: 1,
    captionBottomPct: 22.4,
    previewWidthFactor: 1,
  },
  '4:5': {
    name: 'Portrait',
    width: 1080,
    height: 1350,
    scale: 1,
    captionBottomPct: 22.4,
    previewWidthFactor: 1.2,
  },
  '1:1': {
    name: 'Square',
    width: 1080,
    height: 1080,
    scale: 0.88,
    captionBottomPct: 22.4,
    previewWidthFactor: 1.32,
  },
  '16:9': {
    name: 'Landscape',
    width: 1920,
    height: 1080,
    scale: 0.72,
    captionBottomPct: 20.5,
    previewWidthFactor: 2.1,
  },
};

export const DEFAULT_ASPECT_RATIO: AspectRatioId = '9:16';
const DEFAULT_BACKDROP_STYLE: BackdropStyle = 'blur';
const DEFAULT_BACKDROP_COLOR: BackdropColorId = 'navy';
const DEFAULT_BACKDROP_PATTERN: BackdropPatternId = 'stripes';

export const DEFAULT_FRAME_SETTINGS: FrameSettings = {
  aspectRatio: DEFAULT_ASPECT_RATIO,
  layout: 'crop',
  backdrop: DEFAULT_BACKDROP_STYLE,
  backdropColor: DEFAULT_BACKDROP_COLOR,
  backdropPattern: DEFAULT_BACKDROP_PATTERN,
};

export const BACKDROP_STYLE_IDS: BackdropStyle[] = ['blur', 'color', 'pattern'];

export const BACKDROP_COLORS: Record<
  BackdropColorId,
  { label: string; base: string; accent: string }
> = {
  ink: { label: 'Ink', base: '#0B0D12', accent: '#2B3140' },
  navy: { label: 'Navy', base: '#14213D', accent: '#2C4678' },
  plum: { label: 'Plum', base: '#2D1F3A', accent: '#5B4070' },
  lime: { label: 'Lime', base: '#384715', accent: '#D7FF3F' },
  coral: { label: 'Coral', base: '#5B2A22', accent: '#FF8A6B' },
  cream: { label: 'Cream', base: '#EFE7D6', accent: '#D2C4AA' },
};

export const BACKDROP_COLOR_IDS = Object.keys(BACKDROP_COLORS) as BackdropColorId[];

export const BACKDROP_PATTERNS: Record<BackdropPatternId, { label: string }> = {
  stripes: { label: 'Stripes' },
  dots: { label: 'Dots' },
  grid: { label: 'Grid' },
  checker: { label: 'Checker' },
};

export const BACKDROP_PATTERN_IDS = Object.keys(BACKDROP_PATTERNS) as BackdropPatternId[];

function normalizeAspectRatio(value: unknown): AspectRatioId {
  return ASPECT_RATIO_IDS.includes(value as AspectRatioId)
    ? (value as AspectRatioId)
    : DEFAULT_ASPECT_RATIO;
}

function normalizeBackdropStyle(value: unknown): BackdropStyle {
  return BACKDROP_STYLE_IDS.includes(value as BackdropStyle)
    ? (value as BackdropStyle)
    : DEFAULT_BACKDROP_STYLE;
}

function normalizeBackdropColor(value: unknown): BackdropColorId {
  return BACKDROP_COLOR_IDS.includes(value as BackdropColorId)
    ? (value as BackdropColorId)
    : DEFAULT_BACKDROP_COLOR;
}

function normalizeBackdropPattern(value: unknown): BackdropPatternId {
  return BACKDROP_PATTERN_IDS.includes(value as BackdropPatternId)
    ? (value as BackdropPatternId)
    : DEFAULT_BACKDROP_PATTERN;
}

/** Only 9:16 and 16:9 allow the Crop layout. Other ratios always fit. */
export function supportsCropLayout(aspectRatio: AspectRatioId): boolean {
  return aspectRatio === '9:16' || aspectRatio === '16:9';
}

/** Layout used when a ratio is selected or an older saved edit has no layout. */
export function defaultFrameLayout(aspectRatio: AspectRatioId): FrameLayout {
  return aspectRatio === '9:16' ? 'crop' : 'fit';
}

/**
 * Resolves frame settings from saved edits, export requests, and form state.
 * Older saved edits used layout "blur" for Fit with a blurred backdrop.
 * 4:5 and 1:1 always fit. 16:9 defaults to fit but keeps an explicit crop.
 */
export function resolveFrameSettings(input: FrameSettingsInput): FrameSettings {
  const aspectRatio = normalizeAspectRatio(input.aspectRatio);
  const legacyBlur = input.layout === 'blur';
  let layout: FrameLayout;
  if (!supportsCropLayout(aspectRatio)) {
    layout = 'fit';
  } else if (legacyBlur || input.layout === 'fit') {
    layout = 'fit';
  } else if (input.layout === 'crop') {
    layout = 'crop';
  } else {
    layout = defaultFrameLayout(aspectRatio);
  }
  return {
    aspectRatio,
    layout,
    backdrop:
      legacyBlur && input.backdrop === undefined
        ? DEFAULT_BACKDROP_STYLE
        : normalizeBackdropStyle(input.backdrop),
    backdropColor: normalizeBackdropColor(input.backdropColor),
    backdropPattern: normalizeBackdropPattern(input.backdropPattern),
  };
}

/** One export plan for the Node route and the hosted browser renderer. */
export function planFrameExport(input: FrameSettingsInput): FrameExportPlan {
  const frame = resolveFrameSettings(input);
  const ratio = ASPECT_RATIOS[frame.aspectRatio];
  return {
    ...frame,
    width: ratio.width,
    height: ratio.height,
    scale: ratio.scale,
    captionBottomPct: ratio.captionBottomPct,
    backdropMode: frame.layout === 'fit' ? frame.backdrop : 'none',
  };
}

/** Pattern tile size in pixels for a frame with the given short side. */
export function backdropPatternTile(shortSide: number): number {
  return Math.max(24, Math.round(shortSide / 12));
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function isBackdropAccentPixel(
  x: number,
  y: number,
  patternId: BackdropPatternId,
  tile: number,
): boolean {
  switch (patternId) {
    case 'dots': {
      const radius = tile * 0.17;
      const cx = (x % tile) - tile / 2;
      const cy = (y % tile) - tile / 2;
      return cx * cx + cy * cy <= radius * radius;
    }
    case 'grid': {
      const line = Math.max(1, Math.round(tile * 0.055));
      return x % tile < line || y % tile < line;
    }
    case 'checker': {
      const half = tile / 2;
      return (Math.floor(x / half) + Math.floor(y / half)) % 2 === 0;
    }
    case 'stripes':
    default: {
      const stripe = Math.max(2, Math.round(tile * 0.38));
      return x % tile < stripe;
    }
  }
}

/** RGBA pixels for one tile of a solid backdrop or pattern. Shared by browser and Node exports. */
export function backdropTileRgba(
  colorId: BackdropColorId,
  style: BackdropStyle,
  patternId: BackdropPatternId,
  tile: number,
): Uint8ClampedArray {
  const { base, accent } = BACKDROP_COLORS[colorId];
  const baseRgb = hexToRgb(base);
  const accentRgb = hexToRgb(accent);
  const safeTile = Math.max(4, Math.round(tile));
  const pixels = new Uint8ClampedArray(safeTile * safeTile * 4);
  const usePattern = style === 'pattern';
  for (let y = 0; y < safeTile; y += 1) {
    for (let x = 0; x < safeTile; x += 1) {
      const rgb =
        usePattern && isBackdropAccentPixel(x, y, patternId, safeTile) ? accentRgb : baseRgb;
      const offset = (y * safeTile + x) * 4;
      pixels[offset] = rgb[0];
      pixels[offset + 1] = rgb[1];
      pixels[offset + 2] = rgb[2];
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

/**
 * CSS background for previews and swatches. The pattern tile uses the same
 * relative geometry as backdropTileRgba; previews set --pattern-tile from
 * the frame short side.
 */
export function backdropBackgroundCss(
  style: BackdropStyle,
  colorId: BackdropColorId,
  patternId: BackdropPatternId,
): string {
  const { base, accent } = BACKDROP_COLORS[colorId];
  if (style !== 'pattern') return base;
  const size = 'var(--pattern-tile, 28px)';
  switch (patternId) {
    case 'dots':
      return `radial-gradient(circle closest-side at 50% 50%, ${accent} 0 34%, transparent 34.5%) 0 0 / ${size} ${size}, ${base}`;
    case 'grid':
      return (
        `linear-gradient(${accent} 0 5.5%, transparent 5.5%) 0 0 / ${size} ${size}, ` +
        `linear-gradient(90deg, ${accent} 0 5.5%, transparent 5.5%) 0 0 / ${size} ${size}, ${base}`
      );
    case 'checker':
      return `conic-gradient(${base} 0 25%, ${accent} 0 50%, ${base} 0 75%, ${accent} 0 100%) 0 0 / ${size} ${size}`;
    case 'stripes':
    default:
      return `linear-gradient(90deg, ${accent} 0 38%, ${base} 38% 100%) 0 0 / ${size} ${size}`;
  }
}
