// Finds filler words in a transcript, and where each can be cut without clipping its neighbours.
// Words are { text, start, end } in seconds. Levels are loudness in dB, one per STEP seconds.
export const STEP = 0.01;
const FPS = 30; // cuts land on whole frames
const KEEP = 0.12; // silence left on each side of a cut, so speech keeps its rhythm

const UM = /^(u+h*m+|u+h+|e+r+m*|h+m+|m+h*m+|e+h+|a+h+)$/;
const PHRASES = [['you', 'know'], ['i', 'mean'], ['sort', 'of'], ['kind', 'of'], ['like'], ['basically'], ['literally'], ['actually']];
const REPEATS = new Set(['i', 'the', 'a', 'an', 'and', 'to', 'it', 'so', 'we', 'in', 'of', 'is', 'my', 'you', 'but', 'then', 'this', 'for', 'if', 'they', "i'm", "it's"]);
// "Like" and friends after these words nearly always carry meaning: "looks like", "would like", "what kind of".
const MEANT = {
  like: new Set(['look', 'looks', 'looked', 'looking', 'would', "i'd", "you'd", "they'd", "we'd", 'feel', 'feels', 'felt', 'sound', 'sounds', 'seem', 'seems', 'something', 'things', 'stuff', 'anything', 'nothing', 'i', 'you', 'they', 'we', 'people', 'users', "don't", "didn't", 'really', 'also', 'more', 'exactly', 'much']),
  'kind of': new Set(['what', 'any', 'some', 'this', 'that', 'the', 'a', 'every', 'each', 'one', 'same', 'which', 'different']),
  'sort of': new Set(['what', 'any', 'some', 'this', 'that', 'the', 'a', 'every', 'each', 'one', 'same', 'which', 'different']),
  'you know': new Set(['do', 'did', 'let', 'if', 'as', 'when', 'what', "don't", 'that']),
  'i mean': new Set(['what', 'do']),
};
const plain = (text) => text.toLowerCase().replace(/’/g, "'").replace(/[^a-z']/g, '');

function limitsFor(levels) {
  const sorted = Float64Array.from(levels).sort();
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const quiet = Math.max(at(0.05), -75);
  return quiet + (at(0.95) - quiet) * 0.35;
}

/**
 * Places where one filler could be cut, as [from, to] in seconds, longest first.
 * The transcript's times can be off by a few tenths, so there may be several;
 * the caller tries each one and listens to the result (see `survives`).
 */
export function options(levels, silence, start, end, before, after) {
  const index = (t) => Math.min(levels.length - 1, Math.max(0, Math.round(t / STEP)));
  const lo = index(Math.max(before, start - 0.5));
  const hi = index(Math.min(after, end + 0.25));
  const loud = (i) => levels[i] >= silence;
  const dip = (i, reach) => {
    let best = Math.min(hi, Math.max(lo, i));
    for (let j = Math.max(lo, i - reach); j <= Math.min(hi, i + reach); j++) if (levels[j] < levels[best]) best = j;
    return best;
  };
  // Every spot a cut could begin or end: the quietest points by the word's edges, and any real silence nearby.
  const points = new Set([dip(index(start), 10), dip(index(end), 10)]);
  for (let i = lo; i <= hi; i++) {
    let j = i;
    while (j <= hi && !loud(j)) j++;
    if (j - i >= 5) points.add((i + j) >> 1);
    i = j;
  }
  const spots = [...points].sort((a, b) => a - b);
  const keep = Math.round(KEEP / STEP);
  const found = [];
  for (let x = 0; x < spots.length; x++) {
    for (let y = x + 1; y < spots.length; y++) {
      let a = spots[x];
      let b = spots[y];
      while (a < b && !loud(a)) a++;
      while (b > a && !loud(b)) b--;
      if (b - a < 6 || b - a > 150) continue;
      // Take in the silence around it too, but leave a natural breath on each side.
      let left = a;
      while (left > lo && !loud(left - 1)) left--;
      let right = b;
      while (right < hi && !loud(right + 1)) right++;
// Whole frames only: outward into silence when there is some, otherwise inward, away from the next word.
      const from = Math.min(a, left + keep) * STEP * FPS;
      const to = Math.max(b + 1, right - keep) * STEP * FPS;
      const range = [
        Math.floor(from + 0.01) / FPS >= left * STEP ? Math.floor(from + 0.01) / FPS : Math.ceil(from - 0.01) / FPS,
        Math.ceil(to - 0.01) / FPS <= (right + 1) * STEP ? Math.ceil(to - 0.01) / FPS : Math.floor(to + 0.01) / FPS,
      ].map((t) => Math.round(t * 1000) / 1000);
      if (range[1] - range[0] < 0.06) continue;
      if (!found.some((f) => f[0] === range[0] && f[1] === range[1])) found.push(range);
    }
  }
  return found.sort((p, q) => q[1] - q[0] - (p[1] - p[0])).slice(0, 5);
}

/** Did the cut remove the filler and leave the words on either side as they were? */
export function survives(filler, heard) {
  const want = [...filler.near.before, ...filler.near.after];
  if (want.length < 2) return false;
  // The neighbours must now be side by side. For "like" and friends, an "um" nearby is its own suggestion.
  const words = heard.map((w) => plain(w.text)).filter((w) => w && (filler.kind === 'um' || !UM.test(w)));
  return words.some((_, i) => want.every((w, n) => words[i + n] === w));
}

export function findFillers(words, levels) {
  if (!words.length || !levels.length) return [];
  const silence = limitsFor(levels);
  const keys = words.map((w) => plain(w.text));
  const solid = (from, step) => { // the two nearest real words in one direction
    const out = [];
    for (let i = from; i >= 0 && i < keys.length && out.length < 2; i += step) {
      if (UM.test(keys[i])) { if (out.length) break; continue; }
      if (keys[i]) out.push(keys[i]);
    }
    return step < 0 ? out.reverse() : out;
  };
  const found = [];
  for (let i = 0; i < words.length; i++) {
    let kind = null;
    let count = 1;
    if (UM.test(keys[i])) kind = 'um';
    else {
      const phrase = PHRASES.find((p) => p.every((word, n) => keys[i + n] === word));
      if (phrase && !MEANT[phrase.join(' ')]?.has(keys[i - 1])) { kind = 'phrase'; count = phrase.length; }
      else if (REPEATS.has(keys[i]) && keys[i] === keys[i + 1]) kind = 'repeat';
    }
    if (!kind) continue;
    const next = words[i + count];
    const before = i ? (words[i - 1].start + words[i - 1].end) / 2 : 0;
    const after = next ? (next.start + next.end) / 2 : levels.length * STEP;
    const text = (from, to) => words.slice(Math.max(0, from), to).map((w) => w.text).join(' ');
    const ranges = options(levels, silence, words[i].start, words[i + count - 1].end, before, after);
    if (ranges.length) {
      found.push({
        kind,
        text: text(i, i + count).replace(/[,.?!]+$/, ''),
        before: text(i - 5, i),
        after: text(i + count, i + count + 5),
        near: { before: solid(i - 1, -1), after: solid(i + count, 1) },
        ranges,
      });
    }
    i += count - 1;
  }
  return found;
}
