'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { normalizeHeader } from '@/lib/header';
import type { ExportRequest } from '@/lib/types';
import { renderClip } from '@/lib/client/api';
import type { ExportUiState } from '@/lib/client/ui-state';

const IDLE: ExportUiState = { phase: 'idle', title: '' };

function exportErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { name, message } = error as { name?: unknown; message?: unknown };
    if (name === 'TimeoutError') return 'The render timed out. Try again with a shorter clip.';
    if (typeof message === 'string' && message) return message;
  }
  return 'The clip could not be rendered. Try again.';
}

export function useClipExport(showToast: (message: string) => void) {
  const [exportState, setExportState] = useState<ExportUiState>(IDLE);
  const urlRef = useRef<string | null>(null);
  const workingRef = useRef(false);
  const lastRequestRef = useRef<ExportRequest | null>(null);

  useEffect(() => {
    return () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };
  }, []);

  const runExport = useCallback(
    async (request: ExportRequest) => {
      if (workingRef.current) return;
      workingRef.current = true;

      const hasCaptions = request.captions && request.cues.length > 0;
      const hasHeader = Boolean(normalizeHeader(request.header));
      const duration = request.end - request.start;
      lastRequestRef.current = request;

      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
      setExportState({
        phase: 'working',
        title: request.title,
        aspectRatio: request.aspectRatio,
        hasCaptions,
        hasHeader,
        duration,
      });

      try {
        const { blob, fileName } = await renderClip(request);
        const url = URL.createObjectURL(blob);
        urlRef.current = url;

        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();

        setExportState({
          phase: 'done',
          title: request.title,
          aspectRatio: request.aspectRatio,
          fileName,
          url,
          size: blob.size,
          duration,
          hasCaptions,
          hasHeader,
        });
        showToast(`Exported ${fileName}`);
      } catch (error) {
        setExportState({
          phase: 'error',
          title: request.title,
          aspectRatio: request.aspectRatio,
          hasCaptions,
          error: exportErrorMessage(error),
        });
      } finally {
        workingRef.current = false;
      }
    },
    [showToast],
  );

  const closeExportModal = useCallback(() => {
    if (workingRef.current) return;
    const currentUrl = urlRef.current;
    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
      urlRef.current = null;
    }
    lastRequestRef.current = null;
    setExportState(IDLE);
  }, []);

  const retryExport = useCallback(() => {
    const request = lastRequestRef.current;
    if (request) void runExport(request);
  }, [runExport]);

  return { exportState, runExport, retryExport, closeExportModal };
}
