// Runs the small Mac app in mac/ that floats your camera above every window.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mac');
const HOME = process.env.CONFIG_DIR || path.join(os.homedir(), '.screen-recorder');
const APP = path.join(HOME, 'Screen Recorder Camera.app');

let settings = { show: false, size: 0.28, mirror: true, camera: '' };
let status = 'off';
let seen = 0; // when the bubble last checked in
let opened = 0;
let token = ''; // only the newest circle is obeyed; any older one is told to quit
let page = null; // the recorder page's open connection; the bubble goes away with it

/** Build once, then again only when the source changes, so macOS remembers the camera permission. */
let building = null;
export const build = () => (building ??= (async () => {
  if (process.platform !== 'darwin') return false;
  try {
    const files = await Promise.all(['CameraBubble.swift', 'Info.plist'].map((f) => fs.readFile(path.join(SOURCE, f))));
    const version = crypto.createHash('sha256').update(Buffer.concat(files)).digest('hex');
    const stamp = path.join(HOME, 'camera-version');
    if (await fs.readFile(stamp, 'utf8').catch(() => '') === version && await fs.stat(APP).catch(() => null)) return true;
    await run('/usr/bin/xcode-select', ['-p']); // fails quietly when Apple's tools are missing
    await fs.rm(APP, { recursive: true, force: true });
    await fs.mkdir(path.join(APP, 'Contents', 'MacOS'), { recursive: true });
    await fs.copyFile(path.join(SOURCE, 'Info.plist'), path.join(APP, 'Contents', 'Info.plist'));
    await run('/usr/bin/xcrun', ['swiftc', '-O', '-parse-as-library', '-swift-version', '5', path.join(SOURCE, 'CameraBubble.swift'), '-o', path.join(APP, 'Contents', 'MacOS', 'CameraBubble')]);
    await run('/usr/bin/codesign', ['--force', '--sign', '-', APP]);
    await fs.writeFile(stamp, version);
    return true;
  } catch (err) {
    console.error(`The on-screen camera is unavailable: ${String(err.stderr || err.message).trim().split('\n').slice(0, 6).join('\n')}`);
    return false;
  }
})());

function setStatus(next) {
  if (next === status) return;
  status = next;
  page?.write(`data: ${JSON.stringify({ status })}\n\n`);
}

/** Called by the bubble itself, several times a second. */
export function poll({ status: report, token: from }) {
  if (from !== token) return { ...settings, show: false };
  seen = Date.now();
  if (settings.show) setStatus(String(report));
  return settings;
}

export async function change(port, next) {
  settings = {
    show: Boolean(next.show),
    size: Number(next.size) || 0.28,
    mirror: Boolean(next.mirror),
    camera: String(next.camera ?? '').slice(0, 200),
  };
  if (!settings.show) return setStatus('off');
  if (!(await build())) return setStatus('unavailable');
  if (!settings.show || Date.now() - seen < 1500 || Date.now() - opened < 4000) return;
  opened = Date.now();
  token = crypto.randomBytes(8).toString('hex');
  setStatus('starting');
  spawn('/usr/bin/open', ['-g', '-n', APP, '--args', String(port), token, ...(process.env.CAMERA_TEST ? ['--test'] : [])], { stdio: 'ignore' })
    .on('error', () => setStatus('unavailable'));
}

export function connect(req, res) {
  page?.end();
  page = res;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  res.write(`data: ${JSON.stringify({ status })}\n\n`);
  req.on('close', () => {
    if (page !== res) return;
    page = null;
    settings.show = false;
    status = 'off';
    token = '';
    seen = opened = 0;
  });
}

// If the bubble quits or crashes, say so: the recorder then puts your camera in the video itself.
setInterval(() => {
  if (settings.show && status !== 'unavailable' && status !== 'off' && Date.now() - Math.max(seen, opened + 6000) > 2000) setStatus('unavailable');
}, 500).unref();
