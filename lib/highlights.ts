import type { Cue, Factors, Moment, WordTimestamp } from './types';
import { clampNumber } from './captions';

/* ------------------------------------------------------------------ */
/* Signal words: what makes a moment feel worth replaying              */
/* ------------------------------------------------------------------ */

const REACTION_3 = new Set([
  "are you kidding",
  "i can't believe",
  "i cannot believe",
  "no actual way",
  "what is happening",
  "are you seeing",
  "you have got",
  "what the heck",
  "what the hell",
]);

const REACTION_2 = new Set([
  'no way',
  'oh my god',
  'oh my goodness',
  "can't believe",
  'cannot believe',
  'what the',
  "let's go",
  'lets go',
  'clip it',
  'did you see',
  'look at that',
  'come on',
  'no shot',
  'shut up',
  'get out',
  'what a',
  'oh no',
  'wait what',
  'excuse me',
  'seeing this',
  'actual way',
  'you kidding',
  'for real',
  'no chance',
  'no freaking',
  'are you',
]);

const REACTION_1: Record<string, number> = {
  whoa: 1.1,
  woah: 0.9,
  wait: 0.55,
  stop: 0.45,
  kidding: 1.1,
  insane: 1.1,
  crazy: 0.85,
  unbelievable: 1.2,
  omg: 1.2,
  holy: 0.8,
  chat: 0.65,
  never: 0.55,
  actually: 0.4,
  seriously: 0.7,
  bro: 0.45,
  impossible: 0.85,
  unreal: 1.0,
  ridiculous: 0.8,
  what: 0.3,
  no: 0.35,
  yes: 0.45,
  yeah: 0.35,
  nobody: 0.45,
  finally: 0.45,
  'can’t': 0.8,
  'can\'t': 0.8,
};

const HYPE_2 = new Set([
  'last second',
  'game over',
  'match point',
  'one hp',
  'one shot',
  'took it',
  'took the',
  'we won',
  'we did',
  'no mercy',
  'stole it',
  'first time',
  'walk off',
  'full team',
  'whole fight',
  'we take',
  'we took',
]);

const HYPE_1: Record<string, number> = {
  clutch: 1.4,
  win: 0.75,
  won: 0.85,
  winning: 0.75,
  beat: 0.7,
  victory: 1.15,
  overtime: 1.0,
  finish: 0.6,
  comeback: 1.2,
  shot: 0.5,
  goal: 0.75,
  ace: 0.85,
  final: 0.65,
  champion: 1.1,
  record: 0.65,
  perfect: 0.75,
  destroyed: 0.8,
  killed: 0.55,
  eliminated: 0.8,
  saved: 0.65,
  res: 0.45,
  resurrect: 0.9,
  flip: 0.8,
  flipped: 0.8,
  crown: 1.15,
  buzzer: 1.0,
  beater: 1.0,
  flawless: 0.9,
  unstoppable: 1.0,
  winner: 0.9,
};

const LAUGH_WORDS = new Set(['haha', 'hahaha', 'hahahaha', 'lmao', 'laughing', 'laughs', 'hehe', 'hah', 'dying', 'dead']);
const FILLERS = new Set(['uh', 'uhh', 'um', 'umm', 'like', 'basically', 'literally', 'kinda', 'sorta', 'really', 'just']);

const FALLBACK_TITLES = [
  'THE ROOM ERUPTS',
  'YOU HAVE TO SEE THIS',
  'PURE CHAOS',
  'PEAK ENERGY',
  'NOBODY SAW THAT COMING',
  'WHAT A MOMENT',
  'TURN THE VOLUME UP',
  'THIS IS THE ONE',
];

function normalizeWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^a-z0-9']/g, '');
}

