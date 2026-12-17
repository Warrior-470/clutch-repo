export type CaptionStyleId = 'punch' | 'clean' | 'flare';
export type FrameLayout = 'crop' | 'blur';
export type SourceKind = 'demo' | 'upload';

export interface Cue {
  /** Stream time in seconds. */
  start: number;
  end: number;
  /** Clean, uppercase display words. */
  words: string[];
  /** Index of the word that gets the accent color. */
  accent: number;
}

export interface Factors {
  hook: number;
  energy: number;
  emotion: number;
  pacing: number;
}

export interface Moment {
  id: string;
  /** Stream time in seconds. */
  start: number;
  end: number;
  title: string;
  summary: string;
  tags: string[];
  score: number;
  factors: Factors;
  cues: Cue[];
}

export interface AnalysisResult {
  duration: number;
  moments: Moment[];
  /** Normalized loudness values (0..1) sampled evenly across the stream. */
  energy: number[];
  transcript: boolean;
  /** True when there was no usable sound or speech, so clips were split evenly. */
  evenSplit: boolean;
  notice?: string;
}

export interface UploadResponse {
  uploadId: string;
  title: string;
}

export interface StreamSource {
  kind: SourceKind;
  title: string;
  duration: number;
  videoUrl: string;
  uploadId?: string;
  transcript: boolean;
  evenSplit: boolean;
  notice?: string;
  energy: number[];
}

export interface ClipRange {
  start: number;
  end: number;
}

export interface ExportRequest {
  sourceKind: SourceKind;
  uploadId?: string;
  start: number;
  end: number;
  layout: FrameLayout;
  focusX: number;
  captions: boolean;
  captionStyle: CaptionStyleId;
  /** Absolute stream times. The server clips them to the chosen range. */
  cues: Cue[];
  title: string;
  rank: number;
  score: number;
}

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
  confidence?: number;
  punctuated_word?: string;
}

export const MIN_CLIP_SECONDS = 5;
export const MAX_CLIP_SECONDS = 45;
export const MAX_STREAM_SECONDS = 3600;
