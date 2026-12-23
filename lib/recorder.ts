/** MediaRecorder settings shared by Clutch clip export and the browser recorder test. */
export const RECORDER_FPS = 30;
export const RECORDER_TIMESLICE_MS = 250;
export const RECORDER_VIDEO_BITS_PER_SECOND = 6_000_000;
export const RECORDER_AUDIO_BITS_PER_SECOND = 128_000;

export interface RecorderMimeCandidate {
  mime: string;
  ext: 'mp4' | 'webm';
}

export const RECORDER_MIME_CANDIDATES: readonly RecorderMimeCandidate[] = [
  { mime: 'video/mp4;codecs=avc1,opus', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];
