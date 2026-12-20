import type { Cue, Moment, StreamSource } from './types';

const DEMO_DURATION = 72;

const cue = (start: number, end: number, words: string[], accent: number): Cue => ({
  start,
  end,
  words,
  accent,
});

function buildEnergy(): number[] {
  const step = 0.5;
  const peaks: Array<[number, number, number]> = [
    [9.2, 0.34, 1.5],
    [12.8, 0.52, 1.2],
    [15.6, 0.48, 1.0],
    [19.6, 0.7, 1.15],
    [27.8, 0.44, 1.25],
    [32.8, 0.56, 1.0],
    [36.6, 0.62, 1.1],
    [39.7, 0.52, 0.95],
    [42.8, 0.6, 1.2],
    [44.9, 0.82, 1.15],
    [48.5, 0.62, 1.0],
    [52.2, 0.72, 1.15],
    [54.4, 0.52, 0.85],
    [57.9, 0.54, 0.95],
    [61.4, 0.6, 1.0],
    [65.2, 0.7, 1.05],
    [68.1, 0.9, 1.3],
  ];
  const count = Math.round(DEMO_DURATION / step);
  const raw: number[] = [];
  for (let i = 0; i < count; i++) {
    const t = i * step;
    let v = 0.16 + 0.035 * Math.sin(t * 0.51) + 0.025 * Math.sin(t * 1.73 + 1.1);
    for (const [peakT, amp, width] of peaks) {
      v += amp * Math.exp(-((t - peakT) ** 2) / (2 * width * width));
    }
    raw.push(v);
  }
  const min = Math.min(...raw);
  const max = Math.max(...raw);
  return raw.map((v) => Number((0.12 + ((v - min) / (max - min)) * 0.88).toFixed(3)));
}

const DEMO_ENERGY = buildEnergy();

export const demoMoments: Moment[] = [
  {
    id: 'reaction',
    start: 42.0,
    end: 57.2,
    title: "I CAN'T BELIEVE THAT JUST HAPPENED",
    recommendedTitles: ["I CAN'T BELIEVE THAT JUST HAPPENED", 'NO ACTUAL WAY', 'LOOK AT THAT REACTION'],
    recommendedHeaders: ['CLUTCH / LOUD REACTION', 'CLUTCH / REACTION PEAK'],
    summary:
      'The boss falls and the room erupts. A raw, unfiltered reaction with a perfect hook in the first two seconds.',
    tags: ['Loud reaction', 'Reaction peak'],
    score: 96,
    factors: { hook: 98, energy: 94, emotion: 97, pacing: 92 },
    cues: [
      cue(42.1, 43.9, ['WE', 'JUST', 'BEAT', 'THE', 'UNBEATABLE'], 4),
      cue(44.0, 45.8, ['NO', 'WAY.', 'NO', 'ACTUAL', 'WAY.'], 4),
      cue(46.0, 48.3, ['I', 'HAVE', 'NEVER', 'SEEN', 'THIS.'], 2),
      cue(48.5, 50.4, ['CHAT,', 'ARE', 'YOU', 'SEEING', 'THIS?'], 0),
      cue(50.6, 52.6, ['THAT', 'WAS', 'PURE', 'INSANITY.'], 3),
      cue(52.8, 54.8, ['CLIP', 'IT.', 'CLIP', 'IT', 'RIGHT', 'NOW.'], 5),
      cue(55.0, 57.0, ['WE', 'ARE', 'NEVER', 'TOPPING', 'THAT.'], 2),
    ],
  },
  {
    id: 'comeback',
    start: 8.0,
    end: 22.0,
    title: 'THE COMEBACK STARTS HERE',
    recommendedTitles: ['THE COMEBACK STARTS HERE', 'WATCH THE HEALER', 'WHAT A COMEBACK'],
    recommendedHeaders: ['CLUTCH / COMEBACK', 'CLUTCH / ENERGY SPIKE'],
    summary:
      'A wiped squad, one resurrection, and a team fight flipped in six seconds. The comeback hook needs no setup.',
    tags: ['Comeback', 'Energy spike'],
    score: 92,
    factors: { hook: 90, energy: 93, emotion: 88, pacing: 95 },
    cues: [
      cue(8.1, 10.0, ['THREE', 'OF', 'US', 'ARE', 'DOWN.'], 4),
      cue(10.2, 12.3, ['THEY', 'THINK', 'THIS', 'GAME', 'IS', 'OVER.'], 5),
      cue(12.5, 14.4, ['BUT', 'WATCH', 'THE', 'HEALER.'], 3),
      cue(14.5, 16.0, ['WATCH', 'HER', 'GO.'], 2),
      cue(16.1, 17.4, ['ONE', 'RES.', 'ONE', 'CHANCE.'], 3),
      cue(17.5, 19.0, ["LET'S", 'GO!'], 1),
      cue(19.2, 21.7, ['WE', 'FLIP', 'THE', 'WHOLE', 'FIGHT!'], 1),
    ],
  },
  {
    id: 'shot',
    start: 27.0,
    end: 41.2,
    title: 'HE ACTUALLY HIT THE SHOT',
    recommendedTitles: ['HE ACTUALLY HIT THE SHOT', 'FROM ACROSS THE MAP', 'LOOK AT THAT REACTION'],
    recommendedHeaders: ['CLUTCH / CLUTCH PLAY', 'CLUTCH / BIG REACTION'],
    summary:
      'An impossible angle from across the map. The long pause before the disbelief makes the payoff land twice.',
    tags: ['Clutch play', 'Big reaction'],
    score: 88,
    factors: { hook: 86, energy: 88, emotion: 91, pacing: 85 },
    cues: [
      cue(27.1, 28.8, ["HE'S", 'ONE', 'HP.', 'ONE', 'SHOT', 'LEFT.'], 2),
      cue(29.0, 30.9, ['THE', 'ANGLE', 'IS', 'IMPOSSIBLE.'], 3),
      cue(31.1, 33.0, ['WAIT.', 'WAIT.', 'DID', 'THAT', 'GO', 'IN?'], 2),
      cue(33.2, 36.2, ['FROM', 'ACROSS', 'THE', 'MAP.'], 1),
      cue(36.4, 38.8, ['ARE', 'YOU', 'KIDDING', 'ME?'], 2),
      cue(39.0, 41.0, ['SHOT', 'OF', 'THE', 'ENTIRE', 'STREAM.'], 0),
    ],
  },
  {
    id: 'overtime',
    start: 56.0,
    end: 70.4,
    title: 'LAST SECOND, NO MERCY',
    recommendedTitles: ['LAST SECOND, NO MERCY', 'WE TOOK THE CROWN', 'CLUTCH FINISH'],
    recommendedHeaders: ['CLUTCH / CLUTCH FINISH', 'CLUTCH / HIGH ENERGY'],
    summary:
      'Overtime, shaky hands, and one last opening. A textbook last-second finish that pays off the whole session.',
    tags: ['Clutch finish', 'High energy'],
    score: 86,
    factors: { hook: 83, energy: 91, emotion: 85, pacing: 88 },
    cues: [
      cue(56.1, 57.2, ["IT'S", 'OVERTIME.'], 1),
      cue(57.3, 58.8, ['EVERYTHING', 'ON', 'THE', 'LINE.'], 0),
      cue(58.9, 60.7, ['MY', 'HANDS', 'ARE', 'SHAKING.'], 3),
      cue(60.9, 62.9, ['ONE', 'OPENING.', "THAT'S", 'ALL.'], 1),
      cue(63.0, 64.6, ['GO', 'GO', 'GO!', 'SHOOT', 'IT!'], 3),
      cue(64.8, 66.2, ["IT'S", 'OVER!', "IT'S", 'OVER!'], 1),
      cue(66.3, 69.6, ['WE', 'TOOK', 'THE', 'CROWN!'], 3),
    ],
  },
  {
    id: 'tactical',
    start: 14.8,
    end: 29.0,
    title: "DON'T PANIC, WATCH THIS",
    recommendedTitles: ["DON'T PANIC, WATCH THIS", 'WATCH THE HEALER', 'BIG BRAIN PLAY'],
    recommendedHeaders: ['CLUTCH / TACTICAL', 'CLUTCH / FAST PACE'],
    summary:
      'Calm nerves under pressure. The mid-fight call that set up the comeback, with a fast three-word finish.',
    tags: ['Tactical', 'Fast pace'],
    score: 84,
    factors: { hook: 80, energy: 82, emotion: 85, pacing: 90 },
    cues: [
      cue(14.9, 16.1, ['EVERYBODY', 'BREATHE.'], 1),
      cue(16.2, 17.5, ['WE', 'ARE', 'FINE.'], 2),
      cue(17.7, 19.9, ['I', 'SAID', 'WATCH', 'THE', 'HEALER.'], 4),
      cue(20.1, 21.8, ['SHE', 'BAITS', 'THE', 'ULTIMATE.'], 1),
      cue(21.9, 23.2, ['PERFECT.'], 0),
      cue(23.4, 26.2, ['STRAIGHT', 'THROUGH', 'THE', 'MIDDLE.'], 0),
      cue(26.5, 28.6, ['DO', 'NOT', 'BLINK.'], 2),
    ],
  },
];

