import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from './store.js';
import * as media from './media.js';
import * as dropbox from './dropbox.js';
import * as overlay from './overlay.js';
import { fillersIn } from './speech.js';
import { cleanEdit, finalDuration, isUnedited } from '../public/lib/edits.js';

const { UserError, fileIn } = store;
const PORT = Number(process.env.PORT) || 4747;
const ORIGINS = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.woff2': 'font/woff2' };
const CSP = "default-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

// ---- Background work, one job per recording ----
const jobs = new Map();
function startJob(id, type, work) {
  const current = jobs.get(id);
  if (current?.state === 'running') {
    if (current.type === type) return current;
    throw new UserError('This recording is still being processed. Try again when it finishes.', 409);
  }
  const job = { type, state: 'running', step: '', progress: 0 };
  jobs.set(id, job);
  work(job).then(
    (result) => Object.assign(job, { state: 'done', progress: 1, result }),
    (err) => {
      if (!(err instanceof UserError)) console.error(err);
      Object.assign(job, { state: 'failed', error: err.message });
    },
  );
  return job;
}

// ---- Keep the Mac awake while recording ----
let awake = null;
let awakeTimer = null;
function keepAwake(on) {
  clearTimeout(awakeTimer);
  if (!on) { awake?.kill(); awake = null; return; }
  if (!awake && process.platform === 'darwin') {
    awake = spawn('/usr/bin/caffeinate', ['-d', '-i', '-w', String(process.pid)], { stdio: 'ignore' });
    awake.on('error', () => { awake = null; });
  }
  awakeTimer = setTimeout(() => keepAwake(false), 10 * 60 * 1000); // abandoned recording
}

// ---- Recording steps ----
function finish(id, seconds) {
  return startJob(id, 'finish', async (job) => {
    job.step = 'Saving your recording';
    await store.update(id, { status: 'processing' });
    try {
      const part = fileIn(id, 'video.part');
      await media.finalize(fileIn(id, 'raw.webm'), part, (t) => { if (seconds) job.progress = Math.min(0.95, t / seconds); });
      await fs.rename(part, fileIn(id, 'video.mp4'));
      const info = await media.probe(fileIn(id, 'video.mp4'));
      const levels = info.hasAudio ? await media.loudness(fileIn(id, 'video.mp4')) : [];
      await store.writeAtomic(fileIn(id, 'levels.json'), JSON.stringify(levels));
      const { size } = await fs.stat(fileIn(id, 'video.mp4'));
      await store.update(id, { ...info, size, status: 'ready', edit: cleanEdit(null, info.duration) });
      await fs.rm(fileIn(id, 'raw.webm'), { force: true });
    } catch (err) {
      await store.update(id, { status: 'interrupted' });
      throw err;
    }
  });
}

async function renderEdit(id, job) {
  const meta = await store.read(id);
  if (meta.status !== 'ready') throw new UserError('This recording is not ready yet.', 409);
  if (isUnedited(meta.edit, meta.duration)) return fileIn(id, 'video.mp4');
  const out = fileIn(id, 'edited.mp4');
  const key = JSON.stringify(meta.edit);
  const exists = await fs.access(out).then(() => true, () => false);
  if (meta.exported === key && exists) return out;
  job.step = 'Applying your edits';
  const total = finalDuration(meta.edit);
  await media.exportEdit(fileIn(id, 'video.mp4'), fileIn(id, 'edited.part'), meta.edit, meta.hasAudio, (t) => { job.progress = Math.min(0.99, t / total); });
  await fs.rename(fileIn(id, 'edited.part'), out);
  await store.update(id, { exported: key });
  return out;
}

const fileName = (title) => {
  const safe = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120);
  return `${safe || 'Recording'}.mp4`;
};

const reveal = (file) => { if (process.platform === 'darwin' && !process.env.NO_OPEN) spawn('/usr/bin/open', ['-R', file], { stdio: 'ignore' }); };

// ---- HTTP helpers ----
async function body(req, limit) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new UserError('That is too much data at once.', 413);
    parts.push(part);
  }
  return Buffer.concat(parts);
}
async function json(req) {
  const text = (await body(req, 1e6)).toString();
  try { return text ? JSON.parse(text) : {}; } catch { throw new UserError('Invalid request.'); }
}
function reply(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value ?? {}));
}
async function sendFile(req, res, file, headers = {}) {
  const { size } = await fs.stat(file);
  const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
  const all = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP, ...headers };
  let start = 0;
  let end = size - 1;
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
    else start = Math.max(0, size - Number(range[2]));
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    all['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(range ? 206 : 200, { ...all, 'Content-Length': Math.max(0, end - start + 1) });
  if (req.method === 'HEAD' || !size) return res.end();
  await pipeline(createReadStream(file, { start, end }), res).catch(() => {}); // the browser may stop early
}

