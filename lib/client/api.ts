import type {
  AnalysisResult,
  ExportRequest,
  LiveCaptureResponse,
  LiveSessionInfo,
  UploadResponse,
} from '@/lib/types';
import { getUploadExtension, mimeForExtension } from '@/lib/upload';

const UPLOAD_TIMEOUT_MS = 20 * 60_000;

export type AppRuntime = 'node' | 'workers';

// The Workers build always runs on Workers, so it needs no health request to know.
const BUILT_RUNTIME: AppRuntime | null =
  process.env.NEXT_PUBLIC_CLUTCH_RUNTIME === 'workers' ? 'workers' : null;
let runtimePromise: Promise<AppRuntime> | null = null;
let knownRuntime: AppRuntime | null = BUILT_RUNTIME;

async function fetchRuntimeMode(): Promise<AppRuntime> {
  const response = await fetch('/api/health', { cache: 'no-store' });
  if (!response.ok) throw new Error('Health check failed');
  const payload = (await response.json()) as { runtime?: unknown };
  return payload.runtime === 'workers' ? 'workers' : 'node';
}

/** Tells whether the page talks to a Node server or the hosted Workers preview. */
export function getRuntimeMode(): Promise<AppRuntime> {
  if (BUILT_RUNTIME) return Promise.resolve(BUILT_RUNTIME);
  if (!runtimePromise) {
    runtimePromise = fetchRuntimeMode()
      .catch(() => fetchRuntimeMode())
      .then((mode) => {
        knownRuntime = mode;
        return mode;
      })
      .catch(() => {
        runtimePromise = null;
        knownRuntime = null;
        throw new Error('Could not reach Clutch. Check your connection and try again.');
      });
  }
  return runtimePromise;
}

function abortError(): DOMException {
  return new DOMException('The request was cancelled.', 'AbortError');
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === 'string' && payload.error) return payload.error;
  } catch {
    // Use the fallback message when the body is not JSON.
  }
  return fallback;
}

export function uploadStream(
  file: Blob,
  options: {
    uploadId: string;
    fileName?: string;
    signal: AbortSignal;
    onProgress: (progress: number) => void;
  },
): Promise<UploadResponse> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(abortError());
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    const onAbort = () => xhr.abort();
    const finish = (next: () => void) => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', onAbort);
      next();
    };

    const fileName = options.fileName || (file instanceof File ? file.name : 'stream.mp4');
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(fileName));
    xhr.setRequestHeader('X-Upload-Id', options.uploadId);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress(Math.min(1, event.loaded / event.total));
    };
    xhr.onload = () => {
      let data: (UploadResponse & { error?: string }) | null = null;
      try {
        data = JSON.parse(xhr.responseText) as UploadResponse & { error?: string };
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.uploadId) {
        options.onProgress(1);
        finish(() => resolve(data as UploadResponse));
      } else {
        finish(() => reject(new Error(data?.error || 'The upload failed. Check the file and try again.')));
      }
    };
    xhr.onerror = () =>
      finish(() => reject(new Error('The upload failed. Check your connection and try again.')));
    xhr.ontimeout = () =>
      finish(() => reject(new Error('The upload timed out. Try again with a smaller file or better connection.')));
    xhr.onabort = () => finish(() => reject(abortError()));

    options.signal.addEventListener('abort', onAbort, { once: true });
    xhr.send(file);
  });
}

export async function analyzeUpload(uploadId: string, signal: AbortSignal): Promise<AnalysisResult> {
  const response = await fetch('/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId }),
    signal,
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not analyze this stream. Try again.'));
  }
  let data: AnalysisResult;
  try {
    data = (await response.json()) as AnalysisResult;
  } catch {
    throw new Error('Could not read the analysis result. Try again.');
  }
  if (!data || !Array.isArray(data.moments) || data.moments.length === 0) {
    throw new Error('No clear moments were found in this stream. Try a longer clip.');
  }
  return data;
}

/**
 * Re-uploads a saved browser copy under the same upload id after the server copy
 * is gone. Local live clips with the buffer off are saved in hosted clip storage
 * instead of the upload store, so check there too.
 */
