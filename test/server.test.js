import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { exportEdit, loudness, probe } from '../server/media.js';

const PORT = 4799;
const BASE = `http://localhost:${PORT}`;
let dir, server, fake, seen;

const call = async (method, url, body, headers = {}) => {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`${BASE}/api/${url}`, { method, headers: { 'x-screen-recorder': '1', ...headers }, body: body && (raw ? body : JSON.stringify(body)) });
  return { status: res.status, data: await res.json() };
};
const settle = async (id) => {
  for (;;) {
    const { data } = await call('GET', `recordings/${id}`);
    if (data.job?.state !== 'running') return data;
    await new Promise((r) => setTimeout(r, 50));
  }
};
const boot = async (env = {}) => {
  server = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT, NO_OPEN: '1', CAMERA_TEST: '1', RECORDINGS_DIR: path.join(dir, 'recordings'), CONFIG_DIR: path.join(dir, 'config'), DROPBOX_DIR: path.join(dir, 'Dropbox'),
      DROPBOX_API_URL: 'http://127.0.0.1:4798', DROPBOX_CONTENT_URL: 'http://127.0.0.1:4798', ...env },
  });
  server.stderr.pipe(process.stderr);
  await new Promise((r) => server.stdout.once('data', r));
};
const halt = () => new Promise((r) => { server.once('exit', r); server.kill('SIGKILL'); });

/** 12 s: quiet 2 s, tone, quiet 6-8 s, tone, quiet from 10 s. Grey level rises 20 per second, so each frame tells its time. */
async function sample() {
  const file = path.join(dir, 'sample.webm');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=black:s=320x180:r=30:d=12,format=gray,geq=lum='16+floor(T)*18'",
    '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*440*t)*(between(t,2,6)+between(t,8,10))+0.0005*(random(0)-0.5)':s=48000:d=12",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '60', '-c:a', 'libopus', '-f', 'matroska', file]);
  return fs.readFile(file);
}
const record = async (title, data) => {
  const { data: { id } } = await call('POST', 'recordings', { title });
  const third = Math.ceil(data.length / 3);
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', `recordings/${id}/chunks?seq=${i}`, data.subarray(i * third, (i + 1) * third))).status, 200);
  return id;
};
let video;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-'));
  await fs.mkdir(path.join(dir, 'Dropbox'));
  video = await sample();
  fake = http.createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const body = Buffer.concat(parts);
    const arg = req.headers['dropbox-api-arg'] && JSON.parse(req.headers['dropbox-api-arg']);
    seen.push({ url: req.url, body, arg });
    const send = (v, status = 200) => { res.writeHead(status); res.end(JSON.stringify(v)); };
    if (req.url === '/oauth2/token') return send({ access_token: 'a', refresh_token: 'r' });
    if (req.url.endsWith('/start')) return send({ session_id: 's' });
    if (req.url.endsWith('/append_v2')) {
      // Pretend the first reply was lost: the retry must be recognised as already saved.
      if (seen.filter((s) => s.url === req.url).length === 1) return send({}, 500);
      return send({ error: { '.tag': 'incorrect_offset', correct_offset: arg.cursor.offset + body.length } }, 409);
    }
    if (req.url.endsWith('/finish')) return send({ path_lower: '/screen recordings/x.mp4' });
    return send({ url: 'https://www.dropbox.com/scl/fi/abc?dl=0' });
  }).listen(4798, '127.0.0.1');
  await boot();
});
after(async () => { await halt(); fake.close(); await fs.rm(dir, { recursive: true, force: true }); });

