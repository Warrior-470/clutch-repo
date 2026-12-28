import type { AspectRatioId } from '@/lib/types';

export type UploadPhase = 'idle' | 'uploading' | 'analyzing' | 'error';
export type VodPrepStage = 'downloading' | 'analyzing' | 'assembling';

export interface UploadUiState {
  phase: UploadPhase;
  fileName?: string;
  progress: number;
  /** Current step of a hosted VOD link import while it prepares in this browser. */
  stage?: VodPrepStage;
  /** True when the hosted preview reads and saves the file in this browser. */
  local?: boolean;
  /** True when the import started from a pasted VOD link. */
  vod?: boolean;
  error?: string;
}

export type ExportPhase = 'idle' | 'working' | 'done' | 'error';

export interface ExportUiState {
  phase: ExportPhase;
  title: string;
  aspectRatio?: AspectRatioId;
  fileName?: string;
  url?: string;
  size?: number;
  duration?: number;
  hasCaptions?: boolean;
  hasHeader?: boolean;
  error?: string;
}
