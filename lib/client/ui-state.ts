export type UploadPhase = 'idle' | 'uploading' | 'analyzing' | 'error';

export interface UploadUiState {
  phase: UploadPhase;
  fileName?: string;
  progress: number;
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
