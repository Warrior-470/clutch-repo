import { spawn } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { clampNumber } from '@/lib/captions';

const require = createRequire(import.meta.url);

const DATA_ROOT = path.join(process.cwd(), '.data');
export const UPLOADS_DIR = path.join(DATA_ROOT, 'uploads');
export const DEMO_VIDEO_PATH = path.join(process.cwd(), 'public', 'demo', 'stream.mp4');
export const FONTS_DIR = path.join(process.cwd(), 'public', 'fonts');

export function getFfmpegPath(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const resolved = require('ffmpeg-static') as string | null;
  if (!resolved) throw new Error('FFmpeg binary is not available.');
  return resolved;
}

export function getFfprobePath(): string {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  const resolved = require('ffprobe-static') as { path?: string } | string;
  const bin = typeof resolved === 'string' ? resolved : resolved.path;
  if (!bin) throw new Error('ffprobe binary is not available.');
  return bin;
}

/**
 * Some FFmpeg builds cannot read MPEG-TS, which HLS live streams use. Live
 * ingest and capture use this build, while file exports keep using FFmpeg static.
 */
export function getLiveFfmpegPath(): string {
  if (process.env.FFMPEG_LIVE_PATH) return process.env.FFMPEG_LIVE_PATH;
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const resolved = require('@ffmpeg-installer/ffmpeg') as { path?: string } | string;
  const bin = typeof resolved === 'string' ? resolved : resolved.path;
  if (!bin) throw new Error('Live FFmpeg binary is not available.');
  if (process.platform !== 'win32') {
    try {
      chmodSync(bin, 0o755);
    } catch {
      // The binary may already be executable on a read-only install.
    }
  }
  return bin;
}

/** Runs a media command and resolves with its stdout. */
export function runCommand(
  bin: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; maxStdout?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const maxStdout = options.maxStdout ?? 8 * 1024 * 1024;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs ?? 240_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > maxStdout) stdout = stdout.slice(-maxStdout);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-30_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        const tail = stderr.trim().split('\n').slice(-6).join(' | ');
        reject(
          new Error(
            timedOut
              ? 'Video processing timed out.'
              : `Media command failed (${code ?? 'unknown'}): ${tail || 'no output'}`,
          ),
        );
      }
    });
  });
}

export interface MediaInfo {
  duration: number;
  hasAudio: boolean;
}

interface ProbeJson {
  format?: { duration?: string };
  streams?: Array<{ codec_type?: string; duration?: string }>;
}

export async function probeMedia(filePath: string): Promise<MediaInfo> {
  const stdout = await runCommand(
    getFfprobePath(),
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeoutMs: 60_000 },
  );
  let data: ProbeJson;
  try {
    data = JSON.parse(stdout) as ProbeJson;
  } catch {
    throw new Error('Could not read the video file.');
  }
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(data.format?.duration ?? video?.duration ?? 0);
  if (!video) throw new Error('The file has no video track.');
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('The video has no readable duration.');
  return { duration, hasAudio: Boolean(audio) };
}

export interface EnergyData {
  energy: number[];
  step: number;
}

/** Normalizes a list of raw loudness values into a visual 0..1 curve. */
function normalizeEnergy(raw: number[], step: number): EnergyData {
  if (raw.length === 0) return { energy: [], step };
  const sorted = [...raw].sort((a, b) => a - b);
  const lo = sorted[Math.floor((sorted.length - 1) * 0.05)];
  const hi = sorted[Math.floor((sorted.length - 1) * 0.98)];
  const span = Math.max(1e-5, hi - lo);
  return {
    step,
    energy: raw.map((value) => {
      const mapped = clampNumber((value - lo) / span, 0, 1);
      return Number((0.12 + 0.88 * Math.pow(mapped, 0.85)).toFixed(3));
    }),
  };
}

/** Flat curve for streams without readable audio; moments are split evenly across the stream. */
export function fallbackEnergy(duration: number): EnergyData {
  const step = Math.max(0.5, duration / 240);
  const count = Math.max(1, Math.ceil(duration / step));
  return { energy: new Array<number>(count).fill(0.35), step };
}

/**
 * Reads 16 kHz mono 16-bit PCM WAV data and returns an RMS loudness curve.
 * The step grows for long streams so the curve never exceeds ~600 points.
 */
export function computeEnergyFromWav(wav: Buffer, fallbackDuration: number): EnergyData {
  try {
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
      return fallbackEnergy(fallbackDuration);
    }
    let channels = 1;
    let sampleRate = 16000;
    let bits = 16;
    let dataStart = -1;
    let dataSize = 0;
    let pos = 12;
    while (pos + 8 <= wav.length) {
      const id = wav.toString('ascii', pos, pos + 4);
      const size = wav.readUInt32LE(pos + 4);
      if (id === 'fmt ' && pos + 24 <= wav.length) {
        channels = Math.max(1, wav.readUInt16LE(pos + 10));
        sampleRate = Math.max(1, wav.readUInt32LE(pos + 12));
        bits = wav.readUInt16LE(pos + 22);
      } else if (id === 'data') {
        dataStart = pos + 8;
        dataSize = Math.min(size, wav.length - dataStart);
        break;
      }
      pos += 8 + size + (size % 2);
    }
    if (dataStart < 0 || dataSize <= 0 || bits !== 16) {
      return fallbackEnergy(fallbackDuration);
    }
    const bytesPerFrame = 2 * channels;
    const totalFrames = Math.floor(dataSize / bytesPerFrame);
    if (totalFrames < 16) return fallbackEnergy(fallbackDuration);
    const duration = totalFrames / sampleRate;
    const step = Math.max(0.5, duration / 600);
    const bucketFrames = Math.max(1, Math.round(sampleRate * step));
    const bucketCount = Math.max(1, Math.ceil(totalFrames / bucketFrames));
    const raw: number[] = [];
    for (let b = 0; b < bucketCount; b++) {
      const start = b * bucketFrames;
      const end = Math.min(totalFrames, start + bucketFrames);
      let sumSq = 0;
      let samples = 0;
      for (let f = start; f < end; f++) {
        for (let c = 0; c < channels; c++) {
          const offset = dataStart + f * bytesPerFrame + c * 2;
          const value = wav.readInt16LE(offset) / 32768;
          sumSq += value * value;
          samples++;
        }
      }
      raw.push(samples > 0 ? Math.sqrt(sumSq / samples) : 0);
    }
    const normalized = normalizeEnergy(raw, bucketFrames / sampleRate);
    return normalized;
  } catch {
    return fallbackEnergy(fallbackDuration);
  }
}
