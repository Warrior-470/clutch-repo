'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAX_STREAM_LIMIT_LABEL,
  MAX_STREAM_SECONDS,
  type AnalysisResult,
  type Moment,
  type StreamSource,
} from '@/lib/types';
import type { UploadUiState } from '@/lib/client/ui-state';
import {
  MAX_BROWSER_UPLOAD_BYTES,
  MAX_BROWSER_UPLOAD_MB,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_MB,
  UPLOAD_FORMAT_ERROR,
  isSupportedUpload,
  titleFromFileName,
} from '@/lib/upload';
import {
  analyzeUpload,
  discardUpload,
  getRuntimeMode,
  isAbortError,
  uploadStream,
} from '@/lib/client/api';
import type { VodRange } from '@/lib/vod';
import { importVodOnServer, resolveVodLink } from '@/lib/client/vod-import';
import { setActiveHostedClipId } from '@/lib/client/hosted-clip-store';
import { clipEditsKeyForUpload, deleteClipEdits } from '@/lib/client/clip-edits';
import {
  deleteSavedUpload as removeSavedUpload,
  getActiveUploadId,
  getSavedUpload,
  listSavedUploadSummaries,
  saveUpload,
  setActiveUploadId,
  type SavedUploadSummary,
  type StoredUpload,
} from '@/lib/client/upload-store';

const IDLE: UploadUiState = { phase: 'idle', progress: 0 };
const MIN_UPLOAD_SECONDS = 8;

interface UseStreamImportOptions {
  /** Upload currently shown in the studio, if any. */
  currentUploadId?: string;
  onImported: (source: StreamSource, moments: Moment[]) => void;
  onToast: (message: string) => void;
}

function momentCountLabel(count: number): string {
  return `${count} moment${count === 1 ? '' : 's'}`;
}

function importToast(analysis: AnalysisResult, saved: boolean): string {
  const found = `${momentCountLabel(analysis.moments.length)} found. Top score ${analysis.moments[0].score}.`;
  return saved
    ? found
    : `Uploaded stream ready, but it could not be saved for reload. Use it now before closing this tab. ${found}`;
}

