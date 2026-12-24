import { NextRequest } from 'next/server';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computeEnergyFromWav,
  fallbackEnergy,
  getFfmpegPath,
  probeMedia,
  runCommand,
  type EnergyData,
} from '@/lib/server/media';
import { readUpload } from '@/lib/server/uploads';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { getDeepgramApiKey, transcribeWithDeepgram } from '@/lib/server/deepgram';
import { findMoments } from '@/lib/highlights';
import type { AnalysisResult, WordTimestamp } from '@/lib/types';
import { isUploadId } from '@/lib/upload';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const EVEN_SPLIT_NOTICE = 'No usable sound was found, so clips were split evenly and have no captions.';

export async function POST(req: NextRequest) {
  if (isWorkersRuntime()) {
    return Response.json(
      {
        error:
          'Stream analysis is unavailable in this hosted preview because it needs native FFmpeg. Run Clutch locally to analyze streams.',
      },
      { status: 501 },
    );
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Invalid analysis request.' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return Response.json({ error: 'Invalid analysis request.' }, { status: 400 });
  }
  const uploadId = (body as { uploadId?: unknown }).uploadId;
  if (!isUploadId(uploadId)) {
    return Response.json({ error: 'Invalid upload id.' }, { status: 400 });
  }

  const videoPath = await readUpload(uploadId);
  if (!videoPath) {
    return Response.json({ error: 'This upload has expired. Import the stream again.' }, { status: 404 });
  }

  let info;
  try {
    info = await probeMedia(videoPath);
  } catch {
    return Response.json({ error: 'The uploaded video is not available anymore. Import it again.' }, { status: 404 });
  }

  const duration = info.duration;
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'clutch-analyze-'));
  try {
    let energyData: EnergyData;
    let words: WordTimestamp[] | null = null;
    let notice: string | undefined;

    if (info.hasAudio) {
      const wavPath = path.join(workDir, 'audio.wav');
      try {
        await runCommand(
          getFfmpegPath(),
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
          { timeoutMs: 180_000 },
        );
        const audio = await readFile(wavPath);
        energyData = computeEnergyFromWav(audio, duration);

        const key = getDeepgramApiKey();
        if (key) {
          try {
            const transcriptWords = await transcribeWithDeepgram(audio, key);
            const valid = transcriptWords.filter(
              (w) =>
                w &&
                typeof w.word === 'string' &&
                Number.isFinite(Number(w.start)) &&
                Number.isFinite(Number(w.end)),
            );
            if (valid.length >= 10) {
              words = valid;
            } else {
              notice = 'No clear speech was found, so clips are ranked by loudness only and have no captions.';
            }
          } catch (error) {
            console.error('[analyze] Deepgram failed:', error);
            notice = `Captions are off: ${
              error instanceof Error && error.message
                ? error.message
                : 'speech-to-text failed for this stream.'
            } Clips are ranked by loudness and energy instead.`;
          }
        } else {
          notice =
            'Speech-to-text is not connected, so this stream has loudness-ranked clips without captions. Add DEEPGRAM_API_KEY to .env.local and re-import to turn on auto captions.';
        }
      } catch (error) {
        console.error('[analyze] audio extraction failed:', error);
        energyData = fallbackEnergy(duration);
      }
    } else {
      energyData = fallbackEnergy(duration);
    }

    // A flat loudness curve can only produce an even split; say so instead of claiming a ranking.
    const flatEnergy =
      energyData.energy.length === 0 ||
      Math.max(...energyData.energy) - Math.min(...energyData.energy) < 1e-6;
    const evenSplit = flatEnergy && !words;
    if (evenSplit) notice = EVEN_SPLIT_NOTICE;

    const moments = findMoments({
      duration,
      energy: energyData.energy,
      energyStep: energyData.step,
      words,
    });

    const result: AnalysisResult = {
      duration: Number(duration.toFixed(3)),
      moments,
      energy: energyData.energy,
      transcript: Boolean(words && words.length > 0),
      evenSplit,
      notice,
    };
    return Response.json(result);
  } catch (error) {
    console.error('[analyze] failed', error);
    return Response.json(
      { error: 'Could not analyze this stream. Try a shorter MP4 (H.264) file.' },
      { status: 500 },
    );
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
