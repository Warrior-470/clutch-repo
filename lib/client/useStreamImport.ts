'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Moment, StreamSource } from '@/lib/types';
import type { UploadUiState } from '@/lib/client/ui-state';
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_MB,
  UPLOAD_FORMAT_ERROR,
  isSupportedUpload,
} from '@/lib/upload';
import { analyzeUpload, discardUpload, isAbortError, uploadStream } from '@/lib/client/api';

const IDLE: UploadUiState = { phase: 'idle', progress: 0 };

interface UseStreamImportOptions {
  /** Upload currently shown in the studio, if any. It is deleted after a new import succeeds. */
  currentUploadId?: string;
  onImported: (source: StreamSource, moments: Moment[]) => void;
  onToast: (message: string) => void;
}

function momentCountLabel(count: number): string {
  return `${count} moment${count === 1 ? '' : 's'}`;
}

export function useStreamImport({
  currentUploadId,
  onImported,
  onToast,
}: UseStreamImportOptions) {
  const [uploadState, setUploadState] = useState<UploadUiState>(IDLE);
  const controllerRef = useRef<AbortController | null>(null);
  const urlRef = useRef<string | null>(null);
  const currentUploadIdRef = useRef(currentUploadId);

  useEffect(() => {
    currentUploadIdRef.current = currentUploadId;
  }, [currentUploadId]);

  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, []);

  const startUpload = useCallback(
    async (file: File) => {
      if (controllerRef.current) return;

      if (!isSupportedUpload(file.name, file.type)) {
        setUploadState({
          phase: 'error',
          progress: 0,
          fileName: file.name,
          error: UPLOAD_FORMAT_ERROR,
        });
        return;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        setUploadState({
          phase: 'error',
          progress: 0,
          fileName: file.name,
          error: `That file is larger than ${MAX_UPLOAD_MB} MB. Trim it or export a smaller VOD first.`,
        });
        return;
      }

      const controller = new AbortController();
      controllerRef.current = controller;
      // Send the id up front so a cancelled upload can be deleted even if the
      // server finishes writing it after the browser has stopped listening.
      const requestId = crypto.randomUUID();
      let uploadedId: string | undefined = requestId;
      setUploadState({ phase: 'uploading', progress: 0, fileName: file.name });

      try {
        const uploaded = await uploadStream(file, {
          uploadId: requestId,
          signal: controller.signal,
          onProgress: (progress) => {
            if (controllerRef.current === controller && !controller.signal.aborted) {
              setUploadState((previous) =>
                previous.phase === 'uploading' ? { ...previous, progress } : previous,
              );
            }
          },
        });
        uploadedId = uploaded.uploadId;
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          return;
        }

        setUploadState({ phase: 'analyzing', progress: 1, fileName: file.name });
        const analysis = await analyzeUpload(uploadedId, controller.signal);
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          return;
        }

        const objectUrl = URL.createObjectURL(file);
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = objectUrl;

        const previousUploadId = currentUploadIdRef.current;
        const nextSource: StreamSource = {
          kind: 'upload',
          title: uploaded.title,
          duration: analysis.duration,
          videoUrl: objectUrl,
          uploadId: uploaded.uploadId,
          transcript: analysis.transcript,
          evenSplit: analysis.evenSplit,
          notice: analysis.notice,
          energy: Array.isArray(analysis.energy) ? analysis.energy : [],
        };

        setUploadState(IDLE);
        onImported(nextSource, analysis.moments);
        if (previousUploadId && previousUploadId !== uploaded.uploadId) {
          discardUpload(previousUploadId);
        }
        onToast(`${momentCountLabel(analysis.moments.length)} found. Top score ${analysis.moments[0].score}.`);
      } catch (error) {
        if (uploadedId) discardUpload(uploadedId);
        if (controller.signal.aborted || isAbortError(error)) return;
        setUploadState({
          phase: 'error',
          progress: 0,
          fileName: file.name,
          error: error instanceof Error ? error.message : 'Something went wrong while reading this stream.',
        });
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    },
    [onImported, onToast],
  );

  /** Cancels an active import or closes a finished error dialog. */
  const closeUpload = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setUploadState(IDLE);
  }, []);

  /** Releases the local preview URL and server files when leaving an upload for the demo. */
  const leaveUpload = useCallback(() => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    if (currentUploadIdRef.current) discardUpload(currentUploadIdRef.current);
  }, []);

  return { uploadState, startUpload, closeUpload, leaveUpload };
}
