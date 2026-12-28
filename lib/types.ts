export type CaptionStyleId = 'punch' | 'clean' | 'flare';
export type AspectRatioId = '9:16' | '4:5' | '1:1' | '16:9';
export type FrameLayout = 'crop' | 'fit';
export type BackdropStyle = 'blur' | 'color' | 'pattern';
export type BackdropColorId = 'ink' | 'navy' | 'plum' | 'lime' | 'coral' | 'cream';
export type BackdropPatternId = 'stripes' | 'dots' | 'grid' | 'checker';
export type SourceKind = 'demo' | 'upload';
export type LiveSessionStatus = 'connecting' | 'live' | 'ended' | 'error';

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
  /** Suggested titles for this clip, best first. */
  recommendedTitles: string[];
  /** Suggested top header labels for this clip, best first. */
  recommendedHeaders: string[];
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
  /** True when this source was cut from a live stream. */
  live?: boolean;
}

export interface LiveClipInfo {
  uploadId: string;
  title: string;
  duration: number;
  videoUrl: string;
  createdAt: number;
}

export interface LiveSessionInfo {
  id: string;
  title: string;
  status: LiveSessionStatus;
  bufferedSeconds: number;
  ready: boolean;
  error?: string;
  /** Where the stream comes from: a Twitch channel or a pasted URL. */
  source?: 'url' | 'twitch';
  /** Twitch channel login when the stream comes from Twitch. */
  twitchChannel?: string;
  /** Title of the live Twitch stream, when known. */
  streamTitle?: string;
  /** True while Clutch waits to reconnect to a dropped Twitch stream. */
  reconnecting?: boolean;
  /** True while Clutch cuts clips by itself. */
  autoClip?: boolean;
  /** True while Clutch is cutting an auto clip. */
  autoCutting?: boolean;
  /** True when hosted browser capture paused because the page was hidden. */
  paused?: boolean;
  /** True when hosted capture stopped after a clip was saved. Resume live to continue. */
  idle?: boolean;
  /** True when a manual hosted session waits for Capture and fetches fresh media on demand. */
  onDemand?: boolean;
  /** Seconds of recent stream each capture keeps. */
  windowSeconds?: number;
  /** Clips cut by auto-clip during this session, oldest first. */
  autoClips?: LiveClipInfo[];
  /** Signed relay path for browser-managed live capture in the hosted preview. */
  playbackUrl?: string;
  /** Time in ms when a Twitch playback URL expires. */
  expiresAt?: number;
}

export interface LiveCaptureResponse {
  uploadId: string;
  title: string;
  duration: number;
  videoUrl: string;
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
  aspectRatio: AspectRatioId;
  layout: FrameLayout;
  focusX: number;
  /** Style for the area outside the video when layout is fit. */
  backdrop: BackdropStyle;
  backdropColor: BackdropColorId;
  backdropPattern: BackdropPatternId;
  captions: boolean;
  captionStyle: CaptionStyleId;
  /** Absolute stream times. The server clips them to the chosen range. */
  cues: Cue[];
  title: string;
  /** Text shown at the top of the clip. Empty means no title header. */
  header?: string;
  /** Source video URL, used by the browser export in the hosted preview. */
  videoUrl?: string;
  rank: number;
}

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
  confidence?: number;
  punctuated_word?: string;
}

export const MIN_CLIP_SECONDS = 5;
export const MAX_CLIP_SECONDS = 120;
const MAX_STREAM_HOURS = 4;
export const MAX_STREAM_LIMIT_LABEL = `${MAX_STREAM_HOURS} hours`;
export const MAX_STREAM_SECONDS = MAX_STREAM_HOURS * 3600;
