import test from 'node:test';
import assert from 'node:assert/strict';
import { findFillers, options, survives } from '../public/lib/fillers.js';

// Words are 0.3 s loud with a 0.1 s gap, starting at 0.
const speech = (text) => text.split(' ').map((word, i) => ({ text: word, start: i * 0.4, end: i * 0.4 + 0.3 }));
const sound = (n) => Array.from({ length: n * 40 }, (_, i) => (i % 40 < 30 ? -18 : -70));
const find = (text) => findFillers(speech(text), sound(text.split(' ').length)).map((f) => `${f.kind}:${f.text}`);

test('finds ums in any spelling', () => {
  assert.deepEqual(find('so Um, I went uhh to erm the ummm shop'), ['um:Um', 'um:uhh', 'um:erm', 'um:ummm']);
  assert.deepEqual(find('her mum hummed ham there era'), []);
});
test('leaves "like" alone when it means something', () => {
  assert.deepEqual(find('it looks like rain and I would like tea'), []);
  assert.deepEqual(find('there were like errors and you know things'), ['phrase:like', 'phrase:you know']);
  assert.deepEqual(find('do you know what kind of app'), []);
});
test('finds repeats of small words only', () => {
  assert.deepEqual(find('and I, I then said very very good'), ['repeat:I']);
});
test('a suggested cut covers the filler and not its neighbours', () => {
  const [f] = findFillers(speech('went um home today'), sound(4));
  const [from, to] = f.ranges.find(([a, b]) => a >= 0.3 && b <= 0.8);
  assert.ok(from <= 0.4 && to >= 0.7);
  for (const [a, b] of f.ranges) for (const t of [a, b]) assert.ok(Math.abs(t * 30 - Math.round(t * 30)) < 0.02, 'on a whole frame');
});
test('silence has nothing to cut', () => {
  assert.deepEqual(options(Array(200).fill(-70), -50, 0.5, 1, 0, 2), []);
});
test('a cut is refused if a word went missing or the um is still there', () => {
  const [f] = findFillers(speech('then I went um and got it'), sound(7));
  const heard = (text) => speech(text);
  assert.equal(survives(f, heard('then I went and got it')), true);
  assert.equal(survives(f, heard('then I went got it')), false);
  assert.equal(survives(f, heard('then I went um and got it')), false);
  assert.equal(survives(f, []), false);
});