function sourceFromStoredUpload(record: StoredUpload, videoUrl: string): StreamSource {
  const analysis = record.analysis;
  return {
    kind: 'upload',
    title: record.title,
    duration: analysis.duration,
    videoUrl,
    uploadId: record.uploadId,
    transcript: analysis.transcript,
    evenSplit: analysis.evenSplit,
    notice: analysis.notice,
    energy: Array.isArray(analysis.energy) ? analysis.energy : [],
  };
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function useStreamImport({
  currentUploadId,
  onImported,
  onToast,
}: UseStreamImportOptions) {
  const [uploadState, setUploadState] = useState<UploadUiState>(IDLE);
  const [savedUploads, setSavedUploads] = useState<SavedUploadSummary[]>([]);
  const controllerRef = useRef<AbortController | null>(null);
  const urlsRef = useRef<Map<string, string>>(new Map());
  const currentUploadIdRef = useRef(currentUploadId);
  const mountedRef = useRef(true);
  const onImportedRef = useRef(onImported);
  const onToastRef = useRef(onToast);

  useEffect(() => {
    onImportedRef.current = onImported;
    onToastRef.current = onToast;
  }, [onImported, onToast]);

  useEffect(() => {
    currentUploadIdRef.current = currentUploadId;
  }, [currentUploadId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      for (const url of urlsRef.current.values()) URL.revokeObjectURL(url);
      urlsRef.current.clear();
    };
  }, []);

  const urlForUpload = useCallback((uploadId: string, blob: Blob): string => {
    const existing = urlsRef.current.get(uploadId);
    if (existing) return existing;
    const url = URL.createObjectURL(blob);
    urlsRef.current.set(uploadId, url);
    return url;
  }, []);

  const persistUpload = useCallback(async (record: StoredUpload): Promise<boolean> => {
    try {
      const summaries = await saveUpload(record);
      if (mountedRef.current) setSavedUploads(summaries);
      return true;
    } catch (error) {
      console.error(
        '[upload] save failed:',
        error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
      );
      return false;
    }
  }, []);

  const finishImport = useCallback(
    (record: StoredUpload, blob: Blob, saved: boolean) => {
      const objectUrl = urlForUpload(record.uploadId, blob);
      const nextSource = sourceFromStoredUpload(record, objectUrl);
      setActiveUploadId(record.uploadId);
      setActiveHostedClipId(null);
      setUploadState(IDLE);
      onImportedRef.current(nextSource, record.analysis.moments);
      onToastRef.current(importToast(record.analysis, saved));
    },
    [urlForUpload],
  );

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
      const uploadId = crypto.randomUUID();
      let uploadedId: string | undefined;

      try {
        const mode = await getRuntimeMode();
        if (controller.signal.aborted) return;

        if (mode === 'workers') {
          // The hosted preview has no FFmpeg, so it reads the file and keeps it
          // in browser storage instead of sending it to the server.
          if (file.size > MAX_BROWSER_UPLOAD_BYTES) {
            setUploadState({
              phase: 'error',
              progress: 0,
              fileName: file.name,
              error: `That file is larger than ${MAX_BROWSER_UPLOAD_MB} MB. Import a shorter stream in this browser preview.`,
            });
            return;
          }
          setUploadState({
            phase: 'uploading',
            progress: 0.35,
            fileName: file.name,
            local: true,
          });
          const { analyzeHostedClip, readBrowserVideoDuration } = await import(
            '@/lib/client/browser-media'
          );
          const probedDuration = await readBrowserVideoDuration(file);
          if (controller.signal.aborted) return;
          if (probedDuration < MIN_UPLOAD_SECONDS) {
            throw new Error('That stream is too short. Use a clip of at least 8 seconds.');
          }
          if (probedDuration > MAX_STREAM_SECONDS) {
            throw new Error(
              `That stream is longer than ${MAX_STREAM_LIMIT_LABEL}. Split it and import each part.`,
            );
          }
          setUploadState({ phase: 'analyzing', progress: 1, fileName: file.name, local: true });
          const analysis = await analyzeHostedClip(file, probedDuration);
          if (controller.signal.aborted) return;
          const record: StoredUpload = {
            uploadId,
            title: titleFromFileName(file.name),
            duration: analysis.duration,
            blob: file,
            analysis,
            createdAt: Date.now(),
          };
          const saved = await persistUpload(record);
          if (controller.signal.aborted) {
            if (saved) void removeSavedUpload(uploadId).catch(() => {});
            return;
          }
          finishImport(record, file, saved);
          return;
        }

        // Node server: upload, analyze with FFmpeg, then also save a browser copy
        // so the stream comes back after a reload.
        uploadedId = uploadId;
        setUploadState({ phase: 'uploading', progress: 0, fileName: file.name });
        const uploaded = await uploadStream(file, {
          uploadId,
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

        const record: StoredUpload = {
          uploadId: uploaded.uploadId,
          title: uploaded.title,
          duration: analysis.duration,
          blob: file,
          analysis,
          createdAt: Date.now(),
        };
        const saved = await persistUpload(record);
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          if (saved) void removeSavedUpload(uploadedId).catch(() => {});
          return;
        }
        finishImport(record, file, saved);
      } catch (error) {
        if (uploadedId) discardUpload(uploadedId);
        if (controller.signal.aborted || isAbortError(error)) return;
        setUploadState({
          phase: 'error',
          progress: 0,
          fileName: file.name,
          error: errorMessage(error, 'Something went wrong while reading this stream.'),
        });
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    },
    [finishImport, persistUpload],
  );

  const startVodLink = useCallback(
    async (rawUrl: string, range: VodRange | null = null) => {
      if (controllerRef.current) return;
      const controller = new AbortController();
      controllerRef.current = controller;
      const uploadId = crypto.randomUUID();
      let uploadedId: string | undefined;
      let displayName = 'VOD link';
      setUploadState({ phase: 'uploading', progress: 0, fileName: displayName, vod: true });

      try {
        const mode = await getRuntimeMode();
        if (controller.signal.aborted) return;

        if (mode === 'workers') {
          setUploadState((previous) =>
            previous.phase === 'uploading'
              ? { ...previous, local: true, fileName: displayName, vod: true }
              : previous,
          );
          const resolved = await resolveVodLink(rawUrl, range, controller.signal);
          if (controller.signal.aborted) return;
          displayName = resolved.title || 'Linked VOD';
          setUploadState({
            phase: 'uploading',
            progress: 0.02,
            fileName: displayName,
            local: true,
            vod: true,
            stage: 'downloading',
          });
          const { downloadHostedVod } = await import('@/lib/client/vod-import');
          const downloaded = await downloadHostedVod(
            resolved,
            controller.signal,
            (progress, stage) => {
              if (controllerRef.current === controller && !controller.signal.aborted) {
                setUploadState((previous) =>
                  previous.phase === 'uploading'
                    ? {
                        ...previous,
                        progress: Math.max(0.02, Math.min(0.99, 0.02 + progress * 0.93)),
                        stage,
                      }
                    : previous,
                );
              }
            },
          );
          if (controller.signal.aborted) return;
          const { blob, analysis: streamAnalysis } = downloaded;
          setUploadState({
            phase: 'uploading',
            progress: 1,
            fileName: displayName,
            local: true,
            vod: true,
            stage: 'assembling',
          });
          const { analyzeHostedClip, readBrowserVideoDuration } = await import(
            '@/lib/client/browser-media'
          );
          const probedDuration = await readBrowserVideoDuration(blob);
          if (controller.signal.aborted) return;
          if (probedDuration < MIN_UPLOAD_SECONDS) {
            throw new Error('That VOD is too short. Use a VOD of at least 8 seconds.');
          }
          if (probedDuration > MAX_STREAM_SECONDS + 3) {
            throw new Error(
              `That VOD is longer than ${MAX_STREAM_LIMIT_LABEL}. Choose a start time and a length of ${MAX_STREAM_LIMIT_LABEL} or less.`,
            );
          }
          setUploadState({
            phase: 'analyzing',
            progress: 1,
            fileName: displayName,
            local: true,
            vod: true,
          });
          const analysis = streamAnalysis ?? (await analyzeHostedClip(blob, probedDuration));
          if (controller.signal.aborted) return;
          const record: StoredUpload = {
            uploadId,
            title: displayName,
            duration: analysis.duration,
            blob,
            analysis,
            createdAt: Date.now(),
          };
          const saved = await persistUpload(record);
          if (controller.signal.aborted) {
            if (saved) void removeSavedUpload(uploadId).catch(() => {});
            return;
          }
          finishImport(record, blob, saved);
          return;
        }

        // Node server: download the VOD, analyze it with FFmpeg, then load a
        // browser copy for preview and reload support.
        const uploaded = await importVodOnServer(rawUrl, range, controller.signal);
        uploadedId = uploaded.uploadId;
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          return;
        }
        displayName = uploaded.title || displayName;
        setUploadState({
          phase: 'analyzing',
          progress: 1,
          fileName: displayName,
          vod: true,
        });
        const analysis = await analyzeUpload(uploadedId, controller.signal);
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          return;
        }
        let blob: Blob;
        try {
          const response = await fetch(
            `/api/upload?id=${encodeURIComponent(uploadedId)}`,
            { cache: 'no-store', signal: controller.signal },
          );
          if (!response.ok) throw new Error('load failed');
          blob = await response.blob();
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) throw error;
          throw new Error('The VOD was analyzed, but its video could not be loaded for preview.');
        }
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          return;
        }
        const record: StoredUpload = {
          uploadId: uploaded.uploadId,
          title: displayName,
          duration: analysis.duration,
          blob,
          analysis,
          createdAt: Date.now(),
        };
        const saved = await persistUpload(record);
        if (controller.signal.aborted) {
          discardUpload(uploadedId);
          if (saved) void removeSavedUpload(uploadedId).catch(() => {});
          return;
        }
        finishImport(record, blob, saved);
      } catch (error) {
        if (uploadedId) discardUpload(uploadedId);
        if (controller.signal.aborted || isAbortError(error)) return;
        setUploadState({
          phase: 'error',
          progress: 0,
          fileName: displayName,
          vod: true,
          error: errorMessage(error, 'Could not check that VOD link. Try again.'),
        });
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    },
    [finishImport, persistUpload],
  );

  /** Cancels an active import or closes a finished error dialog. */
  const closeUpload = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setUploadState(IDLE);
  }, []);

  /** Opens one upload saved in this browser. */
  const openSavedUpload = useCallback(
    async (uploadId: string): Promise<void> => {
      if (!uploadId || currentUploadIdRef.current === uploadId) return;
      try {
        const record = await getSavedUpload(uploadId);
        if (!mountedRef.current) return;
        if (!record) {
          setSavedUploads((previous) => previous.filter((item) => item.uploadId !== uploadId));
          if (getActiveUploadId() === uploadId) setActiveUploadId(null);
          onToastRef.current('That saved upload is no longer in this browser.');
          return;
        }
        const objectUrl = urlForUpload(uploadId, record.blob);
        const nextSource = sourceFromStoredUpload(record, objectUrl);
        setActiveUploadId(uploadId);
        setActiveHostedClipId(null);
        onImportedRef.current(nextSource, record.analysis.moments);
      } catch {
        if (mountedRef.current) onToastRef.current('Could not open the saved upload. Try again.');
      }
    },
    [urlForUpload],
  );

  /** Deletes one saved upload, its edits, and its server copy in Node mode. */
  const deleteUpload = useCallback(async (uploadId: string): Promise<boolean> => {
    if (!uploadId) return false;
    const wasActive = currentUploadIdRef.current === uploadId;
    try {
      const summaries = await removeSavedUpload(uploadId);
      deleteClipEdits(clipEditsKeyForUpload(uploadId));
      discardUpload(uploadId);
      if (!wasActive) {
        const url = urlsRef.current.get(uploadId);
        if (url) {
          URL.revokeObjectURL(url);
          urlsRef.current.delete(uploadId);
        }
      }
      if (getActiveUploadId() === uploadId) setActiveUploadId(null);
      if (mountedRef.current) setSavedUploads(summaries);
      return true;
    } catch (error) {
      console.error(
        '[upload] delete failed:',
        error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
      );
      if (mountedRef.current) onToastRef.current('Could not delete the saved upload. Try again.');
      return false;
    }
  }, []);

  /** Releases the local preview URL when leaving an upload for the demo. The saved copy stays. */
  const leaveUpload = useCallback(() => {
    setActiveUploadId(null);
    const activeId = currentUploadIdRef.current;
    if (!activeId) return;
    const url = urlsRef.current.get(activeId);
    if (url) {
      URL.revokeObjectURL(url);
      urlsRef.current.delete(activeId);
    }
  }, []);

  // Restore the saved uploads and the last open upload after a reload.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const summaries = await listSavedUploadSummaries();
        if (cancelled || !mountedRef.current) return;
        setSavedUploads(summaries);
        const activeId = getActiveUploadId();
        if (!activeId) return;
        if (!summaries.some((item) => item.uploadId === activeId)) {
          setActiveUploadId(null);
          return;
        }
        if (currentUploadIdRef.current) return;
        const record = await getSavedUpload(activeId);
        if (cancelled || !mountedRef.current) return;
        if (!record) {
          setActiveUploadId(null);
          return;
        }
        if (currentUploadIdRef.current) return;
        const objectUrl = urlForUpload(record.uploadId, record.blob);
        const nextSource = sourceFromStoredUpload(record, objectUrl);
        onImportedRef.current(nextSource, record.analysis.moments);
        onToastRef.current('Restored your uploaded stream.');
      } catch {
        // The page still works when browser storage is unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [urlForUpload]);

  return {
    uploadState,
    savedUploads,
    startUpload,
    startVodLink,
    closeUpload,
    leaveUpload,
    openSavedUpload,
    deleteUpload,
  };
}