function displayWord(raw: string): string {
  let w = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[“”"]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
  w = w.replace(/^[.,;:!?\-—()\[\]]+/, '');
  const excited = /[!?]+$/.test(w) ? (w.match(/[!?]+$/)?.[0] ?? '') : '';
  const core = w.replace(/[.,;:!?\-—()\[\]]+$/g, '');
  const result = `${core}${excited}`.replace(/\.+$/, '');
  return result.toUpperCase().slice(0, 26);
}

interface WeightedWord {
  raw: string;
  norm: string;
  start: number;
  end: number;
  reaction: number;
  hype: number;
  laugh: number;
  excl: number;
  signal: number;
}

function analyzeWords(words: WordTimestamp[]): { weighted: WeightedWord[]; display: string[] } {
  const raws = words.map((w) => (w.punctuated_word || w.word || '').trim());
  const norms = raws.map(normalizeWord);
  const weighted: WeightedWord[] = [];
  const display: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const norm = norms[i] ?? '';
    if (!norm) continue;
    const raw = raws[i] ?? '';
    const show = displayWord(raw);
    if (!show || !/[A-Z0-9]/.test(show)) continue;

    const tri = norms.slice(i, i + 3).join(' ');
    const bi = norms.slice(i, i + 2).join(' ');
    let reaction = 0;
    let hype = 0;
    if (REACTION_3.has(tri)) reaction = Math.max(reaction, 1.6);
    if (REACTION_2.has(bi)) reaction = Math.max(reaction, 1.15);
    if (REACTION_1[norm] !== undefined) reaction = Math.max(reaction, REACTION_1[norm]);
    if (HYPE_2.has(bi)) hype = Math.max(hype, 1.45);
    if (HYPE_1[norm] !== undefined) hype = Math.max(hype, HYPE_1[norm]);
    const laugh = LAUGH_WORDS.has(norm) ? 1 : 0;
    const excl = raw.includes('!') ? 1 : 0;
    const question = raw.includes('?') ? 0.2 : 0;
    const caps = raw.length > 2 && raw === raw.toUpperCase() && /[A-Z]/.test(raw) ? 0.3 : 0;
    const filler = FILLERS.has(norm) ? -0.45 : 0;
    const signal = reaction + hype + laugh * 0.8 + excl * 0.65 + question + caps + filler;
    const start = clampNumber(Number(words[i].start ?? 0), 0, 1e6);
    const end = Math.max(start + 0.05, Number(words[i].end ?? start + 0.2));
    weighted.push({ raw, norm, start, end, reaction, hype, laugh, excl, signal });
    display.push(show);
  }
  return { weighted, display };
}

/* ------------------------------------------------------------------ */
/* Cue building                                                        */
/* ------------------------------------------------------------------ */

interface CueWithWeight {
  cue: Cue;
  weight: number;
  /** Index of the first word in the filtered weighted-word array. */
  firstIndex: number;
}

function buildCues(weighted: WeightedWord[], display: string[]): CueWithWeight[] {
  const result: CueWithWeight[] = [];
  let group: number[] = [];

  const flush = (nextStart: number | null) => {
    if (group.length === 0) return;
    const first = weighted[group[0]];
    const last = weighted[group[group.length - 1]];
    const wordsOut = group.map((idx) => display[idx]);
    let accent = 0;
    let best = -Infinity;
    let weightSum = 0;
    for (let i = 0; i < group.length; i++) {
      const w = weighted[group[i]];
      weightSum += w.signal;
      const score = w.signal * 10 + Math.min(6, display[group[i]].length) * 0.2;
      if (score > best) {
        best = score;
        accent = i;
      }
    }
    let start = Math.max(0, first.start - 0.04);
    let end = Math.min(last.end + 0.28, last.start + 3.2);
    if (nextStart !== null && nextStart > last.end) {
      end = Math.min(end, nextStart - 0.05);
    }
    if (end > start + 0.2) {
      result.push({
        cue: { start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), words: wordsOut, accent },
        weight: weightSum,
        firstIndex: group[0],
      });
    }
    group = [];
  };

  for (let i = 0; i < weighted.length; i++) {
    const word = weighted[i];
    const prev = i > 0 ? weighted[i - 1] : null;
    if (group.length > 0 && prev && word.start - prev.end > 0.7) {
      flush(word.start);
    }
    const currentText = [...group.map((idx) => display[idx]), display[i]].join(' ');
    if (group.length >= 5 || (group.length > 0 && currentText.length > 24)) {
      flush(word.start);
    }
    group.push(i);
    const endsSentence = /[.!?]["')]*$/.test(word.raw.trim());
    if (endsSentence) {
      flush(i + 1 < weighted.length ? weighted[i + 1].start : null);
    }
  }
  flush(null);
  return result;
}

