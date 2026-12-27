import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { UserError, writeAtomic } from './store.js';

const API = process.env.DROPBOX_API_URL || 'https://api.dropboxapi.com';
const CONTENT = process.env.DROPBOX_CONTENT_URL || 'https://content.dropboxapi.com';
const CONFIG_DIR = process.env.CONFIG_DIR || path.join(os.homedir(), '.screen-recorder');
const CONFIG = path.join(CONFIG_DIR, 'dropbox.json');
const SCOPES = 'files.content.write sharing.write sharing.read';
const CHUNK = 8 * 1024 * 1024;

/** The Dropbox folder on this Mac, if the Dropbox app is installed. */
export function localFolder() {
  if (process.env.DROPBOX_DIR !== undefined) return process.env.DROPBOX_DIR || null;
  try {
    const info = JSON.parse(readFileSync(path.join(os.homedir(), '.dropbox', 'info.json'), 'utf8'));
    return info.personal?.path ?? info.business?.path ?? null;
  } catch { return null; }
}

const load = async () => {
  try { return JSON.parse(await fs.readFile(CONFIG, 'utf8')); } catch { return {}; }
};
async function store(config) {
  await fs.mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeAtomic(CONFIG, JSON.stringify(config), 0o600);
}

export async function status() {
  const config = await load();
  return { folder: Boolean(localFolder()), connected: Boolean(config.refreshToken) };
}

let pending = null;
export function beginConnect(appKey, redirectUri) {
  if (!/^[a-z0-9]{8,40}$/i.test(appKey)) throw new UserError('That does not look like a Dropbox app key. Copy it from the Settings tab of your Dropbox app.');
  const verifier = crypto.randomBytes(48).toString('base64url');
  pending = { appKey, verifier, redirectUri, state: crypto.randomBytes(24).toString('base64url') };
  const query = new URLSearchParams({
    client_id: appKey,
    response_type: 'code',
    token_access_type: 'offline',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    redirect_uri: redirectUri,
    state: pending.state,
    scope: SCOPES,
  });
  return `https://www.dropbox.com/oauth2/authorize?${query}`;
}

async function token(params) {
  const res = await fetch(`${API}/oauth2/token`, { method: 'POST', body: new URLSearchParams(params) });
  if (!res.ok) throw new UserError('Dropbox did not accept the sign-in. Connect again from Dropbox settings.', 502);
  return res.json();
}

export async function finishConnect(code, state) {
  const p = pending;
  pending = null;
  if (!p || !code || state !== p.state) throw new UserError('This Dropbox sign-in has expired. Start again from Dropbox settings.');
  const t = await token({ code, grant_type: 'authorization_code', client_id: p.appKey, code_verifier: p.verifier, redirect_uri: p.redirectUri });
  await store({ appKey: p.appKey, refreshToken: t.refresh_token });
}

export const disconnect = () => fs.rm(CONFIG, { force: true });

// Header values must be ASCII, so titles with accents or emoji are escaped.
const headerJson = (value) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

async function call(url, init) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await fetch(url, init); } catch (err) {
      if (attempt >= 4) throw new UserError('Could not reach Dropbox. Check your connection and try again.', 502);
    }
    if (res && res.status !== 429 && res.status < 500) return res;
    if (attempt >= 4) throw new UserError('Dropbox is not responding. Try again in a few minutes.', 502);
    const wait = Number(res?.headers.get('retry-after')) || 2 ** attempt;
    await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
  }
}

async function expectOk(res) {
  if (res.ok) return res.json().catch(() => null);
  const text = await res.text();
  if (text.includes('insufficient_space')) throw new UserError('Your Dropbox is full. Free up space, then try again.');
  if (text.includes('missing_scope')) throw new UserError('Your Dropbox app is missing a permission. Tick files.content.write, sharing.write and sharing.read, then connect again.');
  if (res.status === 401) throw new UserError('Dropbox access has expired. Connect again from Dropbox settings.');
  throw new UserError(`Dropbox refused the upload (${res.status}). ${text.slice(0, 200)}`, 502);
}

/** Upload with the Dropbox API and return a link anyone can open. */
export async function uploadAndShare(file, name, onProgress) {
  const config = await load();
  if (!config.refreshToken) throw new UserError('Dropbox is not connected.');
  // Access lasts four hours; refresh once more before sharing in case the upload was long.
  const login = async () => {
    const t = await token({ grant_type: 'refresh_token', refresh_token: config.refreshToken, client_id: config.appKey });
    return { Authorization: `Bearer ${t.access_token}` };
  };
  let auth = await login();
  const send = (endpoint, arg, body) => call(`${CONTENT}/2/files/${endpoint}`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson(arg) },
    body,
  });

  const { session_id } = await expectOk(await send('upload_session/start', { close: false }, new Uint8Array(0)));
  const handle = await fs.open(file, 'r');
  let offset = 0;
  try {
    const { size } = await handle.stat();
    while (offset < size) {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(Math.min(CHUNK, size - offset)), 0, undefined, offset);
      if (!bytesRead) throw new Error('The video file changed during upload.');
      const res = await send('upload_session/append_v2', { cursor: { session_id, offset }, close: false }, buffer.subarray(0, bytesRead));
      if (res.status === 409) {
        // A retried chunk may already have landed; Dropbox then reports the next offset.
        const body = await res.clone().json().catch(() => null);
        if (body?.error?.correct_offset !== offset + bytesRead) await expectOk(res);
      } else await expectOk(res);
      offset += bytesRead;
      onProgress(offset / size);
    }
  } finally { await handle.close(); }

  const saved = await expectOk(await send('upload_session/finish', {
    cursor: { session_id, offset },
    commit: { path: `/Screen Recordings/${name}`, mode: 'add', autorename: true },
  }, new Uint8Array(0)));

  auth = await login();
  const rpc = (endpoint, body) => call(`${API}/2/sharing/${endpoint}`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const res = await rpc('create_shared_link_with_settings', { path: saved.path_lower });
  if (res.status === 409 && (await res.clone().text()).includes('shared_link_already_exists')) {
    const { links } = await expectOk(await rpc('list_shared_links', { path: saved.path_lower, direct_only: true }));
    if (links[0]) return links[0].url;
  }
  return (await expectOk(res)).url;
}

/** Copy into the synced Dropbox folder on this Mac. Never overwrites an existing file. */
export async function copyToFolder(file, name) {
  const root = localFolder();
  if (!root) throw new UserError('Dropbox was not found on this Mac. Install it, or connect your account in Dropbox settings.');
  const dir = path.join(root, 'Screen Recordings');
  await fs.mkdir(dir, { recursive: true });
  const { name: stem, ext } = path.parse(name);
  for (let n = 1; ; n++) {
    const target = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await fs.copyFile(file, target, fs.constants.COPYFILE_EXCL);
      return target;
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}
