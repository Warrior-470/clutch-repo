import { NextRequest } from 'next/server';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEMO_VIDEO_PATH,
  FONTS_DIR,
  getFfmpegPath,
  probeMedia,
  runCommand,
} from '@/lib/server/media';
import { readUpload } from '@/lib/server/uploads';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { buildAss } from '@/lib/server/ass';
import { normalizeHeader } from '@/lib/header';
import { writeBackdropPng } from '@/lib/server/backdrop';
import { clampNumber, slugifyTitle } from '@/lib/captions';
import { planFrameExport } from '@/lib/frames';
import {
  MAX_CLIP_SECONDS,
  MIN_CLIP_SECONDS,
  type CaptionStyleId,
  type Cue,
  type ExportRequest,
  type SourceKind,
} from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const FPS = 30;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Keeps only complete cues with safe, bounded strings. Both clip bounds arrive validated. */
function cleanCues(input: unknown): Cue[] {
  if (!Array.isArray(input)) return [];
  const cues: Cue[] = [];
  for (const raw of input.slice(0, 400)) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const start = Number(c.start);
    const end = Number(c.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const words = Array.isArray(c.words)
      ? c.words
          .filter((word): word is string => typeof word === 'string')
          .slice(0, 12)
          .map((word) => word.slice(0, 40))
      : [];
    if (words.length === 0) continue;
    const accentRaw = Math.round(Number(c.accent));
    const accent = clampNumber(Number.isFinite(accentRaw) ? accentRaw : 0, 0, words.length - 1);
    cues.push({ start, end, words, accent });
  }
  return cues;
}