const view = (meta) => ({ ...meta, job: jobs.get(meta.id) ?? null });

async function route(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const [root, area, id, action] = parts;
  const is = (method, ...names) => req.method === method && names.length === parts.length - (id ? 1 : 0)
    && names.every((n, i) => n === [root, area, action].filter(Boolean)[i]);

  if (root !== 'api') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new UserError('Not found.', 404);
    const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(PUBLIC + path.sep)) throw new UserError('Not found.', 404);
    return sendFile(req, res, file);
  }

  if (area === 'state' && req.method === 'GET') {
    return reply(res, { recordings: (await store.list()).map(view), freeBytes: await store.freeBytes(), dropbox: await dropbox.status() });
  }

  if (area === 'overlay') {
    if (req.method === 'GET' && id === 'stream') return overlay.connect(req, res);
    if (req.method === 'POST' && id === 'poll') return reply(res, overlay.poll(await json(req)));
    if (req.method === 'POST' && !id) { await overlay.change(PORT, await json(req)); return reply(res); }
  }

  if (area === 'dropbox') {
    if (req.method === 'POST' && id === 'connect') {
      const { appKey } = await json(req);
      return reply(res, { url: dropbox.beginConnect(String(appKey ?? '').trim(), `${ORIGINS[0]}/api/dropbox/callback`) });
    }
    if (req.method === 'GET' && id === 'callback') {
      let result = 'connected';
      try { await dropbox.finishConnect(url.searchParams.get('code'), url.searchParams.get('state')); } catch (err) {
        console.error(err.message);
        result = 'failed';
      }
      res.writeHead(302, { Location: `/?dropbox=${result}` });
      return res.end();
    }
    if (req.method === 'POST' && id === 'disconnect') return reply(res, await dropbox.disconnect());
  }

  if (area === 'recordings') {
    if (!id && req.method === 'POST') {
      const { title } = await json(req);
      keepAwake(true);
      return reply(res, await store.create(String(title || 'Untitled recording').slice(0, 200)), 201);
    }
    if (is('POST', 'api', 'recordings', 'chunks')) {
      const seq = Number(url.searchParams.get('seq'));
      if (!Number.isInteger(seq) || seq < 0) throw new UserError('Invalid request.');
      await store.appendChunk(id, seq, await body(req, 256e6));
      keepAwake(true);
      return reply(res);
    }
    if (is('POST', 'api', 'recordings', 'finish')) {
      const { seconds } = await json(req);
      const meta = await store.read(id);
      if (meta.status === 'ready') return reply(res, view(meta));
      if (!meta.nextChunk) throw new UserError('Nothing was recorded. Try again.');
      keepAwake(false);
      return reply(res, finish(id, Number(seconds) || 0));
    }
    if (is('GET', 'api', 'recordings') && id) return reply(res, view(await store.read(id)));
    if (is('PATCH', 'api', 'recordings') && id) {
      const input = await json(req);
      const meta = await store.read(id);
      const changes = {};
      if (typeof input.title === 'string' && input.title.trim()) changes.title = input.title.trim().slice(0, 200);
      if (input.edit && meta.duration) changes.edit = cleanEdit(input.edit, meta.duration);
      return reply(res, view(await store.update(id, changes)));
    }
    if (is('DELETE', 'api', 'recordings') && id) {
      if (jobs.get(id)?.state === 'running') throw new UserError('This recording is still being processed. Try again when it finishes.', 409);
      if ((await store.read(id)).status === 'recording') keepAwake(false);
      await store.withLock(id, () => store.trash(id));
      jobs.delete(id);
      return reply(res);
    }
    if (is('GET', 'api', 'recordings', 'levels')) return sendFile(req, res, fileIn(id, 'levels.json'), { 'Content-Type': 'application/json' });
    if (is('GET', 'api', 'recordings', 'fillers')) {
      const saved = await fs.readFile(fileIn(id, 'fillers.json'), 'utf8').catch(() => 'null');
      return reply(res, { fillers: JSON.parse(saved) });
    }
    if (is('POST', 'api', 'recordings', 'fillers')) {
      const meta = await store.read(id);
      if (meta.status !== 'ready') throw new UserError('This recording is not ready yet.', 409);
      if (!meta.hasAudio) throw new UserError('This recording has no sound.');
      return reply(res, startJob(id, 'fillers', async (job) => {
        await store.writeAtomic(fileIn(id, 'fillers.json'), JSON.stringify(await fillersIn(fileIn(id, 'video.mp4'), job)));
      }));
    }
    if (is('GET', 'api', 'recordings', 'video')) return sendFile(req, res, fileIn(id, 'video.mp4'));
    if (is('POST', 'api', 'recordings', 'export')) {
      await store.read(id);
      return reply(res, startJob(id, 'export', async (job) => { await renderEdit(id, job); }));
    }
    if (is('GET', 'api', 'recordings', 'download')) {
      const meta = await store.read(id);
      const file = isUnedited(meta.edit, meta.duration) ? 'video.mp4' : 'edited.mp4';
      if (file === 'edited.mp4' && meta.exported !== JSON.stringify(meta.edit)) throw new UserError('Your edits have changed. Download again.', 409);
      const name = fileName(meta.title);
      const ascii = name.replace(/[^\x20-\x7e]/g, '_');
      return sendFile(req, res, fileIn(id, file), { 'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, escape)}` });
    }
    if (is('POST', 'api', 'recordings', 'youtube')) {
      const meta = await store.read(id);
      return reply(res, startJob(id, 'youtube', async (job) => {
        const file = await renderEdit(id, job);
        // YouTube uses the file name as the title. A hard link gives it a good name without using more space.
        const dir = fileIn(id, 'For YouTube');
        await fs.rm(dir, { recursive: true, force: true });
        await fs.mkdir(dir);
        const named = path.join(dir, fileName(meta.title));
        await fs.link(file, named);
        reveal(named);
        return { savedAs: path.basename(named) };
      }));
    }
    if (is('POST', 'api', 'recordings', 'dropbox')) {
      const meta = await store.read(id);
      const { connected } = await dropbox.status();
      return reply(res, startJob(id, 'dropbox', async (job) => {
        const file = await renderEdit(id, job);
        Object.assign(job, { step: connected ? 'Uploading to Dropbox' : 'Copying to Dropbox', progress: 0 });
        if (connected) return { link: await dropbox.uploadAndShare(file, fileName(meta.title), (p) => { job.progress = p; }) };
        const saved = await dropbox.copyToFolder(file, fileName(meta.title));
        reveal(saved);
        return { savedAs: path.basename(saved) };
      }));
    }
  }
  throw new UserError('Not found.', 404);
}

const server = http.createServer(async (req, res) => {
  try {
    // Only this app's own pages may talk to the server, never another website.
    if (!ORIGINS.some((o) => o === `http://${req.headers.host}`)) throw new UserError('Not allowed.', 403);
    if (req.headers.origin && !ORIGINS.includes(req.headers.origin)) throw new UserError('Not allowed.', 403);
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-screen-recorder'] !== '1') throw new UserError('Not allowed.', 403);
    await route(req, res, new URL(req.url, ORIGINS[0]));
  } catch (err) {
    const status = err.status ?? (err.code === 'ENOENT' ? 404 : 500);
    if (status === 500) console.error(err);
    if (res.headersSent) return res.destroy();
    const full = err.code === 'ENOSPC';
    reply(res, { error: full ? 'Your disk is full.' : status === 404 && !err.status ? 'Not found.' : err.message }, status);
  }
});

server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`Port ${PORT} is already in use. Screen Recorder may already be open at ${ORIGINS[0]}`);
  process.exit(1);
});

// Anything left mid-way by a crash or restart is kept and can be recovered from the library.
for (const meta of await store.list()) {
  if (meta.status === 'processing') await store.update(meta.id, { status: 'interrupted' });
}
server.listen(PORT, '127.0.0.1', () => {
  overlay.build();
  console.log(`Screen Recorder is running at ${ORIGINS[0]}\nRecordings are saved in ${store.ROOT}\nPress Ctrl+C to stop.`);
  if (process.platform === 'darwin' && !process.env.NO_OPEN) spawn('/usr/bin/open', ['-a', 'Google Chrome', ORIGINS[0]], { stdio: 'ignore' }).on('error', () => {});
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { keepAwake(false); process.exit(0); });