async function restoreServerUpload(uploadId: string, videoUrl?: string): Promise<boolean> {
  const { getSavedUpload } = await import('@/lib/client/upload-store');
  let record: { title: string; blob: Blob } | null = await getSavedUpload(uploadId);
  if (!record) {
    const { getSavedHostedClip } = await import('@/lib/client/hosted-clip-store');
    record = await getSavedHostedClip(uploadId);
  }
  let title = record?.title || 'stream';
  let blob = record?.blob ?? null;
  if (!blob && videoUrl?.startsWith('blob:')) {
    try {
      const response = await fetch(videoUrl);
      if (response.ok) {
        blob = await response.blob();
        title = 'live clip';
      }
    } catch {
      // Report the missing upload when the in-memory clip cannot be read either.
    }
  }
  if (!blob || blob.size === 0) return false;
  const ext = getUploadExtension('', blob.type) || 'mp4';
  const fileName = `${title}.${ext}`;
  const file = new File([blob], fileName, {
    type: blob.type || mimeForExtension(ext),
  });
  await uploadStream(file, {
    uploadId,
    fileName,
    signal: new AbortController().signal,
    onProgress: () => {},
  });
  return true;
}

function fetchExport(request: ExportRequest): Promise<Response> {
  return fetch('/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(310_000),
  });
}

export async function renderClip(request: ExportRequest): Promise<{ blob: Blob; fileName: string }> {
  const mode = await getRuntimeMode();
  if (mode === 'workers') {
    const { renderClipInBrowser } = await import('@/lib/client/browser-media');
    return renderClipInBrowser(request);
  }
  let response = await fetchExport(request);
  if (response.status === 404 && request.sourceKind === 'upload' && request.uploadId) {
    const restored = await restoreServerUpload(request.uploadId, request.videoUrl);
    if (restored) response = await fetchExport(request);
  }
  if (!response.ok) {
    throw new Error(await responseError(response, 'The clip could not be rendered. Try again.'));
  }
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('The render returned an empty file. Try again.');
  const fileName =
    response.headers.get('X-Clip-Filename') ||
    `clutch-clip-${String(request.rank).padStart(2, '0')}.mp4`;
  return { blob, fileName };
}

/** Best-effort deletion of a stored upload. */
export function discardUpload(uploadId: string): void {
  if (knownRuntime === 'workers') return;
  void fetch(`/api/upload?id=${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
    keepalive: true,
  }).catch(() => {});
}

export interface StartLiveInput {
  url?: string;
  twitch?: string;
  autoClip?: boolean;
  windowSeconds?: number;
}

export async function startLiveStream(
  input: StartLiveInput,
  signal: AbortSignal,
): Promise<LiveSessionInfo> {
  const response = await fetch('/api/live/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not connect to this live stream.'));
  }
  const data = (await response.json()) as LiveSessionInfo;
  if (!data || typeof data.id !== 'string') {
    throw new Error('Could not read the live stream response. Try again.');
  }
  return data;
}

async function fetchLiveSession(
  url: string,
  signal?: AbortSignal,
): Promise<LiveSessionInfo | null> {
  const response = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not read the live stream status.'));
  }
  const data = (await response.json()) as LiveSessionInfo;
  if (!data || typeof data.id !== 'string') {
    throw new Error('Could not read the live stream response. Try again.');
  }
  return data;
}

export function getLiveStatus(
  id: string,
  signal?: AbortSignal,
): Promise<LiveSessionInfo | null> {
  return fetchLiveSession(`/api/live/status?id=${encodeURIComponent(id)}`, signal);
}

export async function getActiveLiveSessions(signal?: AbortSignal): Promise<LiveSessionInfo[]> {
  const response = await fetch('/api/live/sessions', {
    method: 'GET',
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return [];
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not read the live streams.'));
  }
  const data = (await response.json()) as { sessions?: unknown };
  if (!data || !Array.isArray(data.sessions)) {
    throw new Error('Could not read the live streams. Try again.');
  }
  return data.sessions.filter(
    (item): item is LiveSessionInfo =>
      Boolean(item) && typeof item === 'object' && typeof (item as LiveSessionInfo).id === 'string',
  );
}

export async function captureLiveClip(
  id: string,
  seconds: number,
): Promise<LiveCaptureResponse> {
  const response = await fetch('/api/live/capture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, seconds }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not cut this live moment. Try again.'));
  }
  const data = (await response.json()) as LiveCaptureResponse;
  if (!data || typeof data.uploadId !== 'string' || typeof data.videoUrl !== 'string') {
    throw new Error('Could not read the captured live clip. Try again.');
  }
  return data;
}

export async function setLiveAuto(
  id: string,
  options: { enabled?: boolean; windowSeconds?: number },
): Promise<LiveSessionInfo> {
  const response = await fetch('/api/live/auto', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, ...options }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(await responseError(response, 'Could not change auto-clip. Try again.'));
  }
  const data = (await response.json()) as LiveSessionInfo;
  if (!data || typeof data.id !== 'string') {
    throw new Error('Could not read the live stream response. Try again.');
  }
  return data;
}

export async function stopLiveStream(id: string): Promise<void> {
  const response = await fetch('/api/live/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
    keepalive: true,
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(await responseError(response, 'Could not stop the live stream.'));
  }
}
