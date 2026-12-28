import type { WordTimestamp } from '@/lib/types';

/**
 * Reads the Deepgram API key. The canonical name is DEEPGRAM_API_KEY. Local dev
 * also accepts `Deepgram` because Freebuff writes project secrets into .env.local
 * using the secret's display name.
 */
export function getDeepgramApiKey(): string | undefined {
  const key = process.env.DEEPGRAM_API_KEY?.trim() || process.env.Deepgram?.trim();
  return key || undefined;
}

/** Sends audio to Deepgram and returns word-level timestamps. Works on Node and Workers. */
export async function transcribeWithDeepgram(
  audio: Uint8Array,
  key: string,
): Promise<WordTimestamp[]> {
  const model = process.env.DEEPGRAM_MODEL?.trim() || 'nova-3';
  const params = new URLSearchParams({
    model,
    smart_format: 'true',
    punctuate: 'true',
    filler_words: 'false',
    language: 'en',
  });
  const response = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Token ${key}`,
      'Content-Type': 'audio/wav',
    },
    body: audio as unknown as BodyInit,
    signal: AbortSignal.timeout(240_000),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const payload = (await response.json()) as { err_msg?: string; reason?: string };
      detail = payload.err_msg || payload.reason || '';
    } catch {
      detail = '';
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error('Deepgram rejected the API key. Check DEEPGRAM_API_KEY and try again.');
    }
    throw new Error(
      `Deepgram could not transcribe this audio${detail ? `: ${detail}` : ''} (status ${response.status}).`,
    );
  }

  const payload = (await response.json()) as {
    results?: {
      channels?: Array<{
        alternatives?: Array<{ words?: WordTimestamp[] }>;
      }>;
    };
  };
  return payload.results?.channels?.[0]?.alternatives?.[0]?.words ?? [];
}
