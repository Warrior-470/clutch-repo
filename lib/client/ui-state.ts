export type UploadPhase = 'idle' | 'uploading' | 'analyzing' | 'error';

export interface UploadUiState {
  phase: UploadPhase;
  fileName?: string;
  progress: number;
  /** True when the hosted preview reads and saves the file in this browser. */
  local?: boolean;
  error?: string;
}

export type ExportPhase = 'idle' | 'working' | 'done' | 'error';

export interface ExportUiState {
  phase: ExportPhase;
  title: string;
  fileName?: string;
  url?: string;
  size?: number;
  duration?: number;
  hasCaptions?: boolean;
  error?: string;
}