export const DEMO_VIDEO_URL = '/demo/stream.mp4';
export const DEMO_POSTER = '/demo/poster.jpg';

const DEMO_VIDEO_CACHE = 'clutch-demo-video-v1';
let demoVideoBlobUrl: Promise<string> | null = null;

async function readCachedDemoVideo(): Promise<Blob | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(DEMO_VIDEO_CACHE);
    const cached = await cache.match(new URL(DEMO_VIDEO_URL, window.location.href).href);
    return cached ? await cached.blob() : null;
  } catch {
    return null;
  }
}

async function storeDemoVideo(blob: Blob): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(DEMO_VIDEO_CACHE);
    await cache.put(
      new URL(DEMO_VIDEO_URL, window.location.href).href,
      new Response(blob, { headers: { 'Content-Type': 'video/mp4' } }),
    );
  } catch {
    // Cache Storage can be blocked or full; the next load fetches the file again.
  }
}

/**
 * Loads the demo video through Cache Storage. The hosted preview answers media
 * byte-range requests with a full 200 response, so Chromium does not store the
 * file for video elements. A normal fetch stores it for repeat page loads.
 */
export function loadDemoVideoUrl(): Promise<string> {
  if (!demoVideoBlobUrl) {
    demoVideoBlobUrl = (async () => {
      const cached = await readCachedDemoVideo();
      if (cached) return URL.createObjectURL(cached);
      const response = await fetch(DEMO_VIDEO_URL);
      if (!response.ok) throw new Error(`Demo video returned ${response.status}.`);
      const blob = await response.blob();
      await storeDemoVideo(blob);
      return URL.createObjectURL(blob);
    })().catch((error: unknown) => {
      demoVideoBlobUrl = null;
      throw error;
    });
  }
  return demoVideoBlobUrl;
}

export const demoSource: StreamSource = {
  kind: 'demo',
  title: 'Ranked grind',
  duration: DEMO_DURATION,
  videoUrl: DEMO_VIDEO_URL,
  transcript: true,
  evenSplit: false,
  energy: DEMO_ENERGY,
};
