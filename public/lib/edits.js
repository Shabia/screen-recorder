// Pure editing logic, shared by the browser editor and the server export.
// An edit is { start, end, cuts: [[from, to], ...], speed }. Times are seconds in the original video.

export const LEVEL_WINDOW = 0.05; // seconds of audio covered by each loudness value
export const FPS = 30;
export const speedOf = (edit) => edit?.speed ?? 1; // edits saved before speed existed have none

const round = (t) => Math.round(t * 1000) / 1000;

export function mergeRanges(ranges) {
  const sorted = ranges
    .filter(([a, b]) => b > a)
    .map(([a, b]) => [a, b])
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else out.push(range);
  }
  return out;
}

/** Remove `hole` from every range, splitting ranges where needed. */
export function subtractRange(ranges, hole) {
  return ranges.flatMap(([a, b]) => {
    if (hole[1] <= a || hole[0] >= b) return [[a, b]];
    return [[a, hole[0]], [hole[1], b]].filter(([x, y]) => y - x > 0.001);
  });
}

/** Turn anything edit-shaped into a safe edit that fits the video. */
export function cleanEdit(edit, duration) {
  const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
  const start = Math.min(Math.max(num(edit?.start, 0), 0), duration);
  const end = Math.min(Math.max(num(edit?.end, duration), start), duration);
  const cuts = Array.isArray(edit?.cuts) ? edit.cuts : [];
  const valid = cuts
    .filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))
    .map(([a, b]) => [Math.max(a, 0), Math.min(b, duration)]);
  return {
    start: round(start),
    end: round(end),
    cuts: mergeRanges(valid).map(([a, b]) => [round(a), round(b)]),
    speed: Math.round(Math.min(2, Math.max(0.5, num(edit?.speed, 1))) * 100) / 100,
  };
}

/** The parts of the video that survive the edit. */
export function keptSegments({ start, end, cuts }) {
  let kept = [[start, end]];
  for (const cut of mergeRanges(cuts)) kept = subtractRange(kept, cut);
  return kept.filter(([a, b]) => b - a >= 1 / FPS);
}

export const keptDuration = (edit) =>
  keptSegments(edit).reduce((sum, [a, b]) => sum + (b - a), 0);

/** How long the finished video plays for. */
export const finalDuration = (edit) => keptDuration(edit) / speedOf(edit);

export const isUnedited = (edit, duration) =>
  edit.start <= 0.001 && edit.end >= duration - 0.001 && edit.cuts.length === 0 && speedOf(edit) === 1;

/**
 * Find quiet stretches from loudness values (dB, one per LEVEL_WINDOW).
 * The threshold adapts to the room: it sits between the background noise and
 * the speaking level. Returns { pauses, speechStart, speechEnd }; speechStart
 * is null when no clear speech was found.
 */
export function findPauses(levels, { minPause = 0.8, pad = 0.2 } = {}) {
  const none = { pauses: [], speechStart: null, speechEnd: null };
  if (levels.length < 4) return none;
  const sorted = [...levels].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const quiet = Math.max(at(0.05), -75);
  const loud = at(0.97);
  if (loud < -55 || loud - quiet < 10) return none;
  const threshold = Math.min(quiet + (loud - quiet) * 0.4, -28);

  // Loud runs, ignoring blips of 100 ms or less such as a mouse click.
  const runs = [];
  for (let i = 0; i < levels.length; ) {
    if (levels[i] < threshold) { i++; continue; }
    let j = i;
    while (j < levels.length && levels[j] >= threshold) j++;
    if (j - i > 2) runs.push([i * LEVEL_WINDOW, j * LEVEL_WINDOW]);
    i = j;
  }
  if (!runs.length) return none;

  const duration = levels.length * LEVEL_WINDOW;
  const speechStart = round(Math.max(0, runs[0][0] - pad));
  const speechEnd = round(Math.min(duration, runs[runs.length - 1][1] + pad));
  const pauses = [];
  for (let i = 1; i < runs.length; i++) {
    const from = runs[i - 1][1];
    const to = runs[i][0];
    if (to - from >= minPause) pauses.push([round(from + pad), round(to - pad)]);
  }
  return { pauses, speechStart, speechEnd };
}

export function formatTime(seconds, tenths = false) {
  const total = Math.max(0, tenths ? Math.floor(seconds * 10 + 1e-6) / 10 : Math.floor(seconds + 1e-6));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const tail = tenths ? `.${Math.floor((total * 10 + 1e-6) % 10)}` : '';
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}${tail}`;
}