/* ------------------------------------------------------------------ */
/* Window scoring                                                      */
/* ------------------------------------------------------------------ */

interface EnergyWindow {
  avg: number;
  peak: number;
  first: number;
}

function energyWindow(energy: number[], step: number, start: number, end: number): EnergyWindow {
  if (energy.length === 0 || !Number.isFinite(step) || step <= 0) {
    return { avg: 0.5, peak: 0.5, first: 0.5 };
  }
  const i0 = Math.max(0, Math.floor(start / step));
  const i1 = Math.min(energy.length - 1, Math.max(i0, Math.floor((end - 0.001) / step)));
  let sum = 0;
  let peak = 0;
  for (let i = i0; i <= i1; i++) {
    sum += energy[i] ?? 0;
    peak = Math.max(peak, energy[i] ?? 0);
  }
  const avg = sum / Math.max(1, i1 - i0 + 1);
  const f0 = i0;
  const f1 = Math.min(energy.length - 1, Math.max(f0, Math.floor((start + Math.min(5, end - start)) / step)));
  let firstSum = 0;
  for (let i = f0; i <= f1; i++) firstSum += energy[i] ?? 0;
  const first = firstSum / Math.max(1, f1 - f0 + 1);
  return { avg, peak, first };
}

interface WindowStats {
  start: number;
  end: number;
  seconds: number;
  wordCount: number;
  signalSum: number;
  hookSignal: number;
  reaction: number;
  hype: number;
  laugh: number;
  excl: number;
  energyAvg: number;
  energyPeak: number;
  energyFirst: number;
  scores: Factors;
  score: number;
  rankValue: number;
  tags: string[];
}

function tagsFor(reaction: number, hype: number, laugh: number, scores: Factors): string[] {
  const tags: string[] = [];
  if (hype >= 2) tags.push('Clutch moment');
  else if (hype >= 1) tags.push('Hype moment');
  if (laugh >= 1) tags.push('Big laugh');
  else if (reaction >= 1 && scores.emotion >= 76) tags.push('Loud reaction');
  else if (reaction >= 1) tags.push('Big reaction');
  else if (scores.energy >= 82) tags.push('Energy spike');
  if (tags.length < 2) {
    if (scores.energy >= 78 && !tags.includes('Energy spike')) tags.push('Energy spike');
    else if (scores.pacing >= 82 && !tags.includes('Fast pace')) tags.push('Fast pace');
    else if (!tags.includes('Hype moment')) tags.push('Hype moment');
    else tags.push('Peak moment');
  }
  return tags.slice(0, 2);
}

function summaryFor(tags: string[]): string {
  const primary = tags[0] ?? 'Hype moment';
  if (primary === 'Big laugh') {
    return 'A laugh-out-loud reaction with a clean peak. It needs no setup and gets to the punchline fast.';
  }
  if (primary === 'Loud reaction' || primary === 'Big reaction') {
    return 'A raw reaction with a hook in the first few seconds. The loudness peak lands right as the moment hits.';
  }
  if (primary === 'Clutch moment' || primary === 'Clutch finish') {
    return 'A high-pressure play with a clear payoff. The clip starts close to the action and never slows down.';
  }
  if (primary === 'Energy spike') {
    return 'The loudness and the pacing peak together. This is the stretch people will replay.';
  }
  return 'Quick back-and-forth with no dead air. A clean peak makes it easy to follow even with no context.';
}

