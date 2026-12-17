/**
 * Builds the demo stream: five generated scenes stitched into a 72 second clip,
 * with an original synth bed so the waveform and loudness peaks are real audio.
 *
 * Run with: npm run demo
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demoDir = path.join(root, 'public', 'demo');
mkdirSync(demoDir, { recursive: true });

const DUR = 72;
const SR = 48000;
const BPM = 124;
const beat = 60 / BPM;

function makeAudio() {
  const n = SR * DUR;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  let seed = 1337;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const add = (start, dur, fn, pan = 0.5) => {
    const i0 = Math.max(0, Math.floor(start * SR));
    const i1 = Math.min(n, Math.floor((start + dur) * SR));
    for (let i = i0; i < i1; i++) {
      const t = (i - i0) / SR;
      const v = fn(t);
      L[i] += v * (1 - pan * 0.55);
      R[i] += v * (0.45 + pan * 0.55);
    }
  };

  const kick = (t0, amp = 0.95) => {
    add(t0, 0.28, (t) => {
      const f = 48 + 95 * Math.exp(-t * 28);
      const env = Math.min(1, t * 300) * Math.exp(-t * 11);
      return Math.sin(2 * Math.PI * (48 * t + (95 / 28) * (1 - Math.exp(-t * 28)))) * amp * env + Math.sin(2 * Math.PI * f * t) * 0.12 * amp * env;
    }, 0.5);
  };

  const noiseHit = (t0, amp, decay, bright = 1, dur = 0.2) => {
    let prev = 0;
    add(t0, dur, (t) => {
      const w = rnd() * 2 - 1;
      const hp = (w - prev) * bright;
      prev = w;
      return hp * Math.exp(-t * decay) * amp * Math.min(1, t * 800);
    }, 0.5);
  };

  const bass = (t0, freq, dur, amp, drive = 1.6) => {
    add(t0, dur, (t) => {
      const env = Math.min(1, t * 160) * Math.exp(-t * 2.2) * (1 - Math.max(0, (t - (dur - 0.04)) / 0.04));
      const x = Math.sin(2 * Math.PI * freq * t) + 0.34 * Math.sin(2 * Math.PI * freq * 2 * t) + 0.14 * Math.sin(2 * Math.PI * freq * 3 * t);
      return Math.tanh(x * drive) * amp * env;
    }, 0.45);
  };

  const pad = (t0, dur, freqs, amp) => {
    add(t0, dur, (t) => {
      const env = Math.min(1, t / 0.5) * Math.min(1, (dur - t) / 0.6);
      let v = 0;
      for (const f of freqs) v += Math.sin(2 * Math.PI * f * t) * 0.5 + Math.sin(2 * Math.PI * f * 1.003 * t + 1.2) * 0.25;
      return v * amp * env;
    }, 0.3);
  };

  const pluck = (t0, freq, amp, pan) => {
    add(t0, 0.35, (t) => {
      const env = Math.min(1, t * 400) * Math.exp(-t * 11);
      return (Math.sin(2 * Math.PI * freq * t) + 0.3 * Math.sin(2 * Math.PI * freq * 2 * t)) * amp * env;
    }, pan);
  };

  const roots = [55, 43.65, 65.41, 49]; // Am - F - C - G
  const chords = [
    [220, 261.63, 329.63],
    [174.61, 220, 261.63],
    [196, 261.63, 329.63],
    [196, 246.94, 293.66],
  ];
  const lead = [440, 523.25, 659.25, 587.33, 440, 659.25, 783.99, 659.25, 440, 523.25, 587.33, 659.25, 587.33, 523.25, 493.88, 440];

  pad(0, DUR, [110, 164.81, 220], 0.035);

  const barsCount = Math.ceil(DUR / (beat * 4));
  for (let bar = 0; bar < barsCount; bar++) {
    const t0 = bar * beat * 4;
    if (t0 >= DUR) break;
    const root = roots[bar % 4];
    const chord = chords[bar % 4];
    pad(t0, Math.min(beat * 4, DUR - t0), chord, 0.052);
    for (let b = 0; b < 4; b++) {
      const tb = t0 + b * beat;
      if (tb >= DUR - 0.1) break;
      kick(tb, 0.92);
      if (bar >= 2 && (b === 1 || b === 3)) noiseHit(tb, 0.34, 26, 0.7, 0.22);
      if (bar >= 1 || b >= 2) {
        // eighth-note hats
        noiseHit(tb, 0.11, 90, 1.4, 0.06);
        if (tb + beat / 2 < DUR - 0.1) noiseHit(tb + beat / 2, 0.16, 70, 1.5, 0.07);
      }
    }
    // bass pattern: 8th notes
    const pattern = [1, 0, 1, 1, 0, 1, 1, 0];
    for (let i = 0; i < 8; i++) {
      const ts = t0 + i * (beat / 2);
      if (ts >= DUR - 0.15) break;
      const active = pattern[i] || (bar >= 2 && (i === 3 || i === 7));
      if (!active) continue;
      const octave = i === 7 && bar % 2 === 1 ? 2 : 1;
      bass(ts, root * octave, beat / 2, 0.27, 1.9);
    }
    // pluck arpeggio opens up after the first two bars
    if (bar >= 2) {
      for (let i = 0; i < 4; i++) {
        const ts = t0 + i * beat;
        const f = lead[(bar * 4 + i) % lead.length];
        pluck(ts + beat / 2, f, 0.06, 0.32 + (i % 2) * 0.36);
      }
    }
  }

  // little risers before the big sections at 14s, 42s and 56s
  for (const rt of [12.4, 40.6, 54.8]) {
    let prev = 0;
    add(rt, 1.5, (t) => {
      const w = rnd() * 2 - 1;
      const hp = (w - prev) * 1.2;
      prev = w;
      return hp * (t / 1.5) ** 2 * 0.16;
    }, 0.5);
  }

  // master: gentle fade in/out and soft clip
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const fade = Math.min(1, t / 0.35) * Math.min(1, (DUR - t) / 1.4);
    L[i] = Math.tanh(L[i] * 1.15) * 0.88 * fade;
    R[i] = Math.tanh(R[i] * 1.15) * 0.88 * fade;
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  }
  const gain = 0.92 / (peak || 1);
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(L[i] * gain * 32767))), 44 + i * 4);
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(R[i] * gain * 32767))), 46 + i * 4);
  }
  return buf;
}

// Keep the temporary WAV out of public/ so it is never served or left behind.
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'clutch-demo-'));
const audioPath = path.join(tempDir, 'music.wav');
writeFileSync(audioPath, makeAudio());

const scenes = [
  { file: 'scene1.jpg', dur: 14, zoom: 0.00028 },
  { file: 'scene2.jpg', dur: 14, zoom: 0.00034 },
  { file: 'scene3.jpg', dur: 14, zoom: 0.0004 },
  { file: 'scene4.jpg', dur: 14, zoom: 0.00046 },
  { file: 'scene5.jpg', dur: 16, zoom: 0.00032 },
];

const inputArgs = [];
for (const s of scenes) {
  inputArgs.push('-loop', '1', '-framerate', '30', '-t', String(s.dur), '-i', path.join(demoDir, s.file));
}
inputArgs.push('-i', audioPath);

const filters = scenes.map((s, i) => {
  return `[${i}:v]scale=2400:1297:flags=lanczos,zoompan=z='min(zoom+${s.zoom},1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=30,setsar=1,unsharp=5:5:0.45:5:5:0[v${i}]`;
});
const concat = scenes.map((_, i) => `[v${i}]`).join('') + `concat=n=${scenes.length}:v=1:a=0[vout]`;
const audio = `[${scenes.length}:a]afade=t=in:st=0:d=0.2,afade=t=out:st=70.8:d=1.2[aout]`;
const filterGraph = [...filters, concat, audio].join(';');

const outPath = path.join(demoDir, 'stream.mp4');
const args = [
  '-y', '-hide_banner', '-loglevel', 'error',
  ...inputArgs,
  '-filter_complex', filterGraph,
  '-map', '[vout]', '-map', '[aout]',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-pix_fmt', 'yuv420p',
  '-r', '30', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart',
  outPath,
];
console.log('Rendering demo stream...');
const res = spawnSync(ffmpeg, args, { stdio: 'inherit' });
if (res.status !== 0) {
  rmSync(tempDir, { recursive: true, force: true });
  process.exit(res.status ?? 1);
}

// poster frame at the start of the top moment
const poster = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '44.2', '-i', outPath, '-frames:v', '1', '-q:v', '2', path.join(demoDir, 'poster.jpg')], { stdio: 'inherit' });
rmSync(tempDir, { recursive: true, force: true });
if (poster.status !== 0) process.exit(poster.status ?? 1);
console.log('Demo stream ready:', outPath);