export async function POST(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError(
      'MP4 export is unavailable in this hosted preview because it needs native FFmpeg. Run Clutch locally to render clips.',
      501,
    );
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid export request.', 400);
  }
  if (!body || typeof body !== 'object') return jsonError('Invalid export request.', 400);
  const request = body as Partial<ExportRequest> & Record<string, unknown>;

  if (request.sourceKind !== 'demo' && request.sourceKind !== 'upload') {
    return jsonError('Invalid export request.', 400);
  }
  const sourceKind: SourceKind = request.sourceKind;
  let sourcePath = DEMO_VIDEO_PATH;

  if (sourceKind === 'upload') {
    const videoPath = await readUpload(request.uploadId);
    if (!videoPath) return jsonError('This upload has expired. Import the stream again.', 404);
    sourcePath = videoPath;
  }

  let info;
  try {
    info = await probeMedia(sourcePath);
  } catch {
    return jsonError('The source video is not available.', 404);
  }

  const rawStart = Number(request.start);
  const rawEnd = Number(request.end);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
    return jsonError('Pick a valid clip range.', 422);
  }
  const start = clampNumber(rawStart, 0, info.duration);
  const end = clampNumber(rawEnd, 0, info.duration);
  const span = end - start;
  if (span < MIN_CLIP_SECONDS || span > MAX_CLIP_SECONDS) {
    return jsonError(
      `Pick a clip between ${MIN_CLIP_SECONDS} and ${MAX_CLIP_SECONDS} seconds long.`,
      422,
    );
  }
  const duration = Number(span.toFixed(3));

  const plan = planFrameExport(request);
  const {
    layout,
    backdrop: backdropStyle,
    backdropColor,
    backdropPattern,
    width: OUT_W,
    height: OUT_H,
    scale,
    captionBottomPct,
    backdropMode,
  } = plan;
  const rawFocus = Number(request.focusX);
  const focusX = clampNumber(Number.isFinite(rawFocus) ? rawFocus : 0.5, 0, 1);
  const styleId: CaptionStyleId =
    request.captionStyle === 'clean' || request.captionStyle === 'flare'
      ? request.captionStyle
      : 'punch';
  const cues = cleanCues(request.cues);
  const wantCaptions = request.captions === true && cues.length > 0;
  const header = normalizeHeader(request.header);
  const rank = clampNumber(Math.round(Number(request.rank) || 1), 1, 99);

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'clutch-export-'));
  const useImageBackdrop = backdropMode === 'color' || backdropMode === 'pattern';

  try {
    const filters: string[] = [];
    const s = duration.toFixed(3);
    const st = start.toFixed(3);
    const en = end.toFixed(3);
    let backdropPath = '';

    if (layout === 'crop') {
      filters.push(
        `[0:v]trim=start=${st}:end=${en},setpts=PTS-STARTPTS,fps=${FPS},` +
          `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,` +
          `crop=${OUT_W}:${OUT_H}:(iw-${OUT_W})*${focusX.toFixed(4)}:(ih-${OUT_H})/2,` +
          `setsar=1,format=yuv420p[vbase]`,
      );
    } else if (backdropMode === 'blur') {
      filters.push(
        `[0:v]trim=start=${st}:end=${en},setpts=PTS-STARTPTS,fps=${FPS},split=2[bgsrc][fgsrc]`,
      );
      filters.push(
        `[bgsrc]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${OUT_H},` +
          `boxblur=32:3,eq=brightness=-0.30:saturation=0.95[bg]`,
      );
      filters.push(
        `[fgsrc]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg]`,
      );
      filters.push(`[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,setsar=1,format=yuv420p[vbase]`);
    } else {
      backdropPath = path.join(workDir, 'backdrop.png');
      await writeBackdropPng(backdropPath, OUT_W, OUT_H, backdropColor, backdropStyle, backdropPattern);
      filters.push(
        `[0:v]trim=start=${st}:end=${en},setpts=PTS-STARTPTS,fps=${FPS},` +
          `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg]`,
      );
      filters.push(`[2:v]scale=${OUT_W}:${OUT_H},setsar=1,format=yuv420p[bg]`);
      filters.push(`[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,setsar=1,format=yuv420p[vbase]`);
    }

    if (wantCaptions || header) {
      const fontsOut = path.join(workDir, 'fonts');
      await mkdir(fontsOut, { recursive: true });
      await Promise.all(
        ['Anton-Regular.ttf', 'ArchivoBlack-Regular.ttf'].map((file) =>
          copyFile(path.join(FONTS_DIR, file), path.join(fontsOut, file)),
        ),
      );
      const ass = buildAss({
        clipStart: start,
        clipEnd: end,
        cues,
        styleId,
        width: OUT_W,
        height: OUT_H,
        scale,
        bottomPct: captionBottomPct,
        header,
      });
      await writeFile(path.join(workDir, 'captions.ass'), ass, 'utf8');
      filters.push(`[vbase]ass=captions.ass:fontsdir=fonts[v]`);
    } else {
      filters.push(`[vbase]null[v]`);
    }

    if (info.hasAudio) {
      filters.push(
        `[0:a]atrim=start=${st}:end=${en},asetpts=PTS-STARTPTS,aresample=48000,apad,atrim=duration=${s},` +
          `afade=t=in:st=0:d=0.06,afade=t=out:st=${Math.max(0, duration - 0.14).toFixed(3)}:d=0.14[a]`,
      );
    } else {
      filters.push(`[1:a]atrim=duration=${s},asetpts=PTS-STARTPTS[a]`);
    }

    const outPath = path.join(workDir, 'out.mp4');
    await runCommand(
      getFfmpegPath(),
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        sourcePath,
        '-f',
        'lavfi',
        '-t',
        s,
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000',
        ...(useImageBackdrop
          ? ['-loop', '1', '-framerate', String(FPS), '-i', backdropPath]
          : []),
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[v]',
        '-map',
        '[a]',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-profile:v',
        'high',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ar',
        '48000',
        '-movflags',
        '+faststart',
        '-t',
        s,
        outPath,
      ],
      { cwd: workDir, timeoutMs: 240_000 },
    );

    const buffer = await readFile(outPath);
    const slug = slugifyTitle(typeof request.title === 'string' ? request.title : 'clip');
    const fileName = `clutch-${slug}-${String(rank).padStart(2, '0')}.mp4`;

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(buffer.length),
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'X-Clip-Filename': fileName,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    console.error('[export] failed', error);
    return jsonError('The clip could not be rendered. Try a shorter trim or another caption style.', 500);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