function scoreWindow(
  start: number,
  end: number,
  weighted: WeightedWord[],
  energy: number[],
  energyStep: number,
): WindowStats {
  const seconds = Math.max(1, end - start);
  const inWin: WeightedWord[] = [];
  for (const w of weighted) {
    if (w.start >= start - 0.3 && w.start < end) inWin.push(w);
  }
  let signalSum = 0;
  let hookSignal = 0;
  let reaction = 0;
  let hype = 0;
  let laugh = 0;
  let excl = 0;
  for (const w of inWin) {
    signalSum += w.signal;
    if (w.start < start + 5) hookSignal += w.signal;
    if (w.reaction > 0) reaction++;
    if (w.hype > 0) hype++;
    if (w.laugh > 0) laugh++;
    if (w.excl > 0) excl++;
  }
  const e = energyWindow(energy, energyStep, start, end);
  const wps = inWin.length / seconds;
  const signalRate = signalSum / (seconds / 10);
  const exclaimRate = excl / (seconds / 10);

  const hook = clampNumber(Math.round(58 + hookSignal * 11 + e.first * 16), 55, 99);
  const energyScore = clampNumber(Math.round(62 + (e.avg * 0.55 + e.peak * 0.45) * 36), 58, 99);
  const emotion = clampNumber(Math.round(58 + signalRate * 7.5 + laugh * 3 + reaction * 2 + Math.min(4, exclaimRate * 1.5)), 55, 99);
  const pacing = clampNumber(Math.round(64 + (wps - 1.8) * 14 + Math.min(8, excl * 1.5)), 55, 98);
  const score = clampNumber(Math.round(hook * 0.32 + energyScore * 0.26 + emotion * 0.26 + pacing * 0.16), 60, 99);
  const scores: Factors = { hook, energy: energyScore, emotion, pacing };
  const tags = tagsFor(reaction, hype, laugh, scores);
  const rankValue = score + signalRate * 0.7 + e.peak * 3 + hookSignal * 1.2 + (inWin.length >= 12 ? 1.5 : 0);

  return {
    start,
    end,
    seconds,
    wordCount: inWin.length,
    signalSum,
    hookSignal,
    reaction,
    hype,
    laugh,
    excl,
    energyAvg: e.avg,
    energyPeak: e.peak,
    energyFirst: e.first,
    scores,
    score,
    rankValue,
    tags,
  };
}

const TAG_TITLES: Record<string, string[]> = {
  'Big laugh': ['YOU HAVE TO HEAR THIS', 'BIG LAUGH'],
  'Loud reaction': ['LOOK AT THAT REACTION', 'WHAT A MOMENT'],
  'Big reaction': ['LOOK AT THAT REACTION', 'WHAT A MOMENT'],
  'Clutch moment': ['CLUTCH PLAY', 'WHAT A FINISH'],
  'Clutch finish': ['CLUTCH FINISH', 'WHAT A FINISH'],
  'Clutch play': ['CLUTCH PLAY', 'WHAT A FINISH'],
  'Hype moment': ['HYPE MOMENT', 'TURN THE VOLUME UP'],
  'Energy spike': ['PEAK ENERGY', 'PURE CHAOS'],
  'Peak moment': ['THIS IS THE ONE', 'WHAT A MOMENT'],
  'Fast pace': ['FAST AND FURIOUS', 'THIS IS THE ONE'],
  'High energy': ['PEAK ENERGY', 'PURE CHAOS'],
  'Tactical': ['BIG BRAIN PLAY', 'THIS IS THE ONE'],
  'Comeback': ['THE COMEBACK STARTS HERE', 'WHAT A COMEBACK'],
  'Reaction peak': ['LOOK AT THAT REACTION', 'WHAT A MOMENT'],
  'Loud moment': ['TURN THE VOLUME UP', 'WHAT A MOMENT'],
};

