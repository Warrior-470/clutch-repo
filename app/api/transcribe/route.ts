import { NextRequest } from 'next/server';
import { getDeepgramApiKey, transcribeWithDeepgram } from '@/lib/server/deepgram';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { isSameOriginRequest } from '@/lib/server/request';
import { allowTranscribeRequest } from '@/lib/server/transcribe-guard';
import type { WordTimestamp } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_AUDIO_BYTES = 30 * 1024 * 1024;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Transcribes a short WAV file sent by the browser. The hosted preview uses
 * this route for live clips because it cannot extract audio on the server.
 */
export async function POST(req: NextRequest) {
  if (!isWorkersRuntime()) return jsonError('This route is only for the hosted preview.', 404);
  if (!isSameOriginRequest(req)) return jsonError('This route is only available inside Clutch.', 403);
  const key = getDeepgramApiKey();
  if (!key) {
    return Response.json({
      words: [] as WordTimestamp[],
      configured: false,
      notice:
        'Speech-to-text is not connected, so this clip has loudness-ranked moments without captions.',
    });
  }
  if (!(await allowTranscribeRequest(req))) {
    return Response.json(
      { error: 'Too many transcription requests. Wait a minute and try again.' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }
  const declaredBytes = Number(req.headers.get('content-length') || 0);
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_AUDIO_BYTES) {
    return jsonError('The audio is too long to transcribe.', 413);
  }
  const contentType = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'audio/wav' && contentType !== 'audio/x-wav' && contentType !== 'audio/wave') {
    return jsonError('Send WAV audio to transcribe.', 415);
  }
  let audio: Uint8Array;
  try {
    audio = new Uint8Array(await req.arrayBuffer());
  } catch {
    return jsonError('Could not read the audio.', 400);
  }
  if (audio.length < 44) return jsonError('The audio is too short to transcribe.', 422);
  if (audio.length > MAX_AUDIO_BYTES) return jsonError('The audio is too long to transcribe.', 413);
  try {
    const words = await transcribeWithDeepgram(audio, key);
    return Response.json({ words, configured: true });
  } catch (error) {
    return jsonError(
      error instanceof Error && error.message ? error.message : 'Speech-to-text failed for this clip.',
      502,
    );
  }
}