test('records in pieces, ignores repeats, trims to the exact frames and keeps sound in sync', async () => {
  const { data: { id } } = await call('POST', 'recordings', { title: 'Déjà vu: demo/1' });
  const half = video.length >> 1;
  await call('POST', `recordings/${id}/chunks?seq=0`, video.subarray(0, half));
  await call('POST', `recordings/${id}/chunks?seq=0`, video.subarray(0, half));
  assert.equal((await call('POST', `recordings/${id}/chunks?seq=5`, video.subarray(half))).status, 409);
  await call('POST', `recordings/${id}/chunks?seq=1`, video.subarray(half));
  await call('POST', `recordings/${id}/finish`, { seconds: 12 });
  const ready = await settle(id);
  assert.equal(ready.status, 'ready');
  assert.ok(Math.abs(ready.duration - 12) < 0.1, `duration ${ready.duration}`);

  // Keep 2-6 and 8-10: the parts with sound.
  await call('PATCH', `recordings/${id}`, { edit: { start: 2, end: 10, cuts: [[6, 8]] } });
  assert.equal((await fetch(`${BASE}/api/recordings/${id}/download`)).status, 409, 'an old export is never served');
  await call('POST', `recordings/${id}/export`);
  await settle(id);
  const res = await fetch(`${BASE}/api/recordings/${id}/download`);
  assert.match(res.headers.get('content-disposition'), /filename\*=UTF-8''D%C3%A9j%C3%A0%20vu-%20demo-1\.mp4/);
  const out = path.join(dir, 'out.mp4');
  await fs.writeFile(out, Buffer.from(await res.arrayBuffer()));
  const info = await probe(out);
  assert.ok(Math.abs(info.duration - 6) < 0.07, `duration ${info.duration}`);
  const px = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  assert.equal(px.length, 180);
  const source = (n) => Math.round((px[n] * 219) / 255 / 18); // undo the video-to-full brightness range
  assert.deepEqual([0, 29, 119, 120, 179].map(source), [2, 2, 5, 8, 9]);
  const levels = await loudness(out);
  assert.ok(levels.slice(1, 118).every((l) => l > -25), 'sound runs the whole way through');
});

test('many cuts do not let sound drift', async () => {
  const src = path.join(dir, 'long.mp4');
  // A flash and a beep together at the start of every second.
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=black:s=64x64:r=30:d=120,format=gray,geq=lum='if(lt(mod(N,30),3),235,16)'", '-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*1000*t)*lt(mod(t,1),0.1)':s=48000:d=120", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  const cuts = Array.from({ length: 80 }, (_, i) => [i * 1.45 + 0.313, i * 1.45 + 0.613]);
  const out = path.join(dir, 'long-out.mp4');
  await exportEdit(src, out, { start: 0, end: 120, cuts }, true);
  const px = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { maxBuffer: 1e9 });
  const starts = (n, on, gap) => { const s = []; let last = -1e9; for (let i = 0; i < n; i++) if (on(i)) { if (i - last > gap) s.push(i); last = i; } return s; };
  const flash = starts(px.length, (i) => px[i] > 120, 3).at(-1) / 30;
  const beep = starts(pcm.length >> 1, (i) => Math.abs(pcm.readInt16LE(i * 2)) > 3000, 2000).at(-1) / 48000;
  assert.ok(Math.abs(flash - beep) < 0.06, `last flash ${flash}, last beep ${beep}`);
});

test('faster video keeps the pitch of the voice, and sound in sync, after cuts', async () => {
  const src = path.join(dir, 'fast.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=black:s=64x64:r=30:d=90,format=gray,geq=lum='if(lt(mod(N,60),15),235,16)'", '-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*1000*t)*lt(mod(t,2),0.5)':s=48000:d=90", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  const cuts = Array.from({ length: 40 }, (_, i) => [i * 2 + 1.013, i * 2 + 1.413]);
  await Promise.all([1.1, 1.2, 1.3, 1.5].map(async (speed) => {
    const out = path.join(dir, `fast-${speed}.mp4`);
    await exportEdit(src, out, { start: 0, end: 90, cuts, speed }, true);
    assert.ok(Math.abs((await probe(out)).duration - 74 / speed) < 0.1, `length at ${speed}x`);
    const px = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { maxBuffer: 1e9 });
    const at = (i) => pcm.readInt16LE(i * 2);
    let flash = 0;
    for (let i = 1; i < px.length; i++) if (px[i] > 120 && px[i - 1] <= 120) flash = i / 30;
    let beep = 0;
    let last = -1e9;
    for (let i = 0; i < pcm.length >> 1; i++) if (Math.abs(at(i)) > 3000) { if (i - last > 9600) beep = i; last = i; }
    assert.ok(Math.abs(flash - beep / 48000) < 0.08, `${speed}x: last flash ${flash}, last beep ${beep / 48000}`);
    let crossings = 0;
    for (let i = beep + 2400; i < beep + 9600; i++) if (at(i) < 0 && at(i + 1) >= 0) crossings++;
    assert.ok(Math.abs(crossings / 0.15 - 1000) < 15, `${speed}x: pitch ${crossings / 0.15} Hz`);
  }));
});