/** Builds a title phrase from one cue, or null when the phrase is too short. */
function phraseForCue(
  item: CueWithWeight,
  weighted: WeightedWord[],
  display: string[],
  windowStart: number,
  windowEnd: number,
): string | null {
  const startIdx = item.firstIndex;
  if (startIdx < 0 || startIdx >= weighted.length) return null;
  if (weighted[startIdx].start < windowStart - 0.05 || weighted[startIdx].start >= windowEnd) return null;

  // Grow the strongest phrase up to five words so titles read like a full line.
  const parts: string[] = [];
  for (let k = startIdx; k < weighted.length && parts.length < 5; k++) {
    const word = weighted[k];
    if (word.start >= windowEnd - 0.02) break;
    if (parts.length > 0 && word.start - weighted[k - 1].end > 0.55) break;
    const candidate = [...parts, display[k] ?? ''].join(' ');
    if (parts.length > 0 && candidate.length > 42) break;
    const nextWord = display[k] ?? '';
    parts.push(nextWord);
    if (/[.!?]$/.test(nextWord)) break;
  }
  let title = parts.join(' ').replace(/[.,;:]+$/, '').trim();
  if (title.length > 42) title = parts.slice(0, 4).join(' ').replace(/[.,;:]+$/, '').trim();
  if (parts.length >= 2 && title.length >= 8) return title;
  return null;
}

