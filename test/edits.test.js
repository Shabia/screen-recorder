import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanEdit, finalDuration, findPauses, formatTime, isUnedited, keptDuration, keptSegments, subtractRange } from '../public/lib/edits.js';

const level = (...parts) => parts.flatMap(([db, seconds]) => Array(Math.round(seconds / 0.05)).fill(db));

test('keeps everything except the cuts', () => {
  assert.deepEqual(keptSegments({ start: 1, end: 10, cuts: [[3, 4], [3.5, 5], [9, 12]] }), [[1, 3], [5, 9]]);
  assert.equal(keptDuration({ start: 1, end: 10, cuts: [[3, 5]] }), 7);
});
test('cutting everything leaves nothing', () => {
  assert.deepEqual(keptSegments({ start: 0, end: 5, cuts: [[0, 5]] }), []);
});
test('repairs bad edits', () => {
  assert.deepEqual(cleanEdit({ start: -4, end: 99, cuts: [[5, 2], ['a', 3], [8, 50]] }, 10), { start: 0, end: 10, cuts: [[8, 10]], speed: 1 });
  assert.ok(isUnedited(cleanEdit(null, 10), 10));
});
test('restoring part of a cut splits it', () => {
  assert.deepEqual(subtractRange([[2, 8]], [4, 5]), [[2, 4], [5, 8]]);
});
test('finds quiet start, end and pauses', () => {
  const r = findPauses(level([-60, 2], [-20, 3], [-60, 2], [-22, 3], [-60, 4]));
  assert.deepEqual(r, { speechStart: 1.8, speechEnd: 10.2, pauses: [[5.2, 6.8]] });
});
test('ignores clicks and short gaps', () => {
  const r = findPauses(level([-60, 1], [-15, 0.05], [-60, 1], [-20, 2], [-60, 0.4], [-20, 2], [-60, 1]));
  assert.equal(r.pauses.length, 0);
  assert.equal(r.speechStart, 1.85);
});
test('does not guess when there is no clear speech', () => {
  for (const l of [[], level([-90, 10]), level([-20, 10])]) assert.equal(findPauses(l).speechStart, null);
});
test('formats time', () => {
  assert.equal(formatTime(3725), '1:02:05');
  assert.equal(formatTime(65.37, true), '1:05.3');
  assert.equal(formatTime(0.3, true), '0:00.3');
});
test('speed shortens the video and is kept within reason', () => {
  assert.equal(finalDuration({ start: 0, end: 12, cuts: [[2, 6]], speed: 1.25 }), 6.4);
  assert.equal(finalDuration({ start: 0, end: 12, cuts: [] }), 12, 'edits saved before speed existed');
  assert.deepEqual([9, 0, 'x', 1.2].map((speed) => cleanEdit({ speed }, 10).speed), [2, 0.5, 1, 1.2]);
  assert.equal(isUnedited(cleanEdit({ speed: 1.2 }, 10), 10), false);
});