test('a recording cut off by a crash can be recovered', async () => {
  const id = await record('Crash', video.subarray(0, Math.floor(video.length * 0.6)));
  await halt();
  await boot();
  await call('POST', `recordings/${id}/finish`, {});
  const meta = await settle(id);
  assert.equal(meta.status, 'ready');
  assert.ok(meta.duration > 4, `kept ${meta.duration}s`);
});

test('YouTube: an unedited recording is handed over byte for byte, named after its title', async () => {
  const id = await record('My demo', video);
  await call('POST', `recordings/${id}/finish`, { seconds: 12 });
  await settle(id);
  const shared = async () => { await call('POST', `recordings/${id}/youtube`); return (await settle(id)).job.result.savedAs; };
  const at = (...p) => path.join(dir, 'recordings', id, ...p);
  assert.equal(await shared(), 'My demo.mp4');
  assert.ok((await fs.readFile(at('For YouTube', 'My demo.mp4'))).equals(await fs.readFile(at('video.mp4'))));
  await call('PATCH', `recordings/${id}`, { title: 'Renamed', edit: { start: 2, end: 6, cuts: [] } });
  await shared();
  assert.deepEqual(await fs.readdir(at('For YouTube')), ['Renamed.mp4']);
  assert.ok(Math.abs((await probe(at('For YouTube', 'Renamed.mp4'))).duration - 4) < 0.07);
});

test('Dropbox folder: copies without overwriting', async () => {
  const id = await record('Same name', video);
  await call('POST', `recordings/${id}/finish`, { seconds: 12 });
  await settle(id);
  const names = [];
  for (let i = 0; i < 2; i++) { await call('POST', `recordings/${id}/dropbox`); names.push((await settle(id)).job.result.savedAs); }
  assert.deepEqual(names, ['Same name.mp4', 'Same name (2).mp4']);
  assert.equal((await fs.readdir(path.join(dir, 'Dropbox', 'Screen Recordings'))).length, 2);
});

test('Dropbox account: signs in, survives a lost reply, uploads every byte and returns a link', async () => {
  seen = [];
  const { data: { url } } = await call('POST', 'dropbox/connect', { appKey: 'abcdefgh12345' });
  const state = new URL(url).searchParams.get('state');
  const visit = (s) => fetch(`${BASE}/api/dropbox/callback?code=c&state=${s}`, { redirect: 'manual' });
  assert.equal((await visit('forged')).headers.get('location'), '/?dropbox=failed');
  const again = new URL((await call('POST', 'dropbox/connect', { appKey: 'abcdefgh12345' })).data.url).searchParams.get('state');
  assert.notEqual(state, again);
  assert.equal((await visit(again)).headers.get('location'), '/?dropbox=connected');
  assert.equal((await fs.stat(path.join(dir, 'config', 'dropbox.json'))).mode & 0o777, 0o600);
  const id = await record('Café 🎬', video);
  await call('POST', `recordings/${id}/finish`, { seconds: 12 });
  const { size } = await settle(id);
  await call('POST', `recordings/${id}/dropbox`);
  assert.equal((await settle(id)).job.result.link, 'https://www.dropbox.com/scl/fi/abc?dl=0');
  assert.equal(seen.filter((s) => s.url.endsWith('append_v2')).at(-1).body.length, size);
  assert.equal(seen.find((s) => s.url.endsWith('/finish')).arg.commit.path, '/Screen Recordings/Café 🎬.mp4');
  assert.equal(JSON.stringify((await call('GET', 'state')).data).includes('refresh'), false, 'the sign-in is never sent to the page');
  await call('POST', 'dropbox/disconnect');
});

test('other websites cannot reach the server', async () => {
  assert.equal((await call('POST', 'recordings', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', 'recordings', {}, { 'x-screen-recorder': '' })).status, 403);
  const status = await new Promise((r) => http.get({ port: PORT, host: '127.0.0.1', path: '/api/state', headers: { host: 'evil.example' } }, (res) => r(res.statusCode)));
  assert.equal(status, 403);
  assert.equal((await call('GET', 'recordings/..%2F..%2Fetc')).status, 404);
  assert.equal((await fetch(`${BASE}/..%2fpackage.json`)).status, 404);
});

test('the on-screen camera only obeys the newest circle, and never one from another website', async () => {
  const { data } = await call('POST', 'overlay/poll', { status: 'running', token: 'old' });
  assert.equal(data.show, false);
  assert.equal((await call('POST', 'overlay/poll', {}, { origin: 'https://evil.example' })).status, 403);
});