function endsSentence(raw: string): boolean {
  return /[.!?]["')\]]*$/.test(raw.trim());
}

function endsClause(raw: string): boolean {
  return /[,;:]["')\]]*$/.test(raw.trim());
}

interface TitlePool {
  /** Complete sentences and clauses from the window, strongest first. */
  complete: string[];
  /** Phrases cut from single cues. Used only when no complete phrase exists. */
  phrases: string[];
}

/** Complete sentences and clauses inside the window, strongest first. */
function completePhraseCandidates(
  weighted: WeightedWord[],
  display: string[],
  windowStart: number,
  windowEnd: number,
): string[] {
  const indices: number[] = [];
  for (let i = 0; i < weighted.length; i++) {
    if (weighted[i].start >= windowStart - 0.05 && weighted[i].start < windowEnd) indices.push(i);
  }
  if (indices.length === 0) return [];

  const prevIdx = indices[0] - 1;
  const firstStartsClean =
    prevIdx < 0 ||
    endsSentence(weighted[prevIdx].raw) ||
    endsClause(weighted[prevIdx].raw) ||
    weighted[indices[0]].start - weighted[prevIdx].end > 0.55;

  interface Segment {
    words: number[];
    startsClean: boolean;
    endsClean: boolean;
    weight: number;
  }
  const segments: Segment[] = [];
  let current: Segment = { words: [], startsClean: firstStartsClean, endsClean: false, weight: 0 };
  for (const idx of indices) {
    const word = weighted[idx];
    if (current.words.length > 0) {
      const previous = weighted[current.words[current.words.length - 1]];
      if (word.start - previous.end > 0.55) {
        current.endsClean = true;
        segments.push(current);
        current = { words: [], startsClean: true, endsClean: false, weight: 0 };
      }
    }
    current.words.push(idx);
    current.weight += Math.max(0, word.signal);
    if (endsSentence(word.raw) || endsClause(word.raw)) {
      current.endsClean = true;
      segments.push(current);
      current = { words: [], startsClean: true, endsClean: false, weight: 0 };
    }
  }
  if (current.words.length > 0) segments.push(current);

  const scored: Array<{ text: string; weight: number; order: number }> = [];
  segments.forEach((segment, order) => {
    if (!segment.startsClean || !segment.endsClean || segment.words.length < 2) return;
    const text = segment.words
      .map((idx) => display[idx] ?? '')
      .filter(Boolean)
      .join(' ');
    if (text.length < 8 || text.length > 42) return;
    scored.push({ text, weight: segment.weight, order });
  });
  scored.sort((a, b) => b.weight - a.weight || a.order - b.order);
  const out: string[] = [];
  for (const item of scored) {
    if (!out.includes(item.text)) out.push(item.text);
  }
  return out;
}

/** Complete phrases first, then phrases cut from single cues, strongest first. */
function titleCandidates(
  winCues: CueWithWeight[],
  weighted: WeightedWord[],
  display: string[],
  windowStart: number,
  windowEnd: number,
): TitlePool {
  const complete = completePhraseCandidates(weighted, display, windowStart, windowEnd);
  const sorted = [...winCues].sort((a, b) => b.weight - a.weight || a.cue.start - b.cue.start);
  const phrases: string[] = [];
  for (const item of sorted) {
    const phrase = phraseForCue(item, weighted, display, windowStart, windowEnd);
    if (phrase && !phrases.includes(phrase)) phrases.push(phrase);
  }
  return { complete, phrases };
}

function cleanTitleText(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/[.,;:]+$/, '').trim().toUpperCase().slice(0, 42).trim();
}

/**
 * Up to three distinct title options: complete transcript phrases, one tag-based
 * hook, and fallback titles. Cut-off cue phrases are never added as suggestions.
 */
function recommendedTitlesFor(
  pool: TitlePool,
  primary: string,
  tags: string[],
  fallbackIndex: number,
): string[] {
  const out: string[] = [];
  const add = (value: string) => {
    const clean = cleanTitleText(value);
    if (clean.length < 3 || out.includes(clean)) return;
    out.push(clean);
  };
  add(primary);
  for (const candidate of pool.complete) {
    if (out.length >= 2) break;
    add(candidate);
  }
  let hookAdded = false;
  for (const tag of tags) {
    for (const option of TAG_TITLES[tag] ?? []) {
      if (out.length >= 3) break;
      const before = out.length;
      add(option);
      if (out.length > before) {
        hookAdded = true;
        break;
      }
    }
    if (hookAdded || out.length >= 3) break;
  }
  for (const candidate of pool.complete) {
    if (out.length >= 3) break;
    add(candidate);
  }
  for (let i = 0; out.length < 3 && i < FALLBACK_TITLES.length; i++) {
    add(FALLBACK_TITLES[(fallbackIndex + i) % FALLBACK_TITLES.length]);
  }
  return out.slice(0, 3);
}

/** Up to three top header labels built from the moment tags. */
function recommendedHeadersFor(tags: string[]): string[] {
  const out: string[] = [];
  const add = (label: string) => {
    const clean = label
      .replace(/[^A-Za-z0-9 '&!?-]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase()
      .slice(0, 22)
      .trim();
    if (!clean) return;
    const full = `CLUTCH / ${clean}`;
    if (!out.includes(full)) out.push(full);
  };
  for (const tag of tags) {
    if (out.length >= 3) break;
    add(tag);
  }
  if (out.length < 2) add('HIGHLIGHT');
  return out.slice(0, 3);
}

function chooseTitle(pool: TitlePool, usedTitles: Set<string>, fallbackIndex: number): string {
  for (const title of [...pool.complete, ...pool.phrases]) {
    if (!usedTitles.has(title)) {
      usedTitles.add(title);
      return title;
    }
  }
  const base = FALLBACK_TITLES[fallbackIndex % FALLBACK_TITLES.length];
  let title = base;
  let n = 2;
  while (usedTitles.has(title)) {
    title = `${base} ${n}`;
    n++;
  }
  usedTitles.add(title);
  return title;
}

function cuesForWindow(allCues: CueWithWeight[], start: number, end: number): Cue[] {
  return allCues
    .filter(({ cue }) => cue.end > start + 0.08 && cue.start < end - 0.08)
    .map(({ cue }) => {
      const cs = Math.max(cue.start, start);
      const ce = Math.min(cue.end, end);
      return { ...cue, start: Number(cs.toFixed(2)), end: Number(ce.toFixed(2)) };
    })
    .filter((cue) => cue.end - cue.start > 0.25);
}

/* ------------------------------------------------------------------ */
/* Main entry points                                                   */
/* ------------------------------------------------------------------ */

function targetCount(duration: number, windowLength: number): number {
  const requested = duration < 24 ? 1 : clampNumber(Math.round(duration / 150) + 3, 2, 6);
  // Never ask for more moments than fit in the clip. A 24-30s live capture
  // (the default window is 30s) would otherwise return near-duplicate moments.
  const fits = Math.max(1, Math.floor(duration / Math.max(1, windowLength)));
  return Math.min(requested, fits);
}

function targetLength(duration: number): number {
  if (duration <= 30) return Math.max(8, duration * 0.72);
  if (duration <= 100) return 15;
  if (duration <= 900) return 16;
  return 18;
}

function energyFallback(duration: number, energy: number[], step: number): Moment[] {
  const safeStep = step > 0 ? step : 0.5;
  const len = Math.min(duration, targetLength(duration));
  const count = targetCount(duration, len);
  const chosen: Array<{ time: number; value: number }> = [];
  const low = energy.length ? Math.min(...energy) : 0.5;
  const high = energy.length ? Math.max(...energy) : 0.5;

  if (high - low < 1e-6) {
    // No usable loudness curve: spread clips evenly instead of inventing peaks.
    for (let k = 0; k < count; k++) {
      const start = count === 1 ? 0 : ((duration - len) * k) / (count - 1);
      chosen.push({ time: start + len * 0.35, value: 0.35 });
    }
  } else {
    const peaks: Array<{ index: number; value: number }> = [];
    for (let i = 1; i < energy.length - 1; i++) {
      if (energy[i] >= energy[i - 1] && energy[i] >= energy[i + 1]) peaks.push({ index: i, value: energy[i] });
    }
    if (peaks.length === 0) {
      for (let i = 0; i < energy.length; i++) peaks.push({ index: i, value: energy[i] });
    }
    peaks.sort((a, b) => b.value - a.value);
    const minGap = Math.max(8, len * 0.85);
    for (const p of peaks) {
      const time = Math.min(duration, Math.max(0, p.index * safeStep + safeStep / 2));
      if (chosen.every((c) => Math.abs(c.time - time) >= minGap)) {
        chosen.push({ time, value: p.value });
        if (chosen.length >= count) break;
      }
    }
    if (chosen.length < count) {
      for (let k = 0; k < count && chosen.length < count; k++) {
        const time = ((k + 0.5) / count) * duration;
        if (chosen.every((c) => Math.abs(c.time - time) >= minGap * 0.5)) chosen.push({ time, value: 0.5 });
      }
    }
  }
  const usedTitles = new Set<string>();
  const moments: Moment[] = chosen
    .map(({ time, value }, idx) => {
      let start = clampNumber(time - len * 0.35, 0, Math.max(0, duration - len));
      start = Number(start.toFixed(1));
      const end = Number(Math.min(duration, start + len).toFixed(1));
      const e = energyWindow(energy, safeStep, start, end);
      const hook = clampNumber(Math.round(55 + e.first * 38 + value * 6), 55, 97);
      const energyScore = clampNumber(Math.round(62 + (e.avg * 0.55 + e.peak * 0.45) * 36), 58, 99);
      const emotion = clampNumber(Math.round(56 + value * 34), 52, 93);
      const pacing = clampNumber(Math.round(62 + e.avg * 24), 55, 94);
      const score = clampNumber(Math.round(hook * 0.32 + energyScore * 0.26 + emotion * 0.26 + pacing * 0.16), 60, 97);
      const tags = value > 0.75 ? ['Energy spike', 'Loud moment'] : ['Peak moment', 'Energy spike'];
      const title = chooseTitle({ complete: [], phrases: [] }, usedTitles, idx);
      return {
        id: `moment-${idx + 1}`,
        start,
        end,
        title,
        recommendedTitles: recommendedTitlesFor({ complete: [], phrases: [] }, title, tags, idx),
        recommendedHeaders: recommendedHeadersFor(tags),
        summary: summaryFor(tags),
        tags,
        score,
        factors: { hook, energy: energyScore, emotion, pacing },
        cues: [],
      } satisfies Moment;
    })
    .sort((a, b) => b.score - a.score || b.factors.energy - a.factors.energy);
  return moments;
}

export interface FindMomentsInput {
  duration: number;
  energy: number[];
  energyStep: number;
  words: WordTimestamp[] | null;
}

export function findMoments(input: FindMomentsInput): Moment[] {
  const duration = Math.max(1, input.duration);
  const { energy, energyStep } = input;
  const analyzed = input.words ? analyzeWords(input.words) : { weighted: [], display: [] };
  const pairs = analyzed.weighted
    .map((word, index) => ({ word, show: analyzed.display[index] ?? '' }))
    .filter((pair) => pair.word.start >= 0 && pair.word.start < duration);
  const weighted = pairs.map((pair) => pair.word);
  const display = pairs.map((pair) => pair.show);

  // Short live captures (15s window) still use their transcript cues; only a
  // clip without enough speech falls back to loudness-only moments.
  if (weighted.length < 10) {
    return energyFallback(duration, energy.length > 0 ? energy : new Array(8).fill(0.5), energyStep > 0 ? energyStep : 0.5);
  }

  const allCues = buildCues(weighted, display);
  const len = Math.min(duration, targetLength(duration));
  const count = targetCount(duration, len);
  const stepSize = duration > 1200 ? 3 : 2;
  const candidates: WindowStats[] = [];
  const maxStart = Math.max(0, duration - len);
  const startsSet = new Set<number>();
  for (let t = 0; t <= maxStart; t += stepSize) startsSet.add(Number(t.toFixed(3)));
  startsSet.add(Number(maxStart.toFixed(3)));

  for (const t of startsSet) {
    const end = Math.min(duration, t + len);
    const stats = scoreWindow(t, end, weighted, energy, energyStep);
    if (stats.wordCount < 5) continue;
    candidates.push(stats);
  }

  if (candidates.length === 0) {
    return energyFallback(duration, energy.length > 0 ? energy : new Array(8).fill(0.5), energyStep > 0 ? energyStep : 0.5);
  }

  candidates.sort((a, b) => b.rankValue - a.rankValue);
  const chosen: WindowStats[] = [];
  // Keep moments distinct. If speech is sparse, return fewer moments instead
  // of filling the list with near-duplicates.
  for (const maxOverlap of [0.38, 0.55]) {
    for (const c of candidates) {
      if (chosen.length >= count) break;
      if (chosen.some((p) => p.start === c.start && p.end === c.end)) continue;
      const overlaps = chosen.some((p) => {
        const overlap = Math.max(0, Math.min(p.end, c.end) - Math.max(p.start, c.start));
        return overlap > Math.min(p.seconds, c.seconds) * maxOverlap;
      });
      if (!overlaps) chosen.push(c);
    }
    if (chosen.length >= count) break;
  }

  const usedTitles = new Set<string>();
  const moments = chosen
    .map((c, idx) => {
      const start = c.start;
      const end = c.end;
      const winCues = allCues.filter(({ cue }) => cue.end > start + 0.08 && cue.start < end - 0.08);
      const pool = titleCandidates(winCues, weighted, display, start, end);
      const title = chooseTitle(pool, usedTitles, idx);
      return {
        id: `moment-${idx + 1}`,
        start: Number(start.toFixed(1)),
        end: Number(end.toFixed(1)),
        title,
        recommendedTitles: recommendedTitlesFor(pool, title, c.tags, idx),
        recommendedHeaders: recommendedHeadersFor(c.tags),
        summary: summaryFor(c.tags),
        tags: c.tags,
        score: c.score,
        factors: c.scores,
        cues: cuesForWindow(allCues, start, end),
      } satisfies Moment;
    })
    .sort((a, b) => b.score - a.score || b.factors.energy - a.factors.energy)
    .map((m, idx) => ({ ...m, id: `moment-${idx + 1}` }));

  return moments;
}

