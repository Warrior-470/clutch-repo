import type { AnalysisResult, ExportRequest, UploadResponse } from '@/lib/types';

const UPLOAD_TIMEOUT_MS = 20 * 60_000;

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
  file: File,
  options: {
    uploadId: string;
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

    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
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

export async function renderClip(request: ExportRequest): Promise<{ blob: Blob; fileName: string }> {
  const response = await fetch('/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(310_000),
  });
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
  void fetch(`/api/upload?id=${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
    keepalive: true,
  }).catch(() => {});
}
