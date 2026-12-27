// Finds filler words on this Mac, and proves each cut before suggesting it:
// it makes the cut in a short clip, listens to the result, and keeps the suggestion
// only when the filler is gone and the words on both sides are unharmed.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEP, findFillers, survives } from '../public/lib/fillers.js';
import { pcm } from './media.js';
import { UserError } from './store.js';

const run = promisify(execFile);
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mac', 'Transcribe.swift');
const HOME = process.env.CONFIG_DIR || path.join(os.homedir(), '.screen-recorder');
const RATE = 16000;
const AROUND = 4; // seconds of speech to listen to on each side of a cut

async function tool() {
  if (process.platform !== 'darwin') throw new UserError('Finding filler words needs a Mac.');
  const version = crypto.createHash('sha256').update(await fs.readFile(SOURCE)).digest('hex').slice(0, 16);
  const file = path.join(HOME, `transcribe-${version}`);
  if (await fs.access(file).then(() => true, () => false)) return file;
  await fs.mkdir(HOME, { recursive: true, mode: 0o700 });
  try {
    await run('/usr/bin/xcode-select', ['-p']);
    await run('/usr/bin/xcrun', ['swiftc', '-O', '-parse-as-library', '-swift-version', '5', SOURCE, '-o', `${file}.new`]);
  } catch (err) {
    console.error(String(err.stderr || err.message).slice(0, 2000));
    throw new UserError('Finding filler words needs macOS 26 and Apple’s command line tools. Run xcode-select --install in Terminal, then try again.');
  }
  await fs.rename(`${file}.new`, file);
  return file;
}

function listen(program, files, onEach) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, files);
    const heard = [];
    let problem = '';
    let done = 0;
    child.stderr.on('data', (d) => { problem = (problem + d).slice(-500); });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const { file, words } = JSON.parse(line);
      heard[file] = words;
      onEach?.(++done / files.length);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(heard) : reject(new UserError(problem.trim().split('\n').pop() || 'Speech recognition stopped. Try again.'))));
  });
}

/** A WAV file made of some parts of the sound, with a tiny fade at each join, as in the export. */
function wav(sound, parts) {
  const fade = RATE * 0.012;
  const data = Buffer.concat(parts.map(([from, to]) => {
    const part = Buffer.from(sound.subarray(Math.round(from * RATE) * 2, Math.round(to * RATE) * 2));
    const n = part.length >> 1;
    for (let i = 0; i < fade && i < n; i++) {
      for (const at of [i, n - 1 - i]) part.writeInt16LE(Math.trunc((part.readInt16LE(at * 2) * i) / fade), at * 2);
    }
    return part;
  }));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

function loudness(sound) {
  const size = RATE * STEP;
  const levels = [];
  for (let i = 0; i + size <= sound.length >> 1; i += size) {
    let sum = 0;
    for (let j = 0; j < size; j++) sum += sound.readInt16LE((i + j) * 2) ** 2;
    levels.push(Math.max(-90, 10 * Math.log10(sum / size / 32768 ** 2 + 1e-12)));
  }
  return levels;
}

export async function fillersIn(video, job) {
  job.step = 'Getting ready to listen';
  const program = await tool();
  const sound = await pcm(video, RATE);
  const length = sound.length / 2 / RATE;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fillers-'));
  try {
    job.step = 'Listening to your recording';
    const whole = path.join(dir, 'whole.wav');
    await fs.writeFile(whole, wav(sound, [[0, length]]));
    const started = Date.now();
    const guess = setInterval(() => { job.progress = Math.min(0.5, ((Date.now() - started) / 1000 / (length / 45 + 2)) * 0.5); }, 300);
    const [words] = await listen(program, [whole]).finally(() => clearInterval(guess));
    const found = findFillers(words, loudness(sound));

    job.step = 'Checking each cut sounds right';
    job.progress = 0.5;
    const trials = found.flatMap((filler) => filler.ranges.map((range) => ({ filler, range })));
    const files = await Promise.all(trials.map(async ({ range: [from, to] }, n) => {
      const file = path.join(dir, `${n}.wav`);
      await fs.writeFile(file, wav(sound, [[Math.max(0, from - AROUND), from], [to, Math.min(length, to + AROUND)]]));
      return file;
    }));
    const heard = files.length ? await listen(program, files, (p) => { job.progress = 0.5 + p / 2; }) : [];
    trials.forEach(({ filler, range }, n) => { if (!filler.range && survives(filler, heard[n] ?? [])) filler.range = range; });
    const skipped = {};
    for (const f of found) if (!f.range) skipped[f.kind] = (skipped[f.kind] ?? 0) + 1;
    return { found: found.filter((f) => f.range).map(({ kind, text, before, after, range }) => ({ kind, text, before, after, range })), skipped };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
