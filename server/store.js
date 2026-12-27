import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
export const ROOT = process.env.RECORDINGS_DIR || path.join(os.homedir(), 'Movies', 'Screen Recorder');
const ID = /^\d{8}-\d{6}-[a-f0-9]{6}$/;

export class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function fileIn(id, name) {
  if (!ID.test(id)) throw new UserError('Recording not found.', 404);
  return path.join(ROOT, id, name);
}

export async function writeAtomic(file, content, mode) {
  const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, content, { mode });
  await fs.rename(temp, file);
}

export async function read(id) {
  try {
    return JSON.parse(await fs.readFile(fileIn(id, 'meta.json'), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') throw new UserError('Recording not found.', 404);
    throw err;
  }
}

// Updates to one recording run one after another so they never overwrite each other.
const locks = new Map();
export function withLock(id, task) {
  const next = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(task);
  locks.set(id, next);
  const clear = () => { if (locks.get(id) === next) locks.delete(id); };
  next.then(clear, clear);
  return next;
}

async function save(id, changes) {
  const meta = { ...(await read(id)), ...changes };
  await writeAtomic(fileIn(id, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}
export const update = (id, changes) => withLock(id, () => save(id, changes));

export async function create(title) {
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  await fs.mkdir(path.join(ROOT, id), { recursive: true });
  const meta = { id, title, createdAt: now.toISOString(), status: 'recording', nextChunk: 0, lastChunkAt: Date.now() };
  await writeAtomic(fileIn(id, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

export function appendChunk(id, seq, data) {
  return withLock(id, async () => {
    const meta = await read(id);
    if (meta.status !== 'recording') throw new UserError('This recording has already finished.', 409);
    if (seq < meta.nextChunk) return; // a retry of something already saved
    if (seq > meta.nextChunk) throw new UserError('Part of the recording is missing.', 409);
    await fs.appendFile(fileIn(id, 'raw.webm'), data);
    await save(id, { nextChunk: seq + 1, lastChunkAt: Date.now() });
  });
}

export async function list() {
  await fs.mkdir(ROOT, { recursive: true });
  const ids = (await fs.readdir(ROOT)).filter((name) => ID.test(name));
  const all = await Promise.all(ids.map((id) => read(id).catch(() => null)));
  return all.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function freeBytes() {
  const s = await fs.statfs(ROOT);
  return s.bavail * s.bsize;
}

/** Recordings go to the Mac's Trash, so a mistaken delete can be undone. */
export async function trash(id) {
  await read(id);
  const dir = path.join(ROOT, id);
  if (existsSync('/usr/bin/trash')) return void (await run('/usr/bin/trash', [dir]));
  const bin = path.join(ROOT, 'Deleted');
  await fs.mkdir(bin, { recursive: true });
  await fs.rename(dir, path.join(bin, id));
}
